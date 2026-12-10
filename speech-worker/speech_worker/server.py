"""FastAPI app: /health, /stt, /ws/audio, /tts/stream, /tts/stop."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from collections import deque
from contextlib import asynccontextmanager
from typing import AsyncIterator, Literal

import numpy as np
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .models import STT_SAMPLE_RATE, TTS_SAMPLE_RATE, VAD_FRAME, Models, VadStream, split_sentences

log = logging.getLogger("speech_worker.server")

SPEECH_ON = 0.5
SPEECH_OFF = 0.35
START_FRAMES = 3  # ~96 ms of speech before speech_start
END_FRAMES = 94  # 94 x 32 ms = 3008 ms of silence ends an utterance
PREROLL_FRAMES = 10  # ~320 ms kept before speech_start so first syllables survive
MAX_UTTERANCE_FRAMES = int(30 * STT_SAMPLE_RATE / VAD_FRAME)


class UtteranceDetector:
    """Turns a stream of 512-sample frames into speech_start / speech_end(audio) events."""

    def __init__(self, vad: VadStream) -> None:
        self._vad = vad
        self._preroll: deque[np.ndarray] = deque(maxlen=PREROLL_FRAMES)
        self._frames: list[np.ndarray] = []
        self._speaking = False
        self._run = 0

    def push(self, frame: np.ndarray) -> list[tuple[str, np.ndarray | None]]:
        prob = self._vad.probability(frame.astype(np.float32) / 32768.0)
        if not self._speaking:
            self._preroll.append(frame)
            self._run = self._run + 1 if prob >= SPEECH_ON else 0
            if self._run < START_FRAMES:
                return []
            self._speaking, self._run = True, 0
            self._frames = list(self._preroll)
            self._preroll.clear()
            return [("speech_start", None)]
        self._frames.append(frame)
        self._run = self._run + 1 if prob < SPEECH_OFF else 0
        if self._run < END_FRAMES and len(self._frames) < MAX_UTTERANCE_FRAMES:
            return []
        audio = np.concatenate(self._frames)
        self._speaking, self._run, self._frames = False, 0, []
        return [("speech_end", audio)]


class TtsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    voice: str | None = None
    speed: float = Field(default=1.0, ge=0.5, le=2.0)


class TtsGate:
    """Generation counter. /tts/stop bumps it; every running stream checks it between sentences."""

    def __init__(self) -> None:
        self._generation = 0
        self._lock = threading.Lock()

    def current(self) -> int:
        with self._lock:
            return self._generation

    def stop(self) -> int:
        with self._lock:
            self._generation += 1
            return self._generation


def create_app(default_voice: str) -> FastAPI:
    models = Models(default_voice)
    gate = TtsGate()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        threading.Thread(target=models.load_all, name="model-loader", daemon=True).start()
        yield

    app = FastAPI(title="t3-voice-sidecar speech worker", lifespan=lifespan)

    def require(model: Literal["vad", "stt", "tts"]) -> None:
        if not getattr(models.health, model).loaded:
            raise HTTPException(503, detail=f"{model} model not loaded ({models.health.state})")

    @app.get("/health")
    async def health() -> dict:
        return models.health.as_dict()

    @app.post("/stt")
    async def stt(request: Request) -> dict:
        """Body: raw little-endian int16 mono PCM at 16 kHz."""
        require("stt")
        pcm = np.frombuffer(await request.body(), dtype="<i2")
        text = await asyncio.to_thread(models.transcribe, pcm)
        return {"text": text, "seconds": round(pcm.size / STT_SAMPLE_RATE, 2)}

    @app.post("/tts/stream")
    async def tts_stream(body: TtsRequest) -> StreamingResponse:
        require("tts")
        generation = gate.current()

        async def chunks() -> AsyncIterator[bytes]:
            for sentence in split_sentences(body.text):
                if gate.current() != generation:
                    return
                pcm = await asyncio.to_thread(models.synthesize, sentence, body.voice, body.speed)
                if gate.current() != generation:
                    return
                yield pcm

        return StreamingResponse(
            chunks(),
            media_type=f"audio/L16;rate={TTS_SAMPLE_RATE};channels=1",
            headers={"X-Sample-Rate": str(TTS_SAMPLE_RATE), "Cache-Control": "no-store"},
        )

    @app.post("/tts/stop")
    async def tts_stop() -> dict:
        return {"stopped": True, "generation": gate.stop()}

    @app.websocket("/ws/audio")
    async def ws_audio(ws: WebSocket) -> None:
        """Binary in: int16 16 kHz mono PCM. Text in: {"type":"mode","mode":"vad"|"ptt"} | {"type":"ptt","state":"down"|"up"}.
        Text out: {"type":"vad","event":"speech_start"|"speech_end"} | {"type":"transcript","text":...} | {"type":"error",...}."""
        await ws.accept()
        if models.vad is None:
            await ws.send_json({"type": "error", "message": "VAD not loaded yet"})
            await ws.close(code=1013)
            return
        detector = UtteranceDetector(models.vad.new_stream())
        mode: str = "ptt"
        ptt_frames: list[np.ndarray] | None = None
        pending = np.zeros(0, dtype=np.int16)

        async def transcribe(audio: np.ndarray) -> None:
            if not models.health.stt.loaded:
                await ws.send_json({"type": "error", "message": "STT not loaded yet"})
                return
            text = await asyncio.to_thread(models.transcribe, audio) if audio.size else ""
            peak = round(float(np.abs(audio.astype(np.float32)).max()) / 32768, 4) if audio.size else 0.0
            seconds = round(audio.size / STT_SAMPLE_RATE, 2)
            log.info("utterance %.2fs peak %.4f -> %r", seconds, peak, text)
            await ws.send_json({"type": "transcript", "text": text, "seconds": seconds, "peak": peak})

        try:
            while True:
                message = await ws.receive()
                if message["type"] == "websocket.disconnect":
                    return
                if message.get("text") is not None:
                    data = json.loads(message["text"])
                    if data.get("type") == "mode" and data.get("mode") in ("vad", "ptt"):
                        mode, ptt_frames = data["mode"], None
                        detector = UtteranceDetector(models.vad.new_stream())
                    elif data.get("type") == "ptt" and data.get("state") == "down":
                        ptt_frames = []
                        await ws.send_json({"type": "vad", "event": "speech_start"})
                    elif data.get("type") == "ptt" and data.get("state") == "up" and ptt_frames is not None:
                        audio = np.concatenate(ptt_frames) if ptt_frames else np.zeros(0, dtype=np.int16)
                        ptt_frames = None
                        await ws.send_json({"type": "vad", "event": "speech_end"})
                        asyncio.create_task(transcribe(audio))
                    continue
                raw = message.get("bytes")
                if not raw:
                    continue
                pending = np.concatenate([pending, np.frombuffer(raw, dtype="<i2")])
                while pending.size >= VAD_FRAME:
                    frame, pending = pending[:VAD_FRAME], pending[VAD_FRAME:]
                    if mode == "ptt":
                        if ptt_frames is not None:
                            ptt_frames.append(frame)
                        continue
                    for event, audio in detector.push(frame):
                        await ws.send_json({"type": "vad", "event": event})
                        if audio is not None:
                            asyncio.create_task(transcribe(audio))
        except WebSocketDisconnect:
            return

    return app
