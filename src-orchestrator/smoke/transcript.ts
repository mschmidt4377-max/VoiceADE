// Transcript: what the user said and what the assistant replied is kept, joined per reply, and replayed on reconnect.
// No network, no model, no speech worker.
import assert from "node:assert/strict";
import type { Brain } from "../brain.ts";
import { VoiceController, type OverlaySink } from "../controller.ts";
import type { ServerMessage, TranscriptEntry } from "../protocol.ts";
import type { Tts } from "../speech.ts";

const sent: ServerMessage[] = [];
const sink: OverlaySink = { send: (m) => void sent.push(m), audio: () => {} };
const tts: Tts = { async *stream() {}, async stop() {} };
const brain: Brain = {
  kind: "api",
  async turn(said, hooks) {
    hooks.onText("You have two threads. ");
    hooks.onText("Chess is running.");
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

const entries = () => sent.filter((m): m is Extract<ServerMessage, { type: "transcript" }> => m.type === "transcript").map((m) => m.entry);
const latest = (): TranscriptEntry[] => [...new Map(entries().map((e) => [e.id, e])).values()];

await controller.onTranscript("  What are my threads?  ");
await controller.onTranscript("");
const log = latest();
assert.deepEqual(log.map((e) => [e.role, e.text]), [["user", "What are my threads?"], ["assistant", "You have two threads. Chess is running."]]);
console.log("ok 1 user line and one joined assistant line, empty speech ignored");

sent.length = 0;
controller.replay();
assert.deepEqual(entries().map((e) => e.id), log.map((e) => e.id));
console.log("ok 2 replay sends the whole transcript again");

for (let i = 0; i < 250; i++) await controller.onTranscript(`question ${i}`);
sent.length = 0;
controller.replay();
assert.equal(entries().length, 200);
console.log("ok 3 transcript keeps the newest 200 lines");
process.exit(0);
