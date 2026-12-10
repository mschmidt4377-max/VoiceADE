// A Brain runs one spoken request to completion: it streams reply text and calls tools through the
// controller's hooks, which own the safety gate. Two backends:
//   ApiBrain          - Messages API with an API key (or a scripted Llm in tests).
//   SubscriptionBrain - Claude Agent SDK, which signs in with the user's Claude subscription.
import type Anthropic from "@anthropic-ai/sdk";
import { createSdkMcpServer, query, tool, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { MODEL, type Llm } from "./llm.ts";
import { TOOL_DEFINITIONS, TOOLS, type ToolName } from "./tools.ts";

export type ToolOutcome = { content: string; isError: boolean };

export type TurnHooks = {
  onText(delta: string): void;
  runTool(name: string, input: unknown): Promise<ToolOutcome>;
};

export interface Brain {
  readonly kind: "api" | "subscription";
  turn(said: string, hooks: TurnHooks, signal: AbortSignal): Promise<void>;
  close(): void;
}

const MAX_HISTORY = 60;

export class ApiBrain implements Brain {
  readonly kind = "api";
  #llm: Llm;
  #system: string;
  #history: Anthropic.Beta.BetaMessageParam[] = [];

  constructor(llm: Llm, system: string) {
    this.#llm = llm;
    this.#system = system;
  }

  async turn(said: string, hooks: TurnHooks, signal: AbortSignal): Promise<void> {
    if (this.#history.length > MAX_HISTORY) this.#history = [];
    this.#history.push({ role: "user", content: said });
    try {
      while (!signal.aborted) {
        const stream = this.#llm.stream({ system: this.#system, messages: this.#history, tools: TOOL_DEFINITIONS }, signal);
        stream.onText((delta) => hooks.onText(delta));
        const message = await stream.finalMessage();
        if (signal.aborted) return;
        this.#history.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
        if (message.stop_reason === "pause_turn") continue;
        const uses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
        if (message.stop_reason !== "tool_use" || uses.length === 0) return;
        const results = await Promise.all(
          uses.map(async (use): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
            const outcome = await hooks.runTool(use.name, use.input);
            return { type: "tool_result", tool_use_id: use.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) };
          }),
        );
        this.#history.push({ role: "user", content: results });
      }
    } finally {
      this.#closeDanglingToolUse();
    }
  }

  close(): void {}

  /** An interrupted turn can leave tool_use blocks without results, which the API rejects next turn. */
  #closeDanglingToolUse(): void {
    const last = this.#history.at(-1);
    if (last?.role !== "assistant" || !Array.isArray(last.content)) return;
    const uses = last.content.filter((b) => b.type === "tool_use") as Anthropic.Beta.BetaToolUseBlockParam[];
    if (uses.length === 0) return;
    this.#history.push({
      role: "user",
      content: uses.map((u) => ({ type: "tool_result" as const, tool_use_id: u.id, content: "Cancelled: the user interrupted.", is_error: true })),
    });
  }
}

/** A queue the SDK reads user messages from, so one Claude Code process stays warm across turns. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  #items: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;

  push(text: string): void {
    this.#items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage);
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.#closed) {
      const next = this.#items.shift();
      if (next) yield next;
      else await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

export type AccountSummary = { subscriptionType: string | null; apiKeySource: string | null };

export class SubscriptionBrain implements Brain {
  readonly kind = "subscription";
  #input = new InputQueue();
  #query: Query;
  #hooks: TurnHooks | null = null;
  #turnDone: (() => void) | null = null;
  #turnFailed: ((error: Error) => void) | null = null;
  #awaitingResult = false;
  #resultWaiters: Array<() => void> = [];

  constructor(system: string, cwd: string) {
    const server = createSdkMcpServer({
      name: "t3",
      version: "1.0.0",
      tools: (Object.keys(TOOLS) as ToolName[]).map((name) =>
        tool(name, TOOLS[name].description, TOOLS[name].input.shape, async (args) => {
          const outcome = (await this.#hooks?.runTool(name, args)) ?? { content: "No active turn.", isError: true };
          return { content: [{ type: "text", text: outcome.content }], isError: outcome.isError };
        }),
      ),
    });
    // Without an API key in the environment, Claude Code uses the signed-in Claude subscription.
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    this.#query = query({
      prompt: this.#input,
      options: {
        model: MODEL,
        effort: "low",
        thinking: { type: "adaptive" },
        systemPrompt: system,
        tools: [],
        mcpServers: { t3: server },
        allowedTools: Object.keys(TOOLS).map((name) => `mcp__t3__${name}`),
        settingSources: [],
        includePartialMessages: true,
        persistSession: false,
        cwd,
        env,
      },
    });
    void this.#pump();
  }

  async account(): Promise<AccountSummary> {
    const info = await this.#query.accountInfo();
    return { subscriptionType: info.subscriptionType ?? null, apiKeySource: info.apiKeySource ?? null };
  }

  async turn(said: string, hooks: TurnHooks, signal: AbortSignal): Promise<void> {
    // A stopped turn is still winding down inside Claude Code. Wait for its result, so a late tool call or
    // result cannot land in this turn. Until then no hooks are set, so a late tool call finds no active turn.
    if (this.#awaitingResult) {
      await Promise.race([new Promise<void>((resolve) => this.#resultWaiters.push(resolve)), new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
      this.#awaitingResult = false;
    }
    if (signal.aborted) return;
    this.#hooks = hooks;
    const done = new Promise<void>((resolve, reject) => {
      this.#turnDone = resolve;
      this.#turnFailed = reject;
    });
    signal.addEventListener("abort", () => {
      void this.#query.interrupt().catch(() => undefined);
      this.#finish();
    }, { once: true });
    this.#awaitingResult = true;
    this.#input.push(said);
    return done;
  }

  close(): void {
    this.#input.close();
    this.#query.close();
  }

  #finish(error?: Error): void {
    const [done, failed] = [this.#turnDone, this.#turnFailed];
    this.#turnDone = this.#turnFailed = null;
    this.#hooks = null;
    if (error) failed?.(error);
    else done?.();
  }

  async #pump(): Promise<void> {
    try {
      for await (const message of this.#query) {
        if (message.type === "stream_event" && message.parent_tool_use_id === null) {
          const event = message.event;
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") this.#hooks?.onText(event.delta.text);
        } else if (message.type === "result") {
          this.#awaitingResult = false;
          for (const wake of this.#resultWaiters.splice(0)) wake();
          this.#finish(message.subtype === "success" || !message.is_error ? undefined : new Error(`Claude Code: ${message.subtype}`));
        }
      }
    } catch (error) {
      this.#finish(error as Error);
    }
  }
}
