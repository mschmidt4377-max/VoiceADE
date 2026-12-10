// Orchestrator entry. Starts the overlay socket first so startup progress is visible, then the speech
// worker and the T3 Code connection in parallel, then wires them into the voice controller.
//   node src-orchestrator/index.ts [--port 47821] [--exit-with-stdin]
//   MOCK_T3=1   use MockT3Bridge instead of a real T3 Code
//   MOCK_LLM=1  use a keyword stand-in instead of calling Claude
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ApiBrain, SubscriptionBrain, type Brain } from "./brain.ts";
import { loadConfig, saveConfigField, CONFIG_PATH } from "./config.ts";
import { SYSTEM_PROMPT, VoiceController } from "./controller.ts";
import { anthropicLlm, keywordLlm, MODEL } from "./llm.ts";
import type { ClaudeVia } from "./protocol.ts";
import { MockT3Bridge } from "./mock-t3-bridge.ts";
import { OverlayServer } from "./overlay-server.ts";
import { killAllOwned } from "./processes.ts";
import type { StartupStep } from "./protocol.ts";
import { AudioLink, httpTts, startSpeechWorker, waitForModels } from "./speech.ts";
import { LiveT3Bridge, type T3Bridge } from "./t3-bridge.ts";
import { ensureT3Running, T3TokenSource } from "./t3-process.ts";

const { values: args } = parseArgs({
  options: { port: { type: "string", default: "47821" }, "exit-with-stdin": { type: "boolean", default: false } },
});
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const log = (line: string) => console.log(`[orchestrator] ${line}`);

const config = await loadConfig();
const overlay = new OverlayServer(Number(args.port));
await overlay.listening();
log(`overlay socket on ws://127.0.0.1:${args.port}`);

const steps: StartupStep[] = [
  { name: "speech-worker", status: "pending", detail: "" },
  { name: "t3-code", status: "pending", detail: "" },
  { name: "claude", status: "pending", detail: "" },
];
function step(name: StartupStep["name"], status: StartupStep["status"], detail: string): void {
  Object.assign(steps.find((s) => s.name === name)!, { status, detail });
  overlay.send({ type: "startup", steps: structuredClone(steps) });
  log(`${name}: ${status} ${detail}`);
}

let tokens: T3TokenSource | null = null;
let bridge: T3Bridge | null = null;
let audioLink: AudioLink | null = null;
let shuttingDown = false;

async function shutdown(code = 0, reason = "unknown"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${reason})`);
  audioLink?.close();
  brain?.close();
  await bridge?.close();
  await tokens?.revoke();
  overlay.close();
  killAllOwned();
  setTimeout(() => process.exit(code), 300);
}
process.on("SIGINT", () => void shutdown(0, "SIGINT"));
process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.on("uncaughtException", (error) => {
  log(`CRASH uncaughtException: ${error.stack ?? error}`);
  void shutdown(1, "uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  log(`CRASH unhandledRejection: ${(reason as Error)?.stack ?? reason}`);
  void shutdown(1, "unhandledRejection");
});
if (args["exit-with-stdin"]) {
  process.stdin.on("end", () => void shutdown(0, "app closed stdin (end)"));
  process.stdin.on("close", () => void shutdown(0, "app closed stdin (close)"));
  process.stdin.resume();
}

async function startSpeech() {
  step("speech-worker", "running", "starting Python worker");
  const worker = await startSpeechWorker(repoRoot, config.voice, (line) => console.log(line));
  const health = await waitForModels(worker.baseUrl, (h) => {
    const loaded = Object.entries(h.models).filter(([, m]) => m.loaded).map(([k]) => k);
    step("speech-worker", "running", `loading models (${loaded.join(", ") || "none yet"} ready)`);
  });
  worker.child.once("exit", (code) => {
    if (!shuttingDown) try { controller.setError(`Speech stopped (exit ${code}). Quit and start the app again. See logs\\orchestrator.log.`); } catch { /* the controller is not built yet; startup reports the exit */ }
  });
  step("speech-worker", "ok", `${health.device}${health.gpu ? ` (${health.gpu})` : ""}: stt ${health.models.stt.detail}, tts ${health.models.tts.detail}`);
  return worker.baseUrl;
}

async function startT3(): Promise<T3Bridge> {
  if (process.env.MOCK_T3 === "1") {
    step("t3-code", "ok", "MOCK_T3=1: using the mock bridge");
    return new MockT3Bridge();
  }
  step("t3-code", "running", "looking for T3 Code");
  const { origin, launched } = await ensureT3Running(config, log);
  tokens = new T3TokenSource(config);
  const live = new LiveT3Bridge({ origin, getToken: () => tokens!.get(), log });
  await live.start();
  step("t3-code", "ok", `${launched ? "launched" : "attached"} at ${origin}`);
  return live;
}

let brain: Brain | null = null;

/** Builds the brain for the chosen login. A subscription brain proves which credential it really uses. */
async function makeBrain(via: ClaudeVia): Promise<Brain | null> {
  if (process.env.MOCK_LLM === "1") {
    step("claude", "ok", "MOCK_LLM=1: keyword stand-in");
    return new ApiBrain(keywordLlm(), SYSTEM_PROMPT);
  }
  if (via === "api") {
    step("claude", "ok", `${MODEL} via API, effort low, ${config.anthropicApiKey ? "API key set" : `no key in ${CONFIG_PATH} or ANTHROPIC_API_KEY; trying SDK default credentials`}`);
    return new ApiBrain(anthropicLlm(config.anthropicApiKey), SYSTEM_PROMPT);
  }
  step("claude", "running", "starting Claude Code with your subscription");
  const subscription = new SubscriptionBrain(SYSTEM_PROMPT, repoRoot);
  try {
    const account = await Promise.race([
      subscription.account(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Claude Code did not answer within 60 s")), 60_000)),
    ]);
    if (!account.subscriptionType || (account.apiKeySource && account.apiKeySource !== "none")) {
      throw new Error(`Claude Code is not signed in with a subscription (plan: ${account.subscriptionType ?? "none"}, key: ${account.apiKeySource ?? "none"}). Run \`claude\` and use /login.`);
    }
    const plan = account.subscriptionType.replace(/^claude\s+/i, "");
    step("claude", "ok", `${MODEL} via your Claude ${plan} subscription, effort low`);
    return subscription;
  } catch (error) {
    subscription.close();
    step("claude", "error", (error as Error).message);
    return null;
  }
}

