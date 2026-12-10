"""Model loading and inference on ONNX Runtime only. Every public call here is blocking; the server runs them off the event loop."""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import threading
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import onnxruntime as ort

# Only errors: the CUDA-graph and ScatterND warnings are harmless and flood the log.
ort.set_default_logger_severity(3)

log = logging.getLogger("speech_worker.models")

STT_MODEL = "nemo-parakeet-tdt-0.6b-v3"
TTS_SAMPLE_RATE = 24_000
STT_SAMPLE_RATE = 16_000
VAD_FRAME = 512

KOKORO_RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
KOKORO_MODELS = {"fp16": "kokoro-v1.0.fp16.onnx", "fp32": "kokoro-v1.0.onnx"}
KOKORO_VOICES = "voices-v1.0.bin"
CPU = ["CPUExecutionProvider"]
CUDA = ["CUDAExecutionProvider", "CPUExecutionProvider"]


@dataclass
class ModelStatus:
    loaded: bool = False
    detail: str = ""


@dataclass
class Health:
    state: str = "loading"
    device: str = "cpu"
    gpu: str | None = None
    error: str | None = None
    vad: ModelStatus = field(default_factory=ModelStatus)
    stt: ModelStatus = field(default_factory=ModelStatus)
    tts: ModelStatus = field(default_factory=ModelStatus)

    def as_dict(self) -> dict:
        return {
            "status": self.state,
            "device": self.device,
            "gpu": self.gpu,
            "error": self.error,
            "models": {
                "vad": {"loaded": self.vad.loaded, "name": "silero-vad", "detail": self.vad.detail},
                "stt": {"loaded": self.stt.loaded, "name": STT_MODEL, "detail": self.stt.detail},
                "tts": {"loaded": self.tts.loaded, "name": "kokoro-82m-v1.0", "detail": self.tts.detail},
            },
        }


def cache_dir() -> Path:
    """All models live in one folder: T3VS_MODEL_DIR, or speech-worker/models next to this package."""
    path = Path(os.environ.get("T3VS_MODEL_DIR") or Path(__file__).resolve().parent.parent / "models")
    path.mkdir(parents=True, exist_ok=True)
    return path


# Hugging Face downloads (Parakeet, Silero) go to the same folder instead of the user profile drive.
os.environ.setdefault("HF_HOME", str(cache_dir() / "huggingface"))


def fetch(name: str) -> Path:
    target = cache_dir() / name
    if target.exists():
        return target
    partial = target.with_suffix(target.suffix + ".part")
    log.info("downloading %s", name)
    # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected -- fixed https base URL, fixed file names
    with urllib.request.urlopen(f"{KOKORO_RELEASE}/{name}") as response, open(partial, "wb") as out:
        shutil.copyfileobj(response, out, length=1 << 20)
    partial.replace(target)
    return target


PARAKEET_REPO = "istupakov/parakeet-tdt-0.6b-v3-onnx"
PARAKEET_FILES = ["config.json", "vocab.txt", "decoder_joint-model.onnx", "encoder-model.onnx", "encoder-model.onnx.data"]


def parakeet_dir() -> Path:
    """Parakeet's encoder keeps its weights in a separate .onnx.data file. The Hugging Face cache stores
    the two in different blob folders, and ONNX Runtime 1.32 refuses external data outside the model's
    folder. So the files are copied once into one plain folder, and the cache copy is removed."""
    from huggingface_hub import snapshot_download

    target = cache_dir() / "parakeet-tdt-0.6b-v3"
    done = target / ".complete"
    if done.exists():
        return target
    snapshot = Path(snapshot_download(PARAKEET_REPO, allow_patterns=PARAKEET_FILES))
    target.mkdir(parents=True, exist_ok=True)
    for name in PARAKEET_FILES:
        shutil.copyfile(snapshot / name, target / name)
    done.touch()
    drop_from_hf_cache(PARAKEET_REPO)
    return target


def drop_from_hf_cache(repo_id: str) -> None:
    """Removes a repo's files from the Hugging Face cache through its own API, which knows where blobs live."""
    from huggingface_hub import scan_cache_dir

    cache = scan_cache_dir()
    hashes = [rev.commit_hash for repo in cache.repos if repo.repo_id == repo_id for rev in repo.revisions]
    if hashes:
        strategy = cache.delete_revisions(*hashes)
        log.info("freeing %s from the Hugging Face cache", strategy.expected_freed_size_str)
        strategy.execute()


def gpu_name() -> str | None:
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=5
        )
        return out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else None
    except (OSError, subprocess.TimeoutExpired):
        return None


class SileroVad:
    """Streaming Silero VAD v5 over ONNX. Feed 512-sample frames at 16 kHz; get speech probability."""

    CONTEXT = 64

    def __init__(self, model_path: str) -> None:
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        self.session = ort.InferenceSession(model_path, sess_options=opts, providers=CPU)
        self.input_names = {i.name for i in self.session.get_inputs()}

    def new_stream(self) -> "VadStream":
        return VadStream(self)


class VadStream:
    def __init__(self, vad: SileroVad) -> None:
        self._vad = vad
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros((1, SileroVad.CONTEXT), dtype=np.float32)
        self._sr = np.array(STT_SAMPLE_RATE, dtype=np.int64)

    def probability(self, frame: np.ndarray) -> float:
        x = np.concatenate([self._context, frame.reshape(1, -1)], axis=1)
        feeds = {"input": x, "state": self._state, "sr": self._sr}
        out, self._state = self._vad.session.run(None, {k: v for k, v in feeds.items() if k in self._vad.input_names})
        self._context = x[:, -SileroVad.CONTEXT :]
        return float(out.reshape(-1)[0])


