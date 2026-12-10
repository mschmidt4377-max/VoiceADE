// Hard stop: a lone spoken "stop" silences TTS and cancels the reply without calling the model.
// No network, no model, no speech worker.
import assert from "node:assert/strict";
import type { Brain } from "../brain.ts";
import { isHardStop, VoiceController, type OverlaySink } from "../controller.ts";
import type { ServerMessage } from "../protocol.ts";
import type { Tts } from "../speech.ts";

// 1. The keyword check: the whole utterance must be "stop".
for (const yes of ["stop", "Stop", "STOP.", " stop! ", "Stop?", "...stop..."]) assert.equal(isHardStop(yes), true, `hard stop: ${JSON.stringify(yes)}`);
for (const no of ["stop the server", "don't stop", "do not stop", "stop stop", "please stop", "stopping", "nonstop", "", "stop it now"]) {
  assert.equal(isHardStop(no), false, `NOT a hard stop: ${JSON.stringify(no)}`);
}
console.log("ok 1 isHardStop matches only a lone 'stop'");

// 2. End to end through the controller.
const sent: ServerMessage[] = [];
const audio: Uint8Array[] = [];
let ttsStops = 0;
const spoken: string[] = [];
const sink: OverlaySink = { send: (m) => void sent.push(m), audio: (pcm) => void audio.push(pcm) };
const tts: Tts = {
  async *stream(text, _voice, signal) {
    spoken.push(text);
    // Slow stream: one chunk every 20 ms until aborted.
    for (let i = 0; i < 100 && !signal.aborted; i++) {
      yield new Uint8Array(4);
      await new Promise((r) => setTimeout(r, 20));
    }
  },
  async stop() {
    ttsStops++;
  },
};

let modelCalls = 0;
let replyAborted = false;
const brain: Brain = {
  kind: "api",
  async turn(_said, hooks, signal) {
    modelCalls++;
    hooks.onText("This is the first sentence. ");
    // Reply is still being generated: stay open until cancelled, then try to talk anyway.
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    replyAborted = true;
    hooks.onText("This must never be spoken. ");
  },
  close() {},
};

const controller = new VoiceController({
  brain,
  bridge: null,
  tts,
  sink,
  settings: { mode: "ptt", claudeVia: "api", muted: false, voice: "af_heart", hotkey: "Ctrl+Shift+Space" },
});
await controller.ready(null);
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const flushes = () => sent.filter((m) => m.type === "audio_flush").length;

void controller.onTranscript("Tell me a long story.");
await settle();
assert.equal(modelCalls, 1, "model got the first request");
assert.deepEqual(spoken, ["This is the first sentence."], "reply started speaking");
assert.ok(audio.length > 0, "audio was playing");

const flushesBefore = flushes();
const stopsBefore = ttsStops;
await controller.onTranscript("Stop.");
const audioAtStop = audio.length;
const spokenAtStop = spoken.length;
await settle();

assert.equal(modelCalls, 1, "model was NOT called for 'stop'");
assert.equal(replyAborted, true, "in-flight reply was cancelled");
assert.ok(flushes() > flushesBefore, "overlay was told to flush playing audio");
assert.ok(ttsStops > stopsBefore, "TTS worker was told to stop");
assert.equal(audio.length, audioAtStop, "no audio after stop");
assert.equal(spoken.length, spokenAtStop, "nothing new spoken after stop");
assert.ok(!spoken.some((s) => /never be spoken|stopping|okay/i.test(s)), "no acknowledgment, no late text");
console.log("ok 2 'Stop.' cuts audio, cancels the reply, speaks nothing, skips the model");

// 3. "stop" inside a longer sentence is normal input.
void controller.onTranscript("Stop the server.");
await settle();
assert.equal(modelCalls, 2, "'Stop the server.' went to the model");
void controller.onTranscript("Don't stop.");
await settle();
assert.equal(modelCalls, 3, "'Don't stop.' went to the model");
await controller.interrupt();
console.log("ok 3 'stop the server' and 'don't stop' reach the model");

console.log("hard-stop smoke passed");
