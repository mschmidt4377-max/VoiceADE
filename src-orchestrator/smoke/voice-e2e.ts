// Whole voice loop, acting as the overlay: start the orchestrator with MOCK_T3=1 and MOCK_LLM=1, synthesize
// a spoken request with the worker's own Kokoro, push it in as push-to-talk mic audio, and check what
// comes back: the transcript, a spoken answer as audio, and a held confirmation for a gated action.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freePort, killTree } from "../processes.ts";
import { MIC_SAMPLE_RATE, TTS_SAMPLE_RATE, type ClientMessage, type ServerMessage } from "../protocol.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const port = await freePort();
const orchestrator = spawn(process.execPath, ["src-orchestrator/index.ts", "--port", String(port)], {
  cwd: root,
  env: { ...process.env, MOCK_T3: "1", MOCK_LLM: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let speechUrl = "";
let ready = false;
orchestrator.stdout.on("data", (d: Buffer) => {
  const text = d.toString();
  speechUrl ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(text)?.[1] ?? "";
  ready ||= text.includes("[orchestrator] ready");
  if (process.env.VERBOSE) process.stdout.write(text);
});
orchestrator.stderr.on("data", (d: Buffer) => {
  speechUrl ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(d.toString())?.[1] ?? "";
});

const messages: ServerMessage[] = [];
let audioBytes = 0;

async function until<T>(what: string, probe: () => T | undefined, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function say(ws: WebSocket, sentence: string): Promise<void> {
  const response = await fetch(`${speechUrl}/tts/stream`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: sentence }) });
  const pcm24 = new Int16Array(await response.arrayBuffer());
  const pcm16 = new Int16Array(Math.floor((pcm24.length * MIC_SAMPLE_RATE) / TTS_SAMPLE_RATE));
  for (let i = 0; i < pcm16.length; i++) pcm16[i] = pcm24[Math.floor((i * TTS_SAMPLE_RATE) / MIC_SAMPLE_RATE)]!;
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  send({ type: "ptt", state: "down" });
  for (let i = 0; i < pcm16.length; i += 512) ws.send(pcm16.slice(i, i + 512));
  await new Promise((r) => setTimeout(r, 200));
  send({ type: "ptt", state: "up" });
}

try {
  await until("orchestrator ready (speech models loaded)", () => ready, 30 * 60_000);
  assert.ok(speechUrl, "found the speech worker URL in the logs");
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.binaryType = "arraybuffer";
  ws.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) audioBytes += e.data.byteLength;
    else messages.push(JSON.parse(String(e.data)) as ServerMessage);
  };
  await new Promise((r) => (ws.onopen = r));
  await until("settings", () => messages.find((m) => m.type === "settings"));
  console.log("ok connected as the overlay");

  await say(ws, "List my threads.");
  const heard = await until("transcript", () => messages.find((m) => m.type === "ticker" && m.text.startsWith("“")));
  console.log(`ok heard ${(heard as { text: string }).text}`);
  assert.match((heard as { text: string }).text.toLowerCase(), /list my threads/);
  await until("spoken answer audio", () => audioBytes > TTS_SAMPLE_RATE);
  console.log(`ok answer spoken: ${(audioBytes / 2 / TTS_SAMPLE_RATE).toFixed(1)} s of audio`);

  // Stop only opens a question when something is running, so start a turn first.
  await say(ws, "Tell it to add tests.");
  await until("a second transcript", () => messages.filter((m) => m.type === "ticker" && m.text.startsWith("“")).length >= 2);
  await new Promise((r) => setTimeout(r, 1500));
  await say(ws, "Stop that thread.");
  const confirm = await until("confirm_required", () => messages.find((m) => m.type === "confirm_required"));
  const summary = (confirm as Extract<ServerMessage, { type: "confirm_required" }>).confirmation.summary;
  assert.match(summary, /Stop the running turn in "Fix chess engine castling bug"/, "summary names the target thread");
  console.log(`ok gated action held: ${JSON.stringify(summary)}`);

  ws.send(JSON.stringify({ type: "confirm", id: (confirm as Extract<ServerMessage, { type: "confirm_required" }>).confirmation.id, approved: false } satisfies ClientMessage));
  await until("confirm_cleared", () => messages.find((m) => m.type === "confirm_cleared"));
  console.log("ok Cancel button cleared the confirmation");
  ws.close();
  console.log("voice e2e: all checks passed");
} finally {
  killTree(orchestrator);
}
