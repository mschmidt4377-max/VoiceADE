// The confirmation gate, attacked the ways the round-1 judge did. No network, no API spend.
//   1. only a whole-utterance yes approves; "Yes, but don't push" and "Okay, wait" do not.
//   2. an unrelated request drops the open question, so a later "yes" runs nothing.
//   3. two gated calls in one turn: the second is refused, the first stays the one asked about.
//   4. "Stop." during a slow tool lookup: the tool never runs and no question appears afterwards.
//   5. a web page (Origin header) cannot connect to the overlay socket; garbage frames do not crash it.
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { ApiBrain } from "../brain.ts";
import { confirmAnswer, SYSTEM_PROMPT, VoiceController, type OverlaySink } from "../controller.ts";
import { scriptedLlm } from "../llm.ts";
import { MockT3Bridge } from "../mock-t3-bridge.ts";
import { OverlayServer } from "../overlay-server.ts";
import type { ServerMessage } from "../protocol.ts";

type Step = { text?: string; toolUse?: { name: string; input: Record<string, unknown> } };
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const gated = (b: MockT3Bridge) => b.calls.filter((c) => c.method === "abortTurn" || (c.method === "sendPrompt" && /commit/.test(String(c.args[1])))).map((c) => `${c.method}:${c.args[0]}`);

function rig(delayMs = 0) {
  const sent: ServerMessage[] = [];
  const sink: OverlaySink = { send: (m) => void sent.push(m), audio: () => {} };
  const bridge = new MockT3Bridge({ turnMs: 60_000, askApproval: false });
  if (delayMs) {
    const real = bridge.getActiveThreadState.bind(bridge);
    bridge.getActiveThreadState = async (id?: string) => (await new Promise((r) => setTimeout(r, delayMs)), real(id));
  }
  let plan: Step[] = [];
  const llm = scriptedLlm(() => plan.shift() ?? { text: "ok" });
  const controller = new VoiceController({
    brain: new ApiBrain(llm, SYSTEM_PROMPT),
    bridge,
    tts: { async *stream() {}, async stop() {} },
    sink,
    settings: { mode: "ptt", claudeVia: "api", muted: false, voice: "af_heart", hotkey: "Ctrl+Shift+Space" },
  });
  return { sent, bridge, controller, setPlan: (p: Step[]) => (plan = p) };
}
const abort: Step = { toolUse: { name: "abortTurn", input: { threadId: "mock-auth" } } };
const commit: Step = { toolUse: { name: "sendPrompt", input: { threadId: "mock-docs", prompt: "commit and push" } } };

// 1
for (const phrase of ["Yes, but don't push.", "Okay, wait. What does that do?", "Sure, tell me what it's doing first.", "Yeah, no.", "Do it later.", "Go ahead and cancel that.", "OK so what are my threads?"]) {
  assert.equal(confirmAnswer(phrase), null, `"${phrase}" is not a yes or no`);
  const r = rig();
  await r.controller.ready(null);
  await r.bridge.sendPrompt("mock-auth", "work");
  r.setPlan([abort, { text: "Stop it?" }, { text: "Fine." }]);
  await r.controller.onTranscript("Stop the login thread.");
  await settle();
  await r.controller.onTranscript(phrase);
  await settle();
  assert.deepEqual(gated(r.bridge), [], `"${phrase}" did not run the gated action`);
}
for (const [phrase, want] of [["Yes.", true], ["yes, please!", true], ["Okay", true], ["Go ahead.", true], ["No.", false], ["Cancel", false], ["never mind", false]] as const) {
  assert.equal(confirmAnswer(phrase), want, `"${phrase}" answers ${want}`);
}
console.log("ok 1 only a whole-utterance yes or no answers a confirmation");

// 2
{
  const r = rig();
  await r.controller.ready(null);
  await r.bridge.sendPrompt("mock-auth", "work");
  r.setPlan([abort, { text: "Stop it?" }, { toolUse: { name: "listThreads", input: {} } }, { text: "You have threads. Want a summary?" }]);
  await r.controller.onTranscript("Stop the login thread.");
  await settle();
  assert.ok(r.controller.pending, "question is open");
  await r.controller.onTranscript("What are my threads?");
  await settle();
  assert.equal(r.controller.pending, null, "unrelated request dropped the question");
  assert.ok(r.sent.some((m) => m.type === "confirm_cleared"), "overlay told to clear the strip");
  await r.controller.onTranscript("Yes please.");
  await settle();
  assert.deepEqual(gated(r.bridge), [], "a later yes ran nothing");
}
console.log("ok 2 an unrelated request drops the open question");