_SENTENCE_END = re.compile(r"(?<=[.!?…])[\"')\]]*\s+")


def split_sentences(text: str, max_len: int = 240) -> list[str]:
    sentences: list[str] = []
    for part in _SENTENCE_END.split(text.strip()):
        part = part.strip()
        while len(part) > max_len:
            cut = max(part.rfind(sep, 0, max_len) for sep in (";", ",", ":", " "))
            cut = cut if cut > 40 else max_len
            sentences.append(part[: cut + 1].strip())
            part = part[cut + 1 :].strip()
        if part:
            sentences.append(part)
    return sentences


class Models:
    def __init__(self, default_voice: str) -> None:
        self.health = Health()
        self.default_voice = default_voice
        self.vad: SileroVad | None = None
        self._stt = None
        self._tts = None
        self._stt_lock = threading.Lock()
        self._tts_lock = threading.Lock()

    def load_all(self) -> None:
        try:
            self._detect_device()
            self._load_vad()
            self._load_stt()
            self._load_tts()
            self.health.state = "ok"
            log.info("all models loaded: %s", self.health.as_dict())
        except Exception as exc:  # surfaced through /health instead of crashing the worker
            log.exception("model load failed")
            self.health.state = "error"
            self.health.error = f"{type(exc).__name__}: {exc}"

    def _detect_device(self) -> None:
        if "CUDAExecutionProvider" not in ort.get_available_providers():
            return
        try:
            # Loads the CUDA runtime and cuDNN DLLs from the nvidia-* wheels installed by onnxruntime-gpu[cuda,cudnn].
            ort.preload_dlls()
        except Exception as exc:
            log.warning("onnxruntime.preload_dlls failed, using CPU: %s", exc)
            return
        self.health.device = "cuda"
        self.health.gpu = gpu_name()

    def _providers(self) -> list[str]:
        return CUDA if self.health.device == "cuda" else CPU

    def _load_vad(self) -> None:
        from huggingface_hub import hf_hub_download

        args = ("onnx-community/silero-vad", "onnx/model.onnx")
        try:
            path = hf_hub_download(*args, local_files_only=True)
        except Exception:
            path = hf_hub_download(*args)
        self.vad = SileroVad(path)
        self.health.vad = ModelStatus(True, "cpu")

    def _load_stt(self) -> None:
        import onnx_asr

        path = parakeet_dir()
        candidates = [CUDA, CPU] if self.health.device == "cuda" else [CPU]
        for providers in candidates:
            try:
                model = onnx_asr.load_model(STT_MODEL, path, providers=providers)
                model.recognize(np.zeros(STT_SAMPLE_RATE // 2, dtype=np.float32), sample_rate=STT_SAMPLE_RATE)
            except Exception as exc:
                if providers is CPU:
                    raise
                log.warning("STT on CUDA failed, falling back to CPU: %s", exc)
                continue
            self._stt = model
            self.health.stt = ModelStatus(True, "cuda" if providers is CUDA else "cpu")
            return

    def _load_tts(self) -> None:
        """FP16 weights on GPU, FP32 on CPU. Never the int8 model."""
        from kokoro_onnx import Kokoro

        voices = str(fetch(KOKORO_VOICES))
        ladder = [("fp16", CUDA), ("fp32", CUDA), ("fp32", CPU)] if self.health.device == "cuda" else [("fp32", CPU)]
        last_error: Exception | None = None
        for precision, providers in ladder:
            try:
                session = ort.InferenceSession(str(fetch(KOKORO_MODELS[precision])), providers=providers)
                active = session.get_providers()[0].replace("ExecutionProvider", "").lower()
                self._tts = Kokoro.from_session(session, voices)
                audio = self._synthesize_one("Ready.", self.default_voice, 1.0)
                if audio.size == 0 or not np.isfinite(audio).all():
                    raise RuntimeError("warmup produced invalid audio")
                self.health.tts = ModelStatus(True, f"{active} {precision}")
                return
            except Exception as exc:
                log.warning("Kokoro %s on %s failed: %s", precision, providers[0], exc)
                last_error = exc
        raise RuntimeError(f"Kokoro failed in every mode: {last_error}")

    def _synthesize_one(self, sentence: str, voice: str, speed: float) -> np.ndarray:
        samples, sample_rate = self._tts.create(sentence, voice=voice, speed=speed, lang="en-us")
        if sample_rate != TTS_SAMPLE_RATE:
            raise RuntimeError(f"unexpected Kokoro sample rate {sample_rate}")
        return np.asarray(samples, dtype=np.float32)

    def synthesize(self, sentence: str, voice: str | None, speed: float) -> bytes:
        with self._tts_lock:
            audio = self._synthesize_one(sentence, voice or self.default_voice, speed)
        return (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()

    def transcribe(self, pcm16: np.ndarray) -> str:
        audio = pcm16.astype(np.float32) / 32768.0
        if audio.size < STT_SAMPLE_RATE // 4:
            return ""
        with self._stt_lock:
            return str(self._stt.recognize(audio, sample_rate=STT_SAMPLE_RATE)).strip()
