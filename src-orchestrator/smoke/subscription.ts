// Real Claude turns through the user's Claude subscription (Claude Agent SDK), against MockT3Bridge.
// Uses a little of the subscription's quota. Proves: subscription login (no API key), a safe tool call
// with a spoken answer, and a gated tool held for confirmation.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SubscriptionBrain } from "../brain.ts";
import { SYSTEM_PROMPT, VoiceController, type OverlaySink } from "../controller.ts";
import { MockT3Bridge } from "../mock-t3-bridge.ts";
import type { ServerMessage } from "../protocol.ts";
import type { Tts } from "../speech.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sent: ServerMessage[] = [];
const spoken: Array<{ at: number; text: string }> = [];
const sink: OverlaySink = { send: (m) => void sent.push(m), audio: () => {} };
const tts: Tts = {
  // eslint-disable-next-line require-yield
  async *stream(text) {
    spoken.push({ at: Date.now(), text });
  },
  async stop() {},
};

const brain = new SubscriptionBrain(SYSTEM_PROMPT, root);
const bridge = new MockT3Bridge({ turnMs: 600_000, askApproval: false });
try {
  const account = await brain.account();
  console.log(`ok signed in: plan=${account.subscriptionType} apiKeySource=${account.apiKeySource}`);
  assert.ok(account.subscriptionType, "Claude Code reports a subscription plan");
  assert.ok(!account.apiKeySource || account.apiKeySource === "none", "no API key in use");

  const controller = new VoiceController({
    brain,
    bridge,
    tts,
    sink,
    settings: { mode: "ptt", claudeVia: "subscription", muted: false, voice: "af_heart", hotkey: "Ctrl+Shift+Space" },
  });
  await controller.ready(null);

  for (const [i, question] of ["What threads do I have?", "What threads do I have now?"].entries()) {
    const t0 = Date.now();
    const before = spoken.length;
    const calls = bridge.calls.length;
    await controller.onTranscript(question);
    const reply = spoken.slice(before);
    assert.ok(bridge.calls.slice(calls).some((c) => c.method === "listThreads"), "Claude called listThreads");
    assert.ok(reply.length > 0, "Claude answered out loud");
    console.log(`ok turn ${i + 1}: first sentence after ${((reply[0]!.at - t0) / 1000).toFixed(1)} s, done after ${((Date.now() - t0) / 1000).toFixed(1)} s: "${reply.map((r) => r.text).join(" ")}"`);
  }

  await bridge.sendPrompt("mock-chess", "keep going");
  const callsBefore = bridge.calls.length;
  const findConfirm = () => sent.find((m): m is Extract<ServerMessage, { type: "confirm_required" }> => m.type === "confirm_required");
  const aborted = () => bridge.calls.slice(callsBefore).some((c) => c.method === "abortTurn");
  await controller.onTranscript("Stop the chess thread.");
  // Claude may ask one clarifying question before it reaches for the tool; answer it once.
  if (!findConfirm()) await controller.onTranscript("Yes, the chess thread. Stop it.");
  const confirm = findConfirm();
  assert.equal(aborted(), false, "abortTurn never runs before the user confirms");
  assert.ok(confirm, "confirm_required was emitted");
  console.log(`ok gated: "${confirm.confirmation.summary}", asked: "${spoken.at(-1)?.text}"`);

  await controller.onTranscript("Yes.");
  assert.ok(aborted(), "abortTurn ran after the spoken yes");
  assert.equal((await bridge.getActiveThreadState("mock-chess"))?.status, "interrupted");
  console.log("ok spoken 'yes' ran abortTurn");
  console.log("subscription: all checks passed");
} finally {
  brain.close();
  await bridge.close();
}
