// Starts the speech worker, waits for /health to report every model loaded, then checks the models
// against each other: Kokoro speaks a sentence, and Parakeet must transcribe it back.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { killAllOwned } from "../processes.ts";
import { MIC_SAMPLE_RATE, TTS_SAMPLE_RATE } from "../protocol.ts";
import { httpTts, startSpeechWorker, waitForModels } from "../speech.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const SENTENCE = "Hello world. The voice sidecar is ready.";

function resample(pcm24k: Int16Array): Int16Array<ArrayBuffer> {
  const out = new Int16Array(Math.floor((pcm24k.length * MIC_SAMPLE_RATE) / TTS_SAMPLE_RATE));
  const step = TTS_SAMPLE_RATE / MIC_SAMPLE_RATE;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const a = pcm24k[j] ?? 0;
    const b = pcm24k[j + 1] ?? a;
    out[i] = Math.round(a + (b - a) * (x - j));
  }
  return out;
}

try {
  const t0 = Date.now();
  const worker = await startSpeechWorker(repoRoot, "af_heart", (line) => process.env.VERBOSE && console.log(line));
  console.log(`ok worker answering /health at ${worker.baseUrl} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const health = await waitForModels(worker.baseUrl, () => {});
  console.log(`ok /health: ${JSON.stringify(health)}`);
  assert.equal(health.status, "ok");
  for (const [name, model] of Object.entries(health.models)) assert.ok(model.loaded, `${name} loaded`);

  const tts = httpTts(worker.baseUrl);
  const t1 = Date.now();
  let firstChunkMs = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of tts.stream(SENTENCE, "af_heart", AbortSignal.timeout(60_000))) {
    firstChunkMs ||= Date.now() - t1;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  console.log(`ok TTS: ${(pcm.length / TTS_SAMPLE_RATE).toFixed(2)} s of audio in ${chunks.length} chunks, first chunk after ${firstChunkMs} ms`);
  assert.ok(pcm.length > TTS_SAMPLE_RATE, "at least one second of audio");

  const t2 = Date.now();
  const stt = await fetch(`${worker.baseUrl}/stt`, { method: "POST", body: resample(pcm) });
  const { text } = (await stt.json()) as { text: string };
  console.log(`ok STT in ${Date.now() - t2} ms: "${text}"`);
  assert.match(text.toLowerCase(), /hello world/, "Parakeet heard what Kokoro said");

  const stop = await fetch(`${worker.baseUrl}/tts/stop`, { method: "POST" });
  assert.equal(stop.status, 200);
  console.log("speech worker: all checks passed");
} finally {
  killAllOwned();
}
