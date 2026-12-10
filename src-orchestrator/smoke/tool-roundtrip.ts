// Mock Opus 5.5 tool-call round trip against MockT3Bridge. No network, no API spend.
//   1. safe tool: model calls listThreads, gets the result, speaks a summary.
//   2. gated tool: model calls abortTurn; the bridge is NOT called; confirm_required is emitted.
//   3. voice "yes" runs the gated action; a risky sendPrompt is gated too.
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { ApiBrain } from "../brain.ts";
import { SYSTEM_PROMPT, VoiceController, type OverlaySink } from "../controller.ts";
import { scriptedLlm } from "../llm.ts";
import { MockT3Bridge } from "../mock-t3-bridge.ts";
import type { ServerMessage } from "../protocol.ts";
import type { Tts } from "../speech.ts";

const sent: ServerMessage[] = [];
const spoken: string[] = [];
const sink: OverlaySink = { send: (m) => void sent.push(m), audio: () => {} };
const tts: Tts = {
  async *stream(text) {
    spoken.push(text);
    yield new Uint8Array(4);
  },
  async stop() {},
};

const lastToolResult = (messages: Anthropic.Beta.BetaMessageParam[]) => {
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content)) return null;
  const block = last.content.find((b) => b.type === "tool_result") as Anthropic.Beta.BetaToolResultBlockParam | undefined;
  return block ? String(block.content) : null;
};

let plan: Array<{ text?: string; toolUse?: { name: string; input: Record<string, unknown> } }> = [];
const toolResultsSeenByModel: string[] = [];
const llm = scriptedLlm((messages) => {
  const result = lastToolResult(messages);
  if (result) toolResultsSeenByModel.push(result);
  const next = plan.shift();
  assert.ok(next, `model called more times than scripted; last message: ${JSON.stringify(messages.at(-1)).slice(0, 200)}`);
  return next;
});

const bridge = new MockT3Bridge({ turnMs: 60_000, askApproval: false });
const controller = new VoiceController({
  brain: new ApiBrain(llm, SYSTEM_PROMPT),
  bridge,
  tts,
  sink,
  settings: { mode: "ptt", claudeVia: "api", muted: false, voice: "af_heart", hotkey: "Ctrl+Shift+Space" },
});
await controller.ready(null);
const settle = () => new Promise((r) => setTimeout(r, 50));

// 1. safe tool round trip
plan = [
  { toolUse: { name: "listThreads", input: {} } },
  { text: "You have three threads. The newest is about chess." },
];
await controller.onTranscript("What am I working on?");
await settle();
assert.deepEqual(bridge.calls.map((c) => c.method).filter((m) => m === "listThreads"), ["listThreads"], "listThreads ran once");
assert.match(toolResultsSeenByModel[0] ?? "", /Fix chess engine castling bug/, "model received the listThreads result");
assert.ok(spoken.some((s) => s.includes("three threads")), `summary was spoken: ${JSON.stringify(spoken)}`);
console.log("ok 1 safe tool round trip: listThreads -> result -> spoken summary");

// 2. gated tool is held for confirmation
await bridge.sendPrompt("mock-auth", "add tests");
const callsBefore = bridge.calls.length;
plan = [
  { toolUse: { name: "abortTurn", input: { threadId: "mock-auth" } } },
  { text: "Should I stop the login thread?" },
];
await controller.onTranscript("Stop the login thread.");
await settle();
assert.equal(bridge.calls.slice(callsBefore).some((c) => c.method === "abortTurn"), false, "abortTurn was NOT executed");
const confirm = sent.find((m): m is Extract<ServerMessage, { type: "confirm_required" }> => m.type === "confirm_required");
assert.ok(confirm, "confirm_required was emitted");
assert.match(confirm.confirmation.summary, /Stop the running turn in "Add rate limiting to login"/);
console.log(`ok 2 gated tool held: confirm_required "${confirm.confirmation.summary}"`);

// 3. voice confirmation executes it
await controller.onTranscript("Yes, do it.");
await settle();
assert.ok(bridge.calls.some((c) => c.method === "abortTurn"), "abortTurn ran after yes");
assert.ok(sent.some((m) => m.type === "confirm_cleared" && m.id === confirm.confirmation.id), "confirm_cleared sent");
assert.equal((await bridge.getActiveThreadState("mock-auth"))?.status, "interrupted");
console.log("ok 3 voice 'yes' executed abortTurn");

