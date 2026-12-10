import { MIC_SAMPLE_RATE, TTS_SAMPLE_RATE } from "../../src-orchestrator/protocol.ts";
import { clientLog } from "./clientLog.ts";

const FRAME = 512;

// Runs on the audio thread: converts float samples to int16 and posts 512-sample frames.
const WORKLET = `
class PcmFramer extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(${FRAME}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === ${FRAME}) { this.port.postMessage(this.buf.buffer, [this.buf.buffer]); this.buf = new Int16Array(${FRAME}); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("pcm-framer", PcmFramer);
`;

/** Captures one mic as 16 kHz mono int16 frames. `onEnded` fires if the device is unplugged or disabled. */
export async function startMic(deviceId: string, onFrame: (frame: ArrayBuffer) => void, onEnded: () => void): Promise<() => void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: { exact: deviceId }, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let stopped = false;
  for (const track of stream.getTracks()) track.addEventListener("ended", () => stopped || onEnded());
  const context = new AudioContext({ sampleRate: MIC_SAMPLE_RATE });
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  await context.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);
  const source = context.createMediaStreamSource(stream);
  const framer = new AudioWorkletNode(context, "pcm-framer");
  framer.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onFrame(event.data);
  source.connect(framer);
  return () => {
    stopped = true;
    stream.getTracks().forEach((t) => t.stop());
    void context.close();
  };
}

/** Gapless playback of 24 kHz int16 chunks, with an instant flush for barge-in. */
export class PcmPlayer {
  #context = new AudioContext({ sampleRate: TTS_SAMPLE_RATE });
  #nextTime = 0;
  #sources = new Set<AudioBufferSourceNode>();
  #analyser = this.#context.createAnalyser();
  #samples = new Float32Array(512);

  constructor() {
    this.#analyser.fftSize = this.#samples.length;
    this.#analyser.connect(this.#context.destination);
  }

  /** Loudness of the speech playing right now, as RMS from 0 to 1. */
  level(): number {
    this.#analyser.getFloatTimeDomainData(this.#samples);
    let sum = 0;
    for (const v of this.#samples) sum += v * v;
    return Math.sqrt(sum / this.#samples.length);
  }

  /** Moves output to another device. Speech already queued keeps playing, now on the new device. */
  async setSink(deviceId: string): Promise<void> {
    // TypeScript's DOM types lack AudioContext.setSinkId; WebView2 (Chromium 110+) has it.
    const context = this.#context as AudioContext & { setSinkId(id: string): Promise<void> };
    await context.setSinkId(deviceId === "default" ? "" : deviceId);
  }

  get state(): AudioContextState {
    return this.#context.state;
  }

  play(chunk: ArrayBuffer): void {
    if (this.#context.state !== "running") clientLog(`speaker audio is ${this.#context.state}; resuming`);
    if (this.#context.state === "suspended") void this.#context.resume().catch((e: Error) => clientLog(`resume failed: ${e.message}`));
    const pcm = new Int16Array(chunk);
    if (pcm.length === 0) return;
    const buffer = this.#context.createBuffer(1, pcm.length, TTS_SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 0x8000;
    const source = this.#context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.#analyser);
    this.#nextTime = Math.max(this.#nextTime, this.#context.currentTime + 0.02);
    source.start(this.#nextTime);
    this.#nextTime += buffer.duration;
    this.#sources.add(source);
    source.onended = () => this.#sources.delete(source);
  }

  flush(): void {
    for (const source of this.#sources) source.stop();
    this.#sources.clear();
    this.#nextTime = 0;
  }
}
