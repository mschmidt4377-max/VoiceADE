// Model and effort matching, with no network. The fixture copies the shape of a real T3 Code
// `server.getConfig` reply, including the cases that bit: the same model listed twice (direct and
// through OpenCode), a legacy model, and a disabled provider.
import assert from "node:assert/strict";
import { catalogFromConfig, effortOf, resolveModelSelection, type ModelSelection } from "../model-catalog.ts";

const effort = (id: string, values: string[]) => ({
  id,
  type: "select",
  options: values.map((v) => ({ id: v, label: v === "xhigh" ? "Extra High" : v })),
});
const claudeEffort = effort("effort", ["low", "medium", "high", "xhigh", "max"]);
const catalog = catalogFromConfig({
  providers: [
    {
      instanceId: "claudeAgent",
      enabled: true,
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus", "opus-5.5"], capabilities: { optionDescriptors: [claudeEffort, { id: "fastMode", type: "boolean" }] } },
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet", "sonnet-5.5", "claude-sonnet-5.5"], capabilities: { optionDescriptors: [claudeEffort] } },
        { slug: "claude-sonnet-5", name: "Claude Sonnet 5", aliases: ["sonnet-5"], isLegacy: true, capabilities: { optionDescriptors: [claudeEffort] } },
        { slug: "claude-fable-5-2", name: "Claude Fable 5.2", aliases: ["fable"], capabilities: { optionDescriptors: [claudeEffort] } },
        { slug: "no-effort-model", name: "Plain Model" },
      ],
    },
    {
      instanceId: "codex",
      enabled: true,
      models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", capabilities: { optionDescriptors: [effort("reasoningEffort", ["low", "medium", "high"])] } }],
    },
    {
      instanceId: "opencode",
      enabled: true,
      models: [
        { slug: "zenmux/anthropic/claude-opus-5.5", name: "Claude Opus 5.5", subProvider: "ZenMux", capabilities: { optionDescriptors: [effort("variant", ["low", "high"])] } },
      ],
    },
    { instanceId: "grok", enabled: false, models: [{ slug: "grok-build", name: "Grok Build" }] },
  ],
});
const base: ModelSelection = { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "fastMode", value: true }] };
const resolve = (request: { model?: string; effort?: string }) => resolveModelSelection(catalog, request, base);

// 1. The sentence from the request: "Sonnet 5.5, high effort"
assert.deepEqual(resolve({ model: "Sonnet 5.5", effort: "high" }), {
  instanceId: "claudeAgent",
  model: "claude-sonnet-5-5",
  options: [{ id: "effort", value: "high" }],
});
console.log("ok 1 'Sonnet 5.5' + 'high' picks claude-sonnet-5-5 at high effort");

// 2. Spelling does not matter: alias, full name, id, spaces, case
for (const wanted of ["sonnet", "SONNET 5.5", "claude sonnet 5.5", "claude-sonnet-5-5", "Sonnet-5.5"]) {
  assert.equal(resolve({ model: wanted }).model, "claude-sonnet-5-5", wanted);
}
console.log("ok 2 alias, full name, id and loose spelling all match");

// 3. No model named: the copy is kept exactly (the default behavior)
assert.equal(resolve({}), base);
console.log("ok 3 naming nothing returns the copied selection unchanged");

// 4. A named model with no effort starts clean, so it runs at its own default
assert.deepEqual(resolve({ model: "opus" }), { instanceId: "claudeAgent", model: "claude-opus-5-5" });
console.log("ok 4 a named model carries no leftover options");

// 5. Effort alone keeps the model and its other options
assert.deepEqual(resolve({ effort: "Extra High" }), {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "fastMode", value: true }, { id: "effort", value: "xhigh" }],
});
assert.deepEqual(resolveModelSelection(catalog, { effort: "low" }, { ...base, options: [{ id: "effort", value: "max" }] }).options, [{ id: "effort", value: "low" }]);
console.log("ok 5 effort alone changes only the effort");

// 6. The same model listed twice resolves to the direct one
assert.equal(resolve({ model: "Claude Opus 5.5" }).instanceId, "claudeAgent");
console.log("ok 6 direct provider wins over the same model via OpenCode");

// 7. Another provider's own effort option name is used
assert.deepEqual(resolve({ model: "gpt-6-luna", effort: "high" }), { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "high" }] });
console.log("ok 7 Codex's reasoningEffort option is used for Codex");

// 8. Errors tell the model what the choices are
assert.throws(() => resolve({ model: "gemini" }), /No model matches "gemini"\. Available: .*Claude Sonnet 5\.5/);
assert.throws(() => resolve({ model: "grok build" }), /No model matches/, "a disabled provider is not offered");
assert.throws(() => resolve({ model: "sonnet", effort: "turbo" }), /no effort "turbo"\. Choices: low, medium, high, xhigh, max/);
assert.throws(() => resolve({ model: "plain model", effort: "high" }), /has no effort setting/);
assert.throws(() => resolveModelSelection(catalog, { effort: "high" }, { instanceId: "claudeAgent", model: "gone" }), /does not list the current model "gone"/);
console.log("ok 8 unknown model, disabled provider, bad effort and no-effort model give usable errors");

// 9. A legacy model is reachable only by its exact name
assert.equal(resolve({ model: "sonnet 5" }).model, "claude-sonnet-5");
assert.throws(() => resolve({ model: "claude" }), /matches more than one model/);
console.log("ok 9 legacy models need an exact name; a vague name asks which");

assert.equal(effortOf({ instanceId: "x", model: "y", options: [{ id: "effort", value: "high" }] }), "high");
assert.equal(effortOf({ instanceId: "x", model: "y" }), null);
console.log("model catalog: all checks passed");