// 4. a risky prompt is escalated to gated, and "no" cancels it
plan = [
  { toolUse: { name: "sendPrompt", input: { threadId: "mock-docs", prompt: "commit and push to main" } } },
  { text: "Send that commit and push request?" },
];
await controller.onTranscript("Tell the docs thread to commit and push.");
await settle();
assert.equal(bridge.calls.some((c) => c.method === "sendPrompt" && c.args[0] === "mock-docs"), false, "risky sendPrompt held");
await controller.onTranscript("No.");
await settle();
assert.equal(bridge.calls.some((c) => c.method === "sendPrompt" && c.args[0] === "mock-docs"), false, "cancelled prompt never sent");
console.log("ok 4 risky sendPrompt gated, 'no' cancelled it");

// 5. newThread: a normal prompt runs at once, a risky one is held, a bad project name is an error
plan = [
  { toolUse: { name: "newThread", input: { project: "chess", prompt: "Add an opening book" } } },
  { text: "Opened a new thread in NewChessMaster." },
];
await controller.onTranscript("Start a chess thread to add an opening book.");
await settle();
const made = bridge.calls.find((c) => c.method === "createThread");
assert.ok(made, "newThread reached the bridge");
const madeThread = (await bridge.listThreads()).find((t) => t.title === "Add an opening book");
assert.equal(madeThread?.projectTitle, "NewChessMaster", "thread opened in the matched project");
assert.equal(madeThread?.isWorking, true, "the prompt started the agent");
assert.ok(sent.some((m) => m.type === "target" && m.thread?.id === madeThread?.id), "'it' now means the new thread");
console.log("ok 5 newThread opened a thread and retargeted");

plan = [
  { toolUse: { name: "newThread", input: { project: "chess", prompt: "push to main" } } },
  { text: "Open that thread and push to main?" },
];
const before = bridge.calls.filter((c) => c.method === "createThread").length;
await controller.onTranscript("New chess thread: push to main.");
await settle();
assert.equal(bridge.calls.filter((c) => c.method === "createThread").length, before, "risky newThread held");
await controller.onTranscript("Yes.");
await settle();
assert.equal(bridge.calls.filter((c) => c.method === "createThread").length, before + 1, "'yes' opened it");
console.log("ok 6 risky newThread gated until 'yes'");

plan = [
  { toolUse: { name: "newThread", input: { project: "nonesuch", prompt: "hi" } } },
  { text: "I could not find that project." },
];
await controller.onTranscript("New thread in nonesuch.");
await settle();
assert.match(toolResultsSeenByModel.at(-1) ?? "", /No project matches "nonesuch"/, "model got a usable error");
console.log("ok 7 unknown project reports the real project names");

// 8. newThread with a named model and effort, and with none (the copy stays the default)
plan = [
  { toolUse: { name: "newThread", input: { project: "chess", prompt: "Tune the evaluation", model: "Sonnet 5.5", effort: "high" } } },
  { text: "Opened it on Sonnet 5.5 at high effort." },
];
await controller.onTranscript("Open a chess thread on Sonnet 5.5, high effort, to tune the evaluation.");
await settle();
const tuned = (await bridge.listThreads()).find((t) => t.title === "Tune the evaluation");
assert.equal(tuned?.model, "claude-sonnet-5-5");
assert.equal(tuned?.effort, "high");
assert.match(toolResultsSeenByModel.at(-1) ?? "", /claude-sonnet-5-5/, "the model heard which model it got");
assert.equal(madeThread?.model, "claude-opus-5-5", "the thread with no model named kept the copied model");
assert.equal(madeThread?.effort, null);
console.log("ok 8 newThread honored model + effort; with none named it kept the copied model");

// 9. setThreadModel changes an existing thread; effort alone keeps the model; bad names are usable errors
plan = [
  { toolUse: { name: "setThreadModel", input: { threadId: "mock-docs", model: "haiku" } } },
  { text: "Switched it to Haiku." },
];
await controller.onTranscript("Switch the docs thread to Haiku.");
await settle();
assert.equal((await bridge.getActiveThreadState("mock-docs"))?.model, "claude-haiku-5-5");
plan = [
  { toolUse: { name: "setThreadModel", input: { threadId: "mock-docs", effort: "max" } } },
  { text: "Set it to max effort." },
];
await controller.onTranscript("Make that max effort.");
await settle();
const docs = await bridge.getActiveThreadState("mock-docs");
assert.equal(docs?.model, "claude-haiku-5-5", "effort alone kept the model");
assert.equal(docs?.effort, "max");
plan = [
  { toolUse: { name: "setThreadModel", input: { threadId: "mock-docs", model: "gemini" } } },
  { text: "T3 has no Gemini." },
];
await controller.onTranscript("Switch it to Gemini.");
await settle();
assert.match(toolResultsSeenByModel.at(-1) ?? "", /No model matches "gemini"\. Available: .*Claude Haiku 5\.5/, "model got the real choices");
console.log("ok 9 setThreadModel changed model, then effort only; unknown model listed the choices");

await bridge.close();
console.log("tool round trip: all checks passed");
