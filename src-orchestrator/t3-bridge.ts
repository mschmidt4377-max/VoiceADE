// Typed adapter over a running T3 Code server. Protocol facts (verified against T3 Code 0.1.11-nightly):
// - Discovery: <T3CODE_HOME>/userdata/server-runtime.json -> { origin: "http://127.0.0.1:3773", pid, ... }.
// - Auth: `t3 auth session issue --json` mints a bearer token (see t3-process.ts). /mcp rejects it; the
//   HTTP API and /ws accept it.
// - Reads: GET /api/orchestration/shell and /api/orchestration/threads/:id with
//   `authorization: Bearer` and `x-t3-orchestration-protocol: 2`.
// - Writes and live events: POST /api/auth/websocket-ticket -> { ticket }, then
//   the /ws path of the same host (wsTicket=<ticket>&orchestrationProtocol=2) speaking Effect RPC (effect-rpc.ts).
//   orchestration.dispatchCommand takes message.dispatch / runtime-request.respond / run.interrupt.
//   orchestration.subscribeShell streams thread.updated items carrying status and pendingRuntimeRequest.
import { randomUUID } from "node:crypto";
import { EffectRpcSocket } from "./effect-rpc.ts";
import { catalogFromConfig, effortOf, resolveModelSelection, type ModelRequest, type ModelSelection } from "./model-catalog.ts";

export type PendingAction = {
  id: string;
  kind: string;
  createdAt: string;
  blocking: boolean;
};

export type ThreadSummary = {
  id: string;
  title: string;
  projectTitle: string;
  status: string;
  isWorking: boolean;
  pendingAction: PendingAction | null;
  latestMessage: string | null;
  updatedAt: string;
  /** The model id the thread runs on, for example "claude-sonnet-5-5". */
  model: string;
  /** The effort setting, for example "high". Null when the thread has none. */
  effort: string | null;
};

export type ProjectSummary = { id: string; title: string };

/** With no model named, a new thread copies the model the project already uses. */
export type NewThreadInput = ModelRequest & {
  /** Project id or title. A title matches case-insensitively, then as a unique partial match. */
  project: string;
  title?: string;
  /** The first message. Starts the agent right away. Omit it to open an empty thread. */
  prompt?: string;
};

export type DiffSummary = {
  threadId: string;
  available: boolean;
  reason?: string;
  files: Array<{ path: string; added: number; removed: number }>;
  totalAdded: number;
  totalRemoved: number;
  excerpt: string;
};

export type ApprovalDecision = "accept" | "decline";

export type BridgeEvent =
  | { type: "turn-finished"; thread: ThreadSummary }
  | { type: "approval-needed"; thread: ThreadSummary; action: PendingAction };

export interface T3Bridge {
  /** Newest first. Only the first `limit` threads carry latestMessage text; the rest have null. */
  listThreads(limit?: number): Promise<ThreadSummary[]>;
  /** The given thread, or else the thread that most needs attention: pending approval, then working, then most recent. */
  getActiveThreadState(threadId?: string): Promise<ThreadSummary | null>;
  sendPrompt(threadId: string, prompt: string): Promise<void>;
  listProjects(): Promise<ProjectSummary[]>;
  createThread(input: NewThreadInput): Promise<ThreadSummary>;
  /** Changes the model and/or effort of an existing thread. Throws a message the model can act on when T3 has no such model or effort. */
  setThreadModel(threadId: string, request: ModelRequest): Promise<ThreadSummary>;
  getLatestDiffSummary(threadId: string): Promise<DiffSummary>;
  approvePendingAction(threadId: string, actionId: string, decision?: ApprovalDecision): Promise<void>;
  abortTurn(threadId: string): Promise<void>;
  onEvent(callback: (event: BridgeEvent) => void): () => void;
  close(): Promise<void>;
}

const WORKING_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const EXCERPT_LIMIT = 4000;
const MESSAGE_LIMIT = 10_000;
/** Each thread's text costs one HTTP call, so a listing fills in only this many of the newest threads. */
const LIST_LIMIT = 25;