const [speech, t3, firstBrain] = await Promise.allSettled([startSpeech(), startT3(), makeBrain(config.claudeVia)]);
brain = firstBrain.status === "fulfilled" ? firstBrain.value : null;
if (speech.status === "rejected") step("speech-worker", "error", (speech.reason as Error).message);
if (t3.status === "rejected") step("t3-code", "error", (t3.reason as Error).message);
bridge = t3.status === "fulfilled" ? t3.value : null;

const speechUrl = speech.status === "fulfilled" ? speech.value : null;
const controller = new VoiceController({
  brain,
  bridge,
  tts: speechUrl ? httpTts(speechUrl) : { async *stream() {}, async stop() {} },
  sink: overlay,
  settings: { mode: config.listenMode, claudeVia: config.claudeVia, muted: false, voice: config.voice, hotkey: config.pushToTalkHotkey },
  onListenModeChange: (mode) => audioLink?.setMode(mode),
  onClaudeViaChange: async (via) => {
    overlay.send({ type: "ticker", text: via === "api" ? "Switching to your API key…" : "Switching to your Claude subscription…" });
    brain = await makeBrain(via);
    await controller.setBrain(via, brain);
    await saveConfigField("claudeVia", via);
    overlay.send({ type: "ticker", text: steps.find((s) => s.name === "claude")!.detail });
  },
});

let pttDown = false;
if (speechUrl) {
  audioLink = new AudioLink(speechUrl, {
    onSpeechStart: () => controller.onSpeechStart(),
    onSpeechEnd: () => controller.onSpeechEnd(),
    onTranscript: (text, heard) => {
      log(`heard ${heard.seconds}s, peak ${heard.peak}: "${text}"`);
      void controller.onTranscript(text, heard);
    },
    onError: (message) => overlay.send({ type: "ticker", text: message }),
  });
  audioLink.connect();
  audioLink.setMode(config.listenMode);
}

overlay.setHandlers({
  onConnect: () => controller.replay(),
  onAudio: (pcm) => {
    const { mode, muted } = controller.settings;
    if (!muted && (mode === "vad" || pttDown)) audioLink?.sendAudio(pcm);
  },
  onMessage: (message) => {
    switch (message.type) {
      case "ptt":
        pttDown = message.state === "down";
        if (!controller.settings.muted) audioLink?.ptt(message.state);
        return;
      case "set_mode":
        return controller.setMode(message.mode);
      case "stop":
        return void controller.interrupt();
      case "mute":
        return controller.setMuted(message.muted);
      case "set_voice":
        return controller.setVoice(message.voice);
      case "set_claude_via":
        return controller.requestClaudeVia(message.via);
      case "confirm":
        return void controller.resolveConfirmation(message.id, message.approved);
      case "client_log":
        return log(`[overlay] ${message.text}`);
    }
  },
});

await controller.ready(speechUrl ? null : "Speech worker failed to start");
controller.replay();
overlay.send({ type: "ticker", text: bridge ? "Ready. Hold the hotkey and talk." : "Ready, but T3 Code is not connected." });
log("ready");
