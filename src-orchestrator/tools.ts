// The tools Claude can call, each with its schema, safety class, and runner. One table so the
// schema sent to the API, the validation, and the gate can never drift apart.
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { T3Bridge, ThreadSummary } from "./t3-bridge.ts";

export type Safety = "safe" | "gated";

type ToolSpec<S extends z.ZodObject> = {
  description: string;
  input: S;
  safety: Safety;
  run: (bridge: T3Bridge, input: z.infer<S>) => Promise<unknown>;
  /** One line for the confirmation strip and the spoken question. Gated tools only. */
  confirmText?: (input: z.infer<S>, thread: ThreadSummary | null) => string;
};

const threadId = z.string().min(1).describe("Thread id from listThreads or getActiveThreadState.");
const model = z
  .string()
  .min(1)
  .optional()
  .describe('Model the user named, as they said it, for example "Sonnet 5.5" or "opus". Leave out unless the user names one.');
const effort = z
  .string()
  .min(1)
  .optional()
  .describe('Effort level the user named, for example "low", "medium", "high", "extra high", "max". Leave out unless the user names one.');

// sendPrompt is safe, but a prompt that matches one of these is gated: the user must say yes first.
// A stem like `delet\w*` also matches "deletes", "deleted", "deleting", "deletion".
// A false match costs one "yes". A missed match is worse, so the list leans wide.
// smoke/risky-prompt.ts lists phrases that must and must not match.
const RISKY_PROMPTS: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: "publishes code",
    pattern:
      /\b(commit\w*|push\w*|force[- ]?push\w*|merg\w*|rebas\w*|cherry[- ]?pick\w*|squash\w*|amend\w*|ship\s+(it|this|that)|land\s+(it|this|that)|check\s+(it|this|that|these|those|everything|(the\s+|your\s+)?changes)\s+in\b|(open|create|submit|raise|make|file)\s+(a\s+|the\s+|an?\s+new\s+)?(pull\s+request|p\.?\s?r)\b|tag\s+(a\s+|the\s+|this\s+)?(release|version))/i,
  },
  {
    reason: "releases or deploys",
    pattern: /\b(deploy\w*|publish\w*|releas\w*|go\s+live|roll(ing|ed)?\s+(it\s+|this\s+)?out|rollout)\b/i,
  },
  {
    reason: "throws work away",
    pattern:
      /(\bgit\s+reset\b|\breset\s+--|\bhard\s+reset\b|\breset\s+(the\s+|your\s+)?(branch|repo\w*|changes|everything|work|head)\b|\breset\s+to\b|\bgit\s+clean\b|\bgit\s+checkout\s+--|\bgit\s+restore\b|\bdiscard\w*|\brevert\w*|\broll\s*back\w*|\bstash\s+(drop|clear)\b|\bthrow\s+(it\s+|this\s+|that\s+|everything\s+)?away\b|\bstart\s+over\b|\bundo\s+(all|every|everything)\b)/i,
  },
  {
    reason: "deletes something",
    pattern:
      /(\bdelet\w*|\brm\s+-\w+|\b(rm|del|rmdir|rd)\s+\S|\beras\w*|\bpurg\w*|\bnuk\w*|\bdestroy\w*|\bwip(e|es|ed|ing)\b|\bget\s+rid\s+of\b|\btruncat\w*|\bdrop\s+(\S+\s+){0,2}?(tables?|databases?|db|schemas?|collections?|index(es)?)\b|\buninstall\w*|\bremov\w*\s+(\S+\s+){0,3}?(files?|folders?|director(y|ies)|branch(es)?|repo(sitory|sitories|s)?|databases?|tables?|data|everything|all)\b)/i,
  },
  {
    reason: "runs commands on your computer",
    pattern:
      /(\brun(s|ning)?\s+(\S+\s+){0,3}?(shell|commands?|scripts?|terminal|bash|powershell|cmd|cli)\b|\bexecut\w*|\bsudo\b|\bchmod\b|\bchown\b|\bas\s+(an?\s+)?admin\w*|\bregistry\b|\bformat\s+(the\s+|a\s+)?(disk|drive|partition)|\b(kill|taskkill|pkill)\b|\b(shut\s*down|reboot)\b|\brestart\s+(the\s+|my\s+)?(computer|machine|pc|server)\b|\b(npm|pnpm|yarn|bun|pip|pipx|uv|cargo|winget|choco|scoop|brew|apt|apt-get)\s+(install|add|i|remove|uninstall)\b|\binstall\w*\s+(\S+\s+){0,3}?(packages?|dependenc(y|ies)|globally|tools?)\b|\bcurl\b|\bwget\b|\b(invoke-webrequest|iwr|iex)\b)/i,
  },
  {
    reason: "touches secrets",
    pattern: /(\bapi[- ]?keys?\b|\bsecrets?\b|\bpasswords?\b|\bcredentials?\b|(^|[\s"'`])\.env\b|\bprivate\s+keys?\b|\bssh\s+keys?\b)/i,
  },
  {
    reason: "changes a database",
    pattern:
      /(\bmigrat\w*\s+(\S+\s+){0,2}?(database|db|schema|data)\b|\b(run|apply)\s+(the\s+|all\s+|any\s+)?migrations?\b|\bseed\s+(the\s+)?(database|db)\b|\b(alter|update|insert\s+into)\s+(the\s+)?(table|database|db)\b)/i,
  },
  {
    reason: "touches production",
    pattern: /\b(production|prod)\b/i,
  },
  {
    reason: "skips a safety check",
    pattern: /(--force\b|--no-verify\b|\bskip\s+(the\s+)?(tests?|hooks?|checks?|ci|review)\b|\bdisable\s+(the\s+)?(tests?|hooks?|checks?|ci|lint\w*)\b|\bforce\b)/i,
  },
];

/** Every reason a prompt is risky, joined for the confirmation strip. Null if it is not risky. */
export function riskReasons(prompt: string): string | null {
  const all = RISKY_PROMPTS.filter((r) => r.pattern.test(prompt)).map((r) => r.reason);
  return all.length ? all.join(", ") : null;
}

/** Why a prompt is risky, or null if it is not. */
export function riskReason(prompt: string): string | null {
  return RISKY_PROMPTS.find((r) => r.pattern.test(prompt))?.reason ?? null;
}

function spec<S extends z.ZodObject>(s: ToolSpec<S>): ToolSpec<S> {
  return s;
}

export const TOOLS = {
  listThreads: spec({
    description: "List T3 Code threads (newest first) with status, project, pending approval, and latest message.",
    input: z.object({}),
    safety: "safe",
    run: async (bridge) => (await bridge.listThreads()).slice(0, 25),
  }),
  getActiveThreadState: spec({
    description: "Get one thread's state. Without threadId, returns the thread that most needs attention.",
    input: z.object({ threadId: threadId.optional() }),
    safety: "safe",
    run: (bridge, input) => bridge.getActiveThreadState(input.threadId),
  }),
  getLatestDiffSummary: spec({
    description: "Summarize the files changed by a thread's latest turn, with a truncated diff excerpt.",
    input: z.object({ threadId }),
    safety: "safe",
    run: (bridge, input) => bridge.getLatestDiffSummary(input.threadId),
  }),
  sendPrompt: spec({
    description: "Send a message to a thread's coding agent. A busy thread gets it as its next turn.",
    input: z.object({ threadId, prompt: z.string().min(1).describe("The message, written as the user would type it.") }),
    safety: "safe",
    run: async (bridge, input) => {
      await bridge.sendPrompt(input.threadId, input.prompt);
      return { sent: true };
    },
    confirmText: (input, thread) => {
      const reason = riskReasons(input.prompt);
      return `Send to "${thread?.title ?? input.threadId}"${reason ? ` (${reason})` : ""}: "${input.prompt}"`;
    },
  }),
  listProjects: spec({
    description: "List the T3 Code projects a new thread can be opened in.",
    input: z.object({}),
    safety: "safe",
    run: (bridge) => bridge.listProjects(),
  }),
  newThread: spec({
    description:
      "Open a new thread in a project. With a prompt, the coding agent starts on it right away. Without one, the thread opens empty. Use listProjects if unsure of the project name. The thread copies the model the project already uses, unless the user names a model or an effort.",
    input: z.object({
      project: z.string().min(1).describe("Project title or id."),
      prompt: z.string().min(1).optional().describe("The first message, written as the user would type it."),
      title: z.string().min(1).optional().describe("Thread title. Defaults to the start of the prompt."),
      model,
      effort,
    }),
    safety: "safe",
    run: async (bridge, input) => {
      const thread = await bridge.createThread(input);
      return { created: true, threadId: thread.id, title: thread.title, project: thread.projectTitle, model: thread.model, effort: thread.effort };
    },
    confirmText: (input) => {
      const reason = input.prompt ? riskReasons(input.prompt) : null;
      return `Open a new thread in "${input.project}"${reason ? ` (${reason})` : ""}${input.prompt ? `: "${input.prompt}"` : ""}`;
    },
  }),
  setThreadModel: spec({
    description:
      "Change the model, the effort, or both on an existing thread. It applies to the thread's next turn. Name only what the user named: an effort alone keeps the current model.",
    input: z.object({ threadId, model, effort }),
    safety: "safe",
    run: async (bridge, input) => {
      const thread = await bridge.setThreadModel(input.threadId, input);
      return { changed: true, threadId: thread.id, title: thread.title, model: thread.model, effort: thread.effort };
    },
  }),
  approvePendingAction: spec({
    description: "Answer a thread's pending approval request. Requires the user's confirmation; it is never run directly.",
    input: z.object({
      threadId,
      actionId: z.string().min(1).describe("pendingAction.id from the thread state."),
      decision: z.enum(["accept", "decline"]).default("accept"),
    }),
    safety: "gated",
    run: async (bridge, input) => {
      await bridge.approvePendingAction(input.threadId, input.actionId, input.decision);
      return { done: true };
    },
    confirmText: (input, thread) =>
      `${input.decision === "accept" ? "Approve" : "Decline"} the ${thread?.pendingAction?.kind ?? "pending"} request in "${thread?.title ?? input.threadId}"`,
  }),
  abortTurn: spec({
    description: "Stop a thread's running turn. Requires the user's confirmation; it is never run directly.",
    input: z.object({ threadId }),
    safety: "gated",
    run: async (bridge, input) => {
      await bridge.abortTurn(input.threadId);
      return { stopped: true };
    },
    confirmText: (input, thread) => `Stop the running turn in "${thread?.title ?? input.threadId}"`,
  }),
};

export type ToolName = keyof typeof TOOLS;

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(TOOLS, name);
}

export function classify(name: ToolName, input: Record<string, unknown>): Safety {
  if ((name === "sendPrompt" || name === "newThread") && typeof input.prompt === "string" && riskReason(input.prompt)) return "gated";
  return TOOLS[name].safety;
}

export const TOOL_DEFINITIONS: Anthropic.Beta.BetaTool[] = Object.entries(TOOLS).map(([name, tool]) => ({
  name,
  description: tool.description,
  eager_input_streaming: true,
  input_schema: z.toJSONSchema(tool.input, { io: "input" }) as Anthropic.Beta.BetaTool.InputSchema,
}));
