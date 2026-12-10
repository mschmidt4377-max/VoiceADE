import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { freePort, spawnOwned, waitFor } from "./processes.ts";

export type WorkerHealth = {
  status: "loading" | "ok" | "error";
  device: string;
  gpu: string | null;
  error: string | null;
  models: Record<"vad" | "stt" | "tts", { loaded: boolean; name: string; detail: string }>;
};

export async function fetchHealth(baseUrl: string): Promise<WorkerHealth> {
  const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
  return (await response.json()) as WorkerHealth;
}

export type SpeechWorkerHandle = { baseUrl: string; child: ChildProcess };

/** Spawns the Python worker on a free loopback port. Use waitForModels() to know when it can serve. */
export async function startSpeechWorker(repoRoot: string, voice: string, log: (line: string) => void): Promise<SpeechWorkerHandle> {
  const port = await freePort();
  const args = ["run", "--directory", join(repoRoot, "speech-worker"), "python", "-m", "speech_worker", "--port", String(port), "--voice", voice, "--exit-with-stdin"];
  // stdin stays open for the worker's lifetime; if this process dies without cleanup, the worker sees EOF and exits.
  const child = spawnOwned("uv", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", NO_COLOR: "1" } });
  const tail: string[] = [];
  const forward = (data: Buffer) =>
    data.toString().split(/\r?\n/).filter(Boolean).forEach((line) => {
      tail.push(line);
      if (tail.length > 5) tail.shift();
      log(`[speech] ${line}`);
    });
  child.stdout!.on("data", forward);
  child.stderr!.on("data", forward);
  const exited = new Promise<never>((_, reject) => {
    child.once("exit", (code) => reject(new Error(`speech worker exited (${code}) before it was ready: ${tail.join(" | ")}`)));
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(new Error(error.code === "ENOENT" ? "uv not found. Install uv from https://docs.astral.sh/uv/ and start the app again." : `could not start the speech worker: ${error.message}`)),
    );
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await Promise.race([waitFor(() => fetchHealth(baseUrl), 120_000), exited]);
  exited.catch(() => undefined);
  return { baseUrl, child };
}

export async function waitForModels(baseUrl: string, onProgress: (h: WorkerHealth) => void): Promise<WorkerHealth> {
  return waitFor(async () => {
    const health = await fetchHealth(baseUrl);
    onProgress(health);
    if (health.status === "error") throw new Error(health.error ?? "speech worker failed to load models");
    return health.status === "ok" ? health : undefined;
  }, 30 * 60_000, 1000);
}

export type AudioLinkEvents = {
  onSpeechStart: () => void;
  onSpeechEnd: () => void;
  onTranscript: (text: string, heard: { seconds: number; peak: number }) => void;
  onError: (message: string) => void;
};

/** WebSocket to the worker's /ws/audio. Reconnects on drop. */
export class AudioLink {
  #url: string;
  #events: AudioLinkEvents;
  #socket: WebSocket | null = null;
  #mode: "ptt" | "vad" = "ptt";
  #closed = false;

  constructor(baseUrl: string, events: AudioLinkEvents) {
    this.#url = baseUrl.replace(/^http/, "ws") + "/ws/audio";
    this.#events = events;
  }

  connect(): void {
    const socket = new WebSocket(this.#url);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => this.#sendJson({ type: "mode", mode: this.#mode }));
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        type: string;
        event?: string;
        text?: string;
        message?: string;
        seconds?: number;
        peak?: number;
      };
      if (message.type === "vad" && message.event === "speech_start") this.#events.onSpeechStart();
      else if (message.type === "vad" && message.event === "speech_end") this.#events.onSpeechEnd();
      else if (message.type === "transcript") this.#events.onTranscript(message.text ?? "", { seconds: message.seconds ?? 0, peak: message.peak ?? 0 });
      else if (message.type === "error") this.#events.onError(message.message ?? "speech worker error");
    });
    socket.addEventListener("close", () => {
      this.#socket = null;
      if (!this.#closed) setTimeout(() => this.connect(), 1000);
    });
    this.#socket = socket;
  }

  setMode(mode: "ptt" | "vad"): void {
    this.#mode = mode;
    this.#sendJson({ type: "mode", mode });
  }

  ptt(state: "down" | "up"): void {
    this.#sendJson({ type: "ptt", state });
  }

  sendAudio(pcm: Uint8Array): void {
    // ws hands us Buffers backed by a plain ArrayBuffer, never a SharedArrayBuffer.
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(pcm as Uint8Array<ArrayBuffer>);
  }

  close(): void {
    this.#closed = true;
    this.#socket?.close();
  }

  #sendJson(message: unknown): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }
}

export type Tts = {
  stream(text: string, voice: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
  stop(): Promise<void>;
};

export function httpTts(baseUrl: string): Tts {
  return {
    async *stream(text, voice, signal) {
      const response = await fetch(`${baseUrl}/tts/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, voice }),
        signal,
      });
      if (!response.ok || !response.body) throw new Error(`TTS failed: ${response.status} ${await response.text()}`);
      // Keep chunks aligned to whole int16 samples.
      let carry: Uint8Array | null = null;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        const joined: Uint8Array = carry ? concat(carry, chunk) : chunk;
        const even = joined.length - (joined.length % 2);
        carry = even < joined.length ? joined.slice(even) : null;
        if (even > 0) yield joined.subarray(0, even);
      }
    },
    async stop() {
      await fetch(`${baseUrl}/tts/stop`, { method: "POST" }).catch(() => undefined);
    },
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
