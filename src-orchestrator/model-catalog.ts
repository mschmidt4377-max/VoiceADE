// Turns "Sonnet 5.5, high effort" into the model selection T3 Code expects.
// T3 Code lists its models and their options in the `server.getConfig` reply (providers[].models[]).
// A selection on the wire is { instanceId, model, options?: [{ id, value }] }, and the effort option
// is a "select" option whose id is "effort" (Claude), "reasoningEffort" (Codex) or "variant" (OpenCode).
import { z } from "zod";

export type ModelSelection = { instanceId: string; model: string; options?: Array<{ id: string; value: string | boolean }> };
export type ModelRequest = { model?: string; effort?: string };

type EffortOption = { id: string; values: Array<{ id: string; label: string }> };
export type CatalogModel = {
  instanceId: string;
  slug: string;
  name: string;
  aliases: string[];
  legacy: boolean;
  /** True for models served through another provider (for example OpenCode's ZenMux). */
  viaSubProvider: boolean;
  effort: EffortOption | null;
};

const EFFORT_OPTION_IDS = new Set(["effort", "reasoningEffort", "variant"]);

const descriptor = z.looseObject({
  id: z.string(),
  type: z.string().optional(),
  options: z.array(z.looseObject({ id: z.string(), label: z.string().optional() })).optional(),
});
const configSchema = z.looseObject({
  providers: z.array(
    z.looseObject({
      instanceId: z.string(),
      enabled: z.boolean().optional(),
      models: z
        .array(
          z.looseObject({
            slug: z.string(),
            name: z.string().optional(),
            aliases: z.array(z.string()).optional(),
            isLegacy: z.boolean().optional(),
            subProvider: z.string().optional(),
            capabilities: z.looseObject({ optionDescriptors: z.array(descriptor).optional() }).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

/** Reads the model list out of a `server.getConfig` reply. Disabled providers are skipped. */
export function catalogFromConfig(config: unknown): CatalogModel[] {
  const parsed = configSchema.parse(config);
  return parsed.providers
    .filter((p) => p.enabled !== false)
    .flatMap((p) =>
      (p.models ?? []).map((m): CatalogModel => {
        const effort = m.capabilities?.optionDescriptors?.find((d) => d.type === "select" && EFFORT_OPTION_IDS.has(d.id));
        return {
          instanceId: p.instanceId,
          slug: m.slug,
          name: m.name ?? m.slug,
          aliases: m.aliases ?? [],
          legacy: m.isLegacy ?? false,
          viaSubProvider: m.subProvider !== undefined,
          effort: effort ? { id: effort.id, values: (effort.options ?? []).map((o) => ({ id: o.id, label: o.label ?? o.id })) } : null,
        };
      }),
    );
}

/** "Sonnet 5.5", "sonnet-5.5" and "SONNET 5 5" all become "sonnet55". */
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

const names = (models: CatalogModel[]) => [...new Set(models.filter((m) => !m.legacy).map((m) => `"${m.name}"`))].slice(0, 12).join(", ");

function findModel(catalog: CatalogModel[], wanted: string, base: ModelSelection | undefined): CatalogModel {
  const key = squash(wanted);
  if (!key) throw new Error("The model name is empty.");
  const exact = catalog.filter((m) => [m.slug, m.name, ...m.aliases].some((n) => squash(n) === key));
  let matches = exact.length > 0 ? exact : catalog.filter((m) => !m.legacy && [m.slug, m.name].some((n) => squash(n).includes(key)));
  // The same model can show up twice (direct, and through another provider). Prefer the direct, current one.
  for (const keep of [(m: CatalogModel) => !m.legacy, (m: CatalogModel) => !m.viaSubProvider, (m: CatalogModel) => m.instanceId === base?.instanceId]) {
    const kept = matches.filter(keep);
    if (kept.length > 0) matches = kept;
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new Error(`No model matches "${wanted}". Available: ${names(catalog)}.`);
  throw new Error(`"${wanted}" matches more than one model: ${names(matches)}. Ask which one.`);
}

function applyEffort(model: CatalogModel, wanted: string): { id: string; value: string } {
  if (!model.effort) throw new Error(`${model.name} has no effort setting.`);
  const key = squash(wanted);
  const value = model.effort.values.find((v) => squash(v.id) === key || squash(v.label) === key);
  if (!value) throw new Error(`${model.name} has no effort "${wanted}". Choices: ${model.effort.values.map((v) => v.id).join(", ")}.`);
  return { id: model.effort.id, value: value.id };
}

/**
 * The selection to send to T3. `base` is the selection to start from: with no model named it is kept
 * (so a copied model stays as it was); an effort alone changes just the effort on it.
 * A named model starts with no options, so it runs at its own default effort unless one is named.
 */
export function resolveModelSelection(catalog: CatalogModel[], request: ModelRequest, base: ModelSelection | undefined): ModelSelection {
  const model = request.model?.trim();
  const effort = request.effort?.trim();
  if (!model && !effort) {
    if (!base) throw new Error("No model to start from.");
    return base;
  }
  let selection: ModelSelection;
  let entry: CatalogModel;
  if (model) {
    entry = findModel(catalog, model, base);
    selection = { instanceId: entry.instanceId, model: entry.slug };
  } else {
    if (!base) throw new Error("No model to start from.");
    const current = catalog.find((m) => m.instanceId === base.instanceId && m.slug === base.model);
    if (!current) throw new Error(`T3 Code does not list the current model "${base.model}", so its effort cannot be changed. Name a model too.`);
    entry = current;
    selection = { ...base, options: base.options?.filter((o) => o.id !== current.effort?.id) };
  }
  if (effort) selection = { ...selection, options: [...(selection.options ?? []), applyEffort(entry, effort)] };
  if (selection.options?.length === 0) delete selection.options;
  return selection;
}

/** The effort value in a selection, or null if it carries none. */
export function effortOf(selection: ModelSelection): string | null {
  const option = selection.options?.find((o) => EFFORT_OPTION_IDS.has(o.id));
  return typeof option?.value === "string" ? option.value : null;
}
