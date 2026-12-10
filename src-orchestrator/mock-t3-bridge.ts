// In-memory T3 Code stand-in, selected with MOCK_T3=1. A sent prompt runs for `turnMs`, may ask for one
// approval, then finishes, so the whole voice + overlay loop works with no T3 Code running.
import { randomUUID } from "node:crypto";
import { catalogFromConfig, effortOf, resolveModelSelection, type ModelRequest, type ModelSelection } from "./model-catalog.ts";
import {
  pickActiveThread,
  resolveProject,
  summarizeUnifiedDiff,
  titleFromPrompt,
  type ApprovalDecision,
  type BridgeEvent,
  type DiffSummary,
  type NewThreadInput,
  type ProjectSummary,
  type T3Bridge,
  type ThreadSummary,
} from "./t3-bridge.ts";

export type MockCall = { method: string; args: unknown[] };

const SAMPLE_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,3 +1,5 @@
+import { rateLimit } from "./rate-limit";
+
 export function login() {
-  return check();
+  return rateLimit(check);
 }
diff --git a/src/rate-limit.ts b/src/rate-limit.ts
+export const rateLimit = (fn: () => boolean) => fn();
`;

// The shape of T3 Code's server.getConfig reply, trimmed to what the catalog reads.
const effortOption = (defaultId: string) => ({
  id: "effort",
  type: "select",
  options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id === "xhigh" ? "Extra High" : id[0]!.toUpperCase() + id.slice(1), isDefault: id === defaultId })),
});
const MOCK_CATALOG = catalogFromConfig({
  providers: [
    {
      instanceId: "claudeAgent",
      enabled: true,
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus", "opus-5.5"], capabilities: { optionDescriptors: [effortOption("medium")] } },
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet", "sonnet-5.5"], capabilities: { optionDescriptors: [effortOption("high")] } },
        { slug: "claude-sonnet-5", name: "Claude Sonnet 5", aliases: ["sonnet-5"], isLegacy: true, capabilities: { optionDescriptors: [effortOption("high")] } },
        { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5", aliases: ["haiku"], capabilities: { optionDescriptors: [effortOption("medium")] } },
      ],
    },
    { instanceId: "grok", enabled: false, models: [{ slug: "grok-build", name: "Grok Build" }] },
  ],
});
const DEFAULT_SELECTION: ModelSelection = { instanceId: "claudeAgent", model: "claude-opus-5-5" };

const modelFields = (selection: ModelSelection): Pick<ThreadSummary, "model" | "effort"> => ({ model: selection.model, effort: effortOf(selection) });

export class MockT3Bridge implements T3Bridge {
  readonly calls: MockCall[] = [];
  #threads = new Map<string, ThreadSummary>();
  #selections = new Map<string, ModelSelection>();
  #listeners = new Set<(event: BridgeEvent) => void>();
  #timers = new Set<NodeJS.Timeout>();
  #turnMs: number;
  #askApproval: boolean;

  constructor(options: { turnMs?: number; askApproval?: boolean } = {}) {
    this.#turnMs = options.turnMs ?? 4000;
    this.#askApproval = options.askApproval ?? true;
    const now = Date.now();
    const seed: Array<[string, string, string, number]> = [
      ["mock-auth", "Add rate limiting to login", "webapp", 3],
      ["mock-docs", "Write API docs", "webapp", 2],
      ["mock-chess", "Fix chess engine castling bug", "NewChessMaster", 1],
    ];
    for (const [id, title, projectTitle, age] of seed) {
      this.#threads.set(id, {
        id,
        title,
        projectTitle,
        status: "idle",
        isWorking: false,
        pendingAction: null,
        latestMessage: "Ready for the next task.",
        updatedAt: new Date(now - age * 60_000).toISOString(),
        ...modelFields(DEFAULT_SELECTION),
      });
      this.#selections.set(id, DEFAULT_SELECTION);
    }
  }

  async listThreads(): Promise<ThreadSummary[]> {
    this.calls.push({ method: "listThreads", args: [] });
    return [...this.#threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getActiveThreadState(threadId?: string): Promise<ThreadSummary | null> {
    this.calls.push({ method: "getActiveThreadState", args: [threadId] });
    return threadId ? (this.#threads.get(threadId) ?? null) : pickActiveThread([...this.#threads.values()]);
  }

  async sendPrompt(threadId: string, prompt: string): Promise<void> {
    this.calls.push({ method: "sendPrompt", args: [threadId, prompt] });
    this.#update(this.#require(threadId), { status: "running", isWorking: true, latestMessage: `Working on: ${prompt}` });
    this.#later(this.#turnMs / 2, () => {
      const thread = this.#threads.get(threadId);
      if (!thread?.isWorking) return;
      if (this.#askApproval) {
        const action = { id: randomUUID(), kind: "command", createdAt: new Date().toISOString(), blocking: true };
        const next = this.#update(thread, { status: "waiting", pendingAction: action, latestMessage: "Wants to run: npm test" });
        this.#emit({ type: "approval-needed", thread: next, action });
      } else this.#finish(threadId);
    });
  }

  async listProjects(): Promise<ProjectSummary[]> {
    this.calls.push({ method: "listProjects", args: [] });
    return this.#projects();
  }

  async createThread(input: NewThreadInput): Promise<ThreadSummary> {
    this.calls.push({ method: "createThread", args: [input] });
    const project = resolveProject(this.#projects(), input.project);
    const prompt = input.prompt?.trim();
    const id = `mock-new-${randomUUID().slice(0, 8)}`;
    // Like the live bridge: naming no model copies the usual one; a named model or effort is matched against the catalog.
    const selection = resolveModelSelection(MOCK_CATALOG, input, DEFAULT_SELECTION);
    this.#selections.set(id, selection);
    this.#threads.set(id, {
      id,
      title: input.title?.trim() || (prompt ? titleFromPrompt(prompt) : "New thread"),
      projectTitle: project.title,
      status: "idle",
      isWorking: false,
      pendingAction: null,
      latestMessage: null,
      updatedAt: new Date().toISOString(),
      ...modelFields(selection),
    });
    if (prompt) await this.sendPrompt(id, prompt);
    return this.#threads.get(id)!;
  }

  async setThreadModel(threadId: string, request: ModelRequest): Promise<ThreadSummary> {
    this.calls.push({ method: "setThreadModel", args: [threadId, request] });
    const thread = this.#require(threadId);
    if (!request.model?.trim() && !request.effort?.trim()) throw new Error("Name a model, an effort, or both.");
    const selection = resolveModelSelection(MOCK_CATALOG, request, this.#selections.get(threadId));
    this.#selections.set(threadId, selection);
    return this.#update(thread, modelFields(selection));
  }

  #projects(): ProjectSummary[] {
    const titles = [...new Set([...this.#threads.values()].map((t) => t.projectTitle))];
    return titles.map((title) => ({ id: `mock-project-${title}`, title }));
  }

  async getLatestDiffSummary(threadId: string): Promise<DiffSummary> {
    this.calls.push({ method: "getLatestDiffSummary", args: [threadId] });
    this.#require(threadId);
    return summarizeUnifiedDiff(threadId, SAMPLE_DIFF);
  }

  async approvePendingAction(threadId: string, actionId: string, decision: ApprovalDecision = "accept"): Promise<void> {
    this.calls.push({ method: "approvePendingAction", args: [threadId, actionId, decision] });
    const thread = this.#require(threadId);
    if (thread.pendingAction?.id !== actionId) throw new Error(`Thread "${thread.title}" has no pending action ${actionId}.`);
    this.#update(thread, { status: "running", pendingAction: null, latestMessage: decision === "accept" ? "Running npm test." : "Skipped the command." });
    this.#later(this.#turnMs / 2, () => this.#finish(threadId));
  }

  async abortTurn(threadId: string): Promise<void> {
    this.calls.push({ method: "abortTurn", args: [threadId] });
    const thread = this.#require(threadId);
    if (!thread.isWorking) throw new Error(`Thread "${thread.title}" has no running turn.`);
    const next = this.#update(thread, { status: "interrupted", isWorking: false, pendingAction: null, latestMessage: "Stopped." });
    this.#emit({ type: "turn-finished", thread: next });
  }

  onEvent(callback: (event: BridgeEvent) => void): () => void {
    this.#listeners.add(callback);
    return () => this.#listeners.delete(callback);
  }

  async close(): Promise<void> {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  #finish(threadId: string): void {
    const thread = this.#threads.get(threadId);
    if (!thread?.isWorking) return;
    const next = this.#update(thread, { status: "completed", isWorking: false, latestMessage: "Done. Added rate limiting; all 42 tests pass." });
    this.#emit({ type: "turn-finished", thread: next });
  }

  #require(threadId: string): ThreadSummary {
    const thread = this.#threads.get(threadId);
    if (!thread) throw new Error(`Unknown thread id ${threadId}. Call listThreads first.`);
    return thread;
  }

  #update(thread: ThreadSummary, patch: Partial<ThreadSummary>): ThreadSummary {
    const next = { ...thread, ...patch, updatedAt: new Date().toISOString() };
    this.#threads.set(thread.id, next);
    return next;
  }

  #later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      run();
    }, ms);
    this.#timers.add(timer);
  }

  #emit(event: BridgeEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}
