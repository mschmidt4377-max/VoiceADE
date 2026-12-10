// Runs every smoke check in order and stops at the first failure.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const checks = ["hard-stop.ts", "transcript.ts", "risky-prompt.ts", "confirm-gate.ts", "model-catalog.ts", "tool-roundtrip.ts", "speech-health.ts", "voice-e2e.ts", ...(process.env.MOCK_T3 === "1" ? [] : ["t3-live-read.ts"])];
for (const check of checks) {
  console.log(`\n== ${check}`);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(check, import.meta.url))], { stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`\nFAILED: ${check}`);
    process.exit(result.status ?? 1);
  }
}
console.log("\nAll smoke checks passed.");
