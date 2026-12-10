import Anthropic from "@anthropic-ai/sdk";

export type LlmRequest = {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
};

export type LlmTurn = {
  onText(listener: (delta: string) => void): void;
  finalMessage(): Promise<Anthropic.Beta.BetaMessage>;
};

export interface Llm {
  stream(request: LlmRequest, signal: AbortSignal): LlmTurn;
}

export const MODEL = "claude-opus-5-5";

export function anthropicLlm(apiKey: string | null): Llm {
  // With no key the SDK still finds `ant auth login` profiles and other configured credentials.
  const client = apiKey ? new Anthropic({ apiKey }) : new Anthropic();
  return {
    stream(request, signal) {
      const stream = client.beta.messages.stream(
        {
          model: MODEL,
          max_tokens: 16000,
          thinking: { type: "adaptive" },
          output_config: { effort: "low" },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: request.system,
          tools: request.tools,
          messages: request.messages,
        },
        { signal },
      );
      return {
        onText: (listener) => void stream.on("text", listener),
        finalMessage: () => stream.finalMessage(),
      };
    },
  };
}

type Scripted = { text?: string; toolUse?: { name: string; input: Record<string, unknown> } };

/** Test double. `script` sees the conversation and returns the next assistant turn. */
export function scriptedLlm(script: (messages: Anthropic.Beta.BetaMessageParam[]) => Scripted): Llm {
  let counter = 0;
  return {
    stream(request) {
      const step = script(request.messages);
      const listeners: Array<(d: string) => void> = [];
      const content: Anthropic.Beta.BetaContentBlock[] = [];
      if (step.text) content.push({ type: "text", text: step.text, citations: null } as Anthropic.Beta.BetaTextBlock);
      if (step.toolUse) {
        content.push({ type: "tool_use", id: `toolu_mock_${++counter}`, name: step.toolUse.name, input: step.toolUse.input, caller: { type: "direct" } } as unknown as Anthropic.Beta.BetaToolUseBlock);
      }
      return {
        onText: (listener) => void listeners.push(listener),
        async finalMessage() {
          for (const word of (step.text ?? "").split(/(?<= )/)) for (const l of listeners) l(word);
          return {
            id: `msg_mock_${counter}`,
            type: "message",
            role: "assistant",
            model: MODEL,
            content,
            stop_reason: step.toolUse ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          } as unknown as Anthropic.Beta.BetaMessage;
        },
      };
    },
  };
}

/** Keyword-driven stand-in for MOCK_LLM=1, so the voice loop runs end to end without API calls. */
export function keywordLlm(): Llm {
  return scriptedLlm((messages) => {
    const last = messages.at(-1);
    if (last?.role === "user" && Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result")) {
      const result = last.content.find((b) => b.type === "tool_result") as Anthropic.Beta.BetaToolResultBlockParam;
      const text = typeof result.content === "string" ? result.content : "";
      return { text: text.includes("Awaiting confirmation") ? "Should I go ahead?" : `Done. ${text.slice(0, 120)}` };
    }
    const said = typeof last?.content === "string" ? last.content.toLowerCase() : "";
    const target = /thread id: ([\w-]+)/.exec(said)?.[1];
    if (said.includes("list") || said.includes("threads")) return { toolUse: { name: "listThreads", input: {} } };
    if (said.includes("status") || said.includes("what's happening")) return { toolUse: { name: "getActiveThreadState", input: {} } };
    if (target && said.includes("diff")) return { toolUse: { name: "getLatestDiffSummary", input: { threadId: target } } };
    if (target && (said.includes("stop") || said.includes("abort"))) return { toolUse: { name: "abortTurn", input: { threadId: target } } };
    if (target && said.includes("tell it")) return { toolUse: { name: "sendPrompt", input: { threadId: target, prompt: said.split("tell it")[1]!.trim() } } };
    return { text: "Mock model here. Try: list my threads." };
  });
}