export function pickActiveThread(threads: ThreadSummary[]): ThreadSummary | null {
  const byRecent = [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return byRecent.find((t) => t.pendingAction) ?? byRecent.find((t) => t.isWorking) ?? byRecent[0] ?? null;
}

/** Finds one project by id, exact title, or unique partial title. Throws a message the model can act on. */
export function resolveProject(projects: ProjectSummary[], wanted: string): ProjectSummary {
  const key = wanted.trim().toLowerCase();
  const names = projects.map((p) => `"${p.title}"`).join(", ");
  const exact = projects.filter((p) => p.id === wanted || p.title.toLowerCase() === key);
  const matches = exact.length > 0 ? exact : projects.filter((p) => key && p.title.toLowerCase().includes(key));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new Error(`No project matches "${wanted}". Projects: ${names}.`);
  throw new Error(`"${wanted}" matches more than one project. Projects: ${names}.`);
}

export function titleFromPrompt(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length <= 60 ? oneLine : `${oneLine.slice(0, 57).trimEnd()}...`;
}

export function summarizeUnifiedDiff(threadId: string, diff: string): DiffSummary {
  const files: DiffSummary["files"] = [];
  let current: DiffSummary["files"][number] | undefined;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      current = { path: header[2]!, added: 0, removed: 0 };
      files.push(current);
    } else if (current && line.startsWith("+") && !line.startsWith("+++")) current.added++;
    else if (current && line.startsWith("-") && !line.startsWith("---")) current.removed++;
  }
  return {
    threadId,
    available: true,
    files,
    totalAdded: files.reduce((n, f) => n + f.added, 0),
    totalRemoved: files.reduce((n, f) => n + f.removed, 0),
    excerpt: diff.slice(0, EXCERPT_LIMIT),
  };
}

// Wire shapes, trimmed to the fields this adapter reads.
type WireThread = {
  id: string;
  projectId: string;
  title: string;
  status: string;
  archivedAt: string | null;
  deletedAt?: string | null;
  activeRunId: string | null;
  latestRunId: string | null;
  updatedAt: string;
  pendingRuntimeRequest: { id: string; kind: string; createdAt: string; blocking?: boolean } | null;
  modelSelection: WireModelSelection;
  runtimeMode: string;
};
type WireModelSelection = ModelSelection;
type WireProject = { id: string; title: string; defaultModelSelection?: WireModelSelection | null; archivedAt?: string | null };
type WireShellSnapshot = { snapshotSequence: number; threads: WireThread[]; projects: WireProject[] };
type ShellItem =
  | { kind: "synchronized" }
  | { kind: "snapshot-required" }
  | { kind: "snapshot"; snapshot: WireShellSnapshot }
  | { kind: "project.updated"; sequence: number; project: WireProject }
  | { kind: "project.removed"; sequence: number; projectId: string }
  | { kind: "thread.updated"; sequence: number; location: "active" | "archive"; thread: WireThread }
  | { kind: "thread.removed"; sequence: number; threadId: string };
type WireCheckpoint = { ordinalWithinScope: number; status: string; scopeId: string };
type WireMessage = { role: string; text: string; createdAt: string };
type WireThreadDetail = { projection: { checkpoints: WireCheckpoint[]; messages: WireMessage[] } };

/**
 * The newest non-empty assistant message, shortened for speech. The shell snapshot's
 * `latestVisibleMessage` is always null on T3 0.1.11-nightly, so the text comes from the thread detail.
 */
export function latestAssistantText(messages: WireMessage[], limit = MESSAGE_LIMIT): string | null {
  const latest = messages
    .filter((m) => m.role === "assistant" && m.text.trim())
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1);
  if (!latest) return null;
  const text = latest.text.trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const boundary = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "), cut.lastIndexOf(" "));
  return `${cut.slice(0, boundary > limit / 2 ? boundary : limit).trimEnd()}... (shortened, ${text.length} characters in all)`;
}

export type LiveBridgeOptions = {
  origin: string;
  getToken: () => Promise<string>;
  log?: (message: string) => void;
};

export class LiveT3Bridge implements T3Bridge {
  #options: LiveBridgeOptions;
  #rpc: EffectRpcSocket | null = null;
  #threads = new Map<string, WireThread>();
  #messageCache = new Map<string, { updatedAt: string; text: string | null }>();
  #projects = new Map<string, WireProject>();
  #sequence = 0;
  #listeners = new Set<(event: BridgeEvent) => void>();
  #closed = false;
  #reconnectDelay = 1000;

  constructor(options: LiveBridgeOptions) {
    this.#options = options;
  }