// 3
{
  const r = rig();
  await r.controller.ready(null);
  await r.bridge.sendPrompt("mock-auth", "work");
  r.setPlan([abort, commit, { text: "Should I stop the login thread?" }]);
  await r.controller.onTranscript("Stop login and commit the docs.");
  await settle();
  assert.match(r.controller.pending?.summary ?? "", /Stop the running turn/, "the first question stays the open one");
  await r.controller.onTranscript("Yes.");
  await settle();
  assert.deepEqual(gated(r.bridge), ["abortTurn:mock-auth"], "yes ran the action the user was asked about, and nothing else");
}
console.log("ok 3 a second gated call in one turn is refused");

// 4
for (const first of [abort, commit]) {
  const r = rig(300);
  await r.controller.ready(null);
  r.setPlan([first, { text: "Sure?" }]);
  const turn = r.controller.onTranscript("Do the thing.");
  await settle(50);
  await r.controller.onTranscript("Stop.");
  await turn;
  await settle(400);
  assert.equal(r.controller.pending, null, "no question appeared after stop");
  assert.deepEqual(gated(r.bridge), [], "nothing ran after stop");
}
console.log("ok 4 'Stop.' during a slow tool lookup leaves no question and runs nothing");

// 5
{
  const server = new OverlayServer(47899);
  await server.listening();
  const got: string[] = [];
  server.setHandlers({ onConnect: () => {}, onAudio: () => {}, onMessage: (m) => void got.push(m.type) });
  const web = new WebSocket("ws://127.0.0.1:47899", { headers: { Origin: "https://evil.example" } });
  const refused = await new Promise<boolean>((res) => {
    web.on("open", () => res(false));
    web.on("error", () => res(true));
  });
  assert.ok(refused, "a web page origin is refused");
  const app = new WebSocket("ws://127.0.0.1:47899");
  await new Promise((r) => app.on("open", r));
  app.send("not json");
  app.send(JSON.stringify({ type: "mute", muted: true }));
  await settle(100);
  assert.deepEqual(got, ["mute"], "garbage frame ignored, next frame handled");
  app.close();
  server.close();
}
console.log("ok 5 web pages are refused and a bad frame does not crash the socket");

// 6. the spoken question comes from the waiting action, not from the model (judge round 2, F1)
{
  const r = rig();
  const spoken: string[] = [];
  const say = (r.controller as unknown as { say?: unknown }).say; void say;
  await r.controller.ready(null);
  await r.bridge.sendPrompt("mock-auth", "work");
  r.setPlan([abort, commit, { text: "Should I commit and push the docs thread?" }]);
  await r.controller.onTranscript("Stop login and commit the docs.");
  await settle();
  const said = r.sent.filter((m): m is Extract<ServerMessage, { type: "transcript" }> => m.type === "transcript" && m.entry.role === "assistant").map((m) => m.entry.text).join(" ");
  assert.ok(!/commit and push the docs/.test(said), `the model's question was not spoken: ${said}`);
  assert.match(said, /Stop the running turn in "Add rate limiting to login"\? Say yes or no\./, `the app spoke the waiting action: ${said}`);
  void spoken;
}
console.log("ok 6 the question the user hears is the action a yes will run");

// 7. tolerant yes, still strict
for (const phrase of ["Yes, go ahead please.", "Yes please do it.", "Yes, yes.", "Approve it.", "Uh, yes.", "Yeah go for it."]) assert.equal(confirmAnswer(phrase), true, `"${phrase}" is a yes`);
for (const phrase of ["Yes, but not now.", "Yes and push too.", "No, do it.", "Yes no."]) assert.equal(confirmAnswer(phrase), null, `"${phrase}" is not a clear answer`);
console.log("ok 7 natural yes phrases pass, mixed ones do not");

// 8. hands-free: a yes heard while we talk is ignored
{
  const r = rig();
  await r.controller.ready(null);
  r.controller.setMode("vad");
  await r.bridge.sendPrompt("mock-auth", "work");
  r.setPlan([abort, { text: "Okay." }]);
  await r.controller.onTranscript("Stop the login thread.");
  await settle();
  r.controller.onSpeechStart(); // the speaker was talking or just stopped
  r.controller.onSpeechEnd();
  await r.controller.onTranscript("Okay.");
  await settle();
  assert.deepEqual(gated(r.bridge), [], "our own echo did not approve");
  assert.ok(r.controller.pending, "the question is still open");
}
console.log("ok 8 hands-free echo cannot approve");

// 9. stopping an idle thread opens no question
{
  const r = rig();
  await r.controller.ready(null);
  r.setPlan([{ toolUse: { name: "abortTurn", input: { threadId: "mock-chess" } } }, { text: "Nothing to stop." }]);
  await r.controller.onTranscript("Stop the chess thread.");
  await settle();
  assert.equal(r.controller.pending, null, "no question for an idle thread");
}
console.log("ok 9 an idle thread opens no stop question");
console.log("confirm gate: all checks passed");
