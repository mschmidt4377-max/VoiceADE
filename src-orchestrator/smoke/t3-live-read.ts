// Read-only check of LiveT3Bridge against the running T3 Code: token, snapshot, live stream, diff call.
// It sends no prompts and changes nothing. The token it mints is revoked at the end.
import assert from "node:assert/strict";
import { loadConfig } from "../config.ts";
import { killAllOwned } from "../processes.ts";
import { LiveT3Bridge } from "../t3-bridge.ts";
import { ensureT3Running, T3TokenSource } from "../t3-process.ts";

const config = await loadConfig();
const { origin, launched } = await ensureT3Running(config, console.log);
const tokens = new T3TokenSource(config);
const bridge = new LiveT3Bridge({ origin, getToken: () => tokens.get(), log: console.log });
try {
  await bridge.start();
  const threads = await bridge.listThreads();
  assert.ok(threads.length > 0, "listThreads returned threads");
  console.log(`ok attached to ${origin}${launched ? " (launched)" : ""}: ${threads.length} threads`);
  const active = await bridge.getActiveThreadState();
  assert.ok(active, "getActiveThreadState returned a thread");
  console.log(`ok active thread: "${active.title}" status=${active.status} working=${active.isWorking} pending=${active.pendingAction?.kind ?? "none"}`);
  const diff = await bridge.getLatestDiffSummary(active.id);
  console.log(`ok getLatestDiffSummary: available=${diff.available} files=${diff.files.length} ${diff.reason ?? ""}`);
  await new Promise((r) => setTimeout(r, 3000));
  console.log(`ok live stream stayed up 3 s; threads now ${(await bridge.listThreads()).length}`);
} finally {
  await bridge.close();
  await tokens.revoke();
  killAllOwned();
}