  async start(): Promise<void> {
    await this.#loadSnapshot();
    await this.#connect();
  }

  async listThreads(limit = LIST_LIMIT): Promise<ThreadSummary[]> {
    const sorted = [...this.#threads.values()].map((t) => this.#summary(t)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const head = await Promise.all(sorted.slice(0, limit).map((s) => this.#withLatestMessage(s)));
    return [...head, ...sorted.slice(limit)];
  }

  async getActiveThreadState(threadId?: string): Promise<ThreadSummary | null> {
    const summary = threadId
      ? this.#threads.has(threadId) ? this.#summary(this.#threads.get(threadId)!) : null
      : pickActiveThread(await this.listThreads(0));
    return summary && this.#withLatestMessage(summary);
  }

  async sendPrompt(threadId: string, prompt: string): Promise<void> {
    this.#requireThread(threadId);
    await this.#dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: randomUUID(),
      threadId,
      messageId: randomUUID(),
      text: prompt,
      attachments: [],
      // Required since 0.1.11-nightly.20261117. Same as T3's own composer default send ("auto"):
      // start now, and let the server decide what to do if a run is already active.
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "auto",
    });
  }

  async listProjects(): Promise<ProjectSummary[]> {
    return [...this.#projects.values()].filter((p) => !p.archivedAt).map(({ id, title }) => ({ id, title }));
  }

  async createThread(input: NewThreadInput): Promise<ThreadSummary> {
    const project = resolveProject(await this.listProjects(), input.project);
    // Copy the model and access mode the user already uses in this project, so a voice thread
    // behaves like one made in the T3 window. Fall back to any recent thread.
    const recent = [...this.#threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const model = this.#projects.get(project.id)?.defaultModelSelection ?? null;
    const source = recent.find((t) => t.projectId === project.id) ?? recent[0];
    const copied = model ?? source?.modelSelection;
    if (!copied || !source) throw new Error("T3 Code has no thread to copy a model from. Open one thread in the T3 window first.");
    // A named model or effort replaces the copied one. Naming neither keeps the copy.
    const modelSelection = await this.#selectionFor(input, copied);
    const prompt = input.prompt?.trim();
    const threadId = randomUUID();
    // No initialMessage here: T3 strips it from a client thread.create ("only the server sets this"),
    // so the thread opened and sat idle. The prompt goes out as a normal message below.
    await this.#dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: randomUUID(),
      threadId,
      projectId: project.id,
      title: input.title?.trim() || (prompt ? titleFromPrompt(prompt) : "New thread"),
      modelSelection,
      runtimeMode: source.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    // The new thread arrives on the shell stream a moment after the command is accepted.
    for (let i = 0; i < 30 && !this.#threads.has(threadId); i++) await new Promise((r) => setTimeout(r, 100));
    if (!this.#threads.has(threadId)) throw new Error("T3 Code accepted the new thread but it has not appeared yet. Call listThreads in a moment.");
    if (prompt) await this.sendPrompt(threadId, prompt);
    return this.#summary(this.#threads.get(threadId)!);
  }

  async setThreadModel(threadId: string, request: ModelRequest): Promise<ThreadSummary> {
    const thread = this.#requireThread(threadId);
    if (!request.model?.trim() && !request.effort?.trim()) throw new Error("Name a model, an effort, or both.");
    const modelSelection = await this.#selectionFor(request, thread.modelSelection);
    await this.#dispatch({ type: "thread.model-selection.set", commandId: randomUUID(), threadId, modelSelection });
    // The change arrives on the shell stream a moment after the command is accepted.
    const applied = () => {
      const now = this.#threads.get(threadId)?.modelSelection;
      return now?.instanceId === modelSelection.instanceId && now.model === modelSelection.model && effortOf(now) === effortOf(modelSelection);
    };
    for (let i = 0; i < 30 && !applied(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!applied()) throw new Error("T3 Code accepted the change but the thread still shows the old model. Call getActiveThreadState in a moment.");
    return this.#summary(this.#threads.get(threadId)!);
  }

  /** The selection for a request, matched against T3's own model list. Asks T3 only when the request names something. */
  async #selectionFor(request: ModelRequest, base: ModelSelection): Promise<ModelSelection> {
    if (!request.model?.trim() && !request.effort?.trim()) return base;
    const catalog = catalogFromConfig(await this.#rpcCall("server.getConfig", {}));
    return resolveModelSelection(catalog, request, base);
  }

  async getLatestDiffSummary(threadId: string): Promise<DiffSummary> {
    this.#requireThread(threadId);
    const detail = await this.#get<WireThreadDetail>(`/api/orchestration/threads/${encodeURIComponent(threadId)}`);
    const ordinals = detail.projection.checkpoints
      .filter((c) => c.status !== "missing" && c.status !== "failed")
      .map((c) => c.ordinalWithinScope)
      .sort((a, b) => a - b);
    const to = ordinals.at(-1);
    if (to === undefined || to === 0) return emptyDiff(threadId, "This thread has no file checkpoints yet.");
    try {
      const result = await this.#rpcCall<{ diff: string }>("orchestration.getTurnDiff", {
        threadId,
        fromTurnCount: to - 1,
        toTurnCount: to,
      });
      return result.diff.trim() ? summarizeUnifiedDiff(threadId, result.diff) : emptyDiff(threadId, "The latest turn changed no files.");
    } catch (error) {
      return emptyDiff(threadId, `Diff unavailable: ${(error as Error).message}`);
    }
  }

  async approvePendingAction(threadId: string, actionId: string, decision: ApprovalDecision = "accept"): Promise<void> {
    const thread = this.#requireThread(threadId);
    if (thread.pendingRuntimeRequest?.id !== actionId) throw new Error(`Thread "${thread.title}" has no pending action ${actionId}.`);
    await this.#dispatch({ type: "runtime-request.respond", commandId: randomUUID(), threadId, requestId: actionId, decision });
  }

  async abortTurn(threadId: string): Promise<void> {
    const thread = this.#requireThread(threadId);
    const runId = thread.activeRunId;
    if (!runId) throw new Error(`Thread "${thread.title}" has no running turn.`);
    await this.#dispatch({ type: "run.interrupt", commandId: randomUUID(), threadId, runId, reason: "Stopped by voice sidecar" });
  }

  onEvent(callback: (event: BridgeEvent) => void): () => void {
    this.#listeners.add(callback);
    return () => this.#listeners.delete(callback);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#rpc?.close();
  }

  #requireThread(threadId: string): WireThread {
    const thread = this.#threads.get(threadId);
    if (!thread) throw new Error(`Unknown thread id ${threadId}. Call listThreads first.`);
    return thread;
  }

  #summary(t: WireThread): ThreadSummary {
    const pending = t.pendingRuntimeRequest;
    return {
      id: t.id,
      title: t.title,
      projectTitle: this.#projects.get(t.projectId)?.title ?? "",
      status: t.status,
      isWorking: WORKING_STATUSES.has(t.status),
      pendingAction: pending ? { id: pending.id, kind: pending.kind, createdAt: pending.createdAt, blocking: pending.blocking ?? true } : null,
      latestMessage: null,
      updatedAt: t.updatedAt,
      model: t.modelSelection.model,
      effort: effortOf(t.modelSelection),
    };
  }

  /** Fills in latestMessage from the thread detail. A failed lookup leaves it null and never fails the caller. */
  async #withLatestMessage(summary: ThreadSummary): Promise<ThreadSummary> {
    const cached = this.#messageCache.get(summary.id);
    if (cached?.updatedAt === summary.updatedAt) return { ...summary, latestMessage: cached.text };
    try {
      const detail = await this.#get<WireThreadDetail>(`/api/orchestration/threads/${encodeURIComponent(summary.id)}`);
      const text = latestAssistantText(detail.projection.messages ?? []);
      this.#messageCache.set(summary.id, { updatedAt: summary.updatedAt, text });
      return { ...summary, latestMessage: text };
    } catch (error) {
      this.#options.log?.(`latest message lookup failed for ${summary.id}: ${(error as Error).message}`);
      return summary;
    }
  }

  async #get<T>(path: string): Promise<T> {
    const response = await fetch(new URL(path, this.#options.origin), {
      headers: { authorization: `Bearer ${await this.#options.getToken()}`, "x-t3-orchestration-protocol": "2" },
    });
    if (!response.ok) throw new Error(`T3 GET ${path} failed: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async #loadSnapshot(): Promise<void> {
    const snapshot = await this.#get<WireShellSnapshot>("/api/orchestration/shell");
    this.#threads.clear();
    this.#projects.clear();
    for (const project of snapshot.projects) this.#projects.set(project.id, project);
    for (const thread of snapshot.threads) this.#threads.set(thread.id, thread);
    this.#sequence = snapshot.snapshotSequence;
  }

  async #connect(): Promise<void> {
    const ticketResponse = await fetch(new URL("/api/auth/websocket-ticket", this.#options.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${await this.#options.getToken()}`, "content-type": "application/json" },
      body: "{}",
    });
    if (!ticketResponse.ok) throw new Error(`T3 websocket ticket failed: ${ticketResponse.status}`);
    const { ticket } = (await ticketResponse.json()) as { ticket: string };
    const wsUrl = new URL("/ws", this.#options.origin);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    wsUrl.searchParams.set("wsTicket", ticket);
    wsUrl.searchParams.set("orchestrationProtocol", "2");

    const rpc = new EffectRpcSocket();
    await rpc.connect(wsUrl.href);
    this.#rpc = rpc;
    this.#reconnectDelay = 1000;
    rpc.onClose((reason) => this.#scheduleReconnect(reason));
    rpc
      .stream("orchestration.subscribeShell", { afterSequence: this.#sequence, httpSnapshotFallback: true }, (values) => {
        for (const item of values as ShellItem[]) void this.#applyShellItem(item);
      })
      .done.catch((error: Error) => {
        if (!this.#closed) this.#options.log?.(`shell subscription ended: ${error.message}`);
      });
  }

  #scheduleReconnect(reason: string): void {
    if (this.#closed) return;
    this.#options.log?.(`T3 socket closed (${reason}); reconnecting in ${this.#reconnectDelay} ms`);
    setTimeout(async () => {
      try {
        await this.#loadSnapshot();
        await this.#connect();
      } catch (error) {
        this.#reconnectDelay = Math.min(this.#reconnectDelay * 2, 30_000);
        this.#scheduleReconnect((error as Error).message);
      }
    }, this.#reconnectDelay);
  }

  async #applyShellItem(item: ShellItem): Promise<void> {
    switch (item.kind) {
      case "synchronized":
        return;
      case "snapshot-required":
        this.#rpc?.close();
        return;
      case "snapshot":
        for (const project of item.snapshot.projects) this.#projects.set(project.id, project);
        for (const thread of item.snapshot.threads) this.#upsertThread(thread);
        this.#sequence = Math.max(this.#sequence, item.snapshot.snapshotSequence);
        return;
      case "project.updated":
        this.#projects.set(item.project.id, item.project);
        break;
      case "project.removed":
        this.#projects.delete(item.projectId);
        break;
      case "thread.updated":
        if (item.location === "archive" || item.thread.archivedAt || item.thread.deletedAt) this.#threads.delete(item.thread.id);
        else this.#upsertThread(item.thread);
        break;
      case "thread.removed":
        this.#threads.delete(item.threadId);
        break;
    }
    this.#sequence = Math.max(this.#sequence, item.sequence);
  }

  #upsertThread(next: WireThread): void {
    const previous = this.#threads.get(next.id);
    this.#threads.set(next.id, next);
    if (!previous) return;
    const summary = this.#summary(next);
    const finished = WORKING_STATUSES.has(previous.status) && !WORKING_STATUSES.has(next.status);
    const approval = summary.pendingAction && summary.pendingAction.id !== previous.pendingRuntimeRequest?.id ? summary.pendingAction : null;
    if (!finished && !approval) return;
    void this.#withLatestMessage(summary).then((thread) => {
      if (finished) this.#emit({ type: "turn-finished", thread });
      if (approval) this.#emit({ type: "approval-needed", thread, action: approval });
    });
  }

  #emit(event: BridgeEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #rpcCall<T>(tag: string, payload: unknown): Promise<T> {
    if (!this.#rpc?.isOpen) return Promise.reject(new Error("Not connected to T3 Code."));
    return this.#rpc.call<T>(tag, payload);
  }

  async #dispatch(command: Record<string, unknown>): Promise<void> {
    await this.#rpcCall("orchestration.dispatchCommand", command);
  }
}

function emptyDiff(threadId: string, reason: string): DiffSummary {
  return { threadId, available: false, reason, files: [], totalAdded: 0, totalRemoved: 0, excerpt: "" };
}
