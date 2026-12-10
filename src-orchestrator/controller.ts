import { randomUUID } from "node:crypto";
import type { Brain, ToolOutcome } from "./brain.ts";
import type { Confirmation, ListenMode, OverlaySettings, ServerMessage, TranscriptEntry, VoiceState } from "./protocol.ts";
import type { Tts } from "./speech.ts";
import type { BridgeEvent, T3Bridge } from "./t3-bridge.ts";
import { classify, isToolName, TOOLS, type ToolName } from "./tools.ts";

export const SYSTEM_PROMPT = `You are the voice controller for T3 Code, a desktop app where coding agents work in threads. The user talks to you while they work; your replies are spoken aloud by a text-to-speech voice.

How to answer:
- Speak in plain conversational sentences. Keep each reply to two or three short sentences unless the user asks for detail.
- Never read code blocks, diffs, file paths, ids, or URLs aloud verbatim unless the user asks. Summarize them: "it changed the login handler and added a rate-limit helper".
- No markdown, lists, or symbols. Write numbers the way you would say them.

How to act:
- Translate what the user wants into the T3 tools. Use listThreads or getActiveThreadState to find thread ids; never invent an id.
- When the user says "it", "the agent", or "that thread", they mean the target thread named in the context line.
- newThread opens a new thread in a project. If the user does not name a project, call listProjects and ask which one. After it, "it" means the new thread.
- newThread copies the project's usual model. Only pass model or effort when the user names one, for example "on Sonnet 5.5, high effort". Pass the name as the user said it. To change the model or effort of a thread that already exists, use setThreadModel. If a tool says no model or effort matches, tell the user the choices it listed.
- approvePendingAction and abortTurn, and prompts that ask an agent to commit, push, deploy, delete, or run shell commands, need the user's confirmation. When a tool result says it is awaiting confirmation, ask the user one short yes-or-no question about exactly that action, then stop. Do not call the tool again.
- If a tool fails, say what went wrong in one sentence.`;

export const VOICES = ["af_heart", "af_bella", "af_nicole", "af_sarah", "am_michael", "am_adam", "bf_emma", "bm_george"];

const MAX_TRANSCRIPT = 200;

// The WHOLE utterance must be a yes or a no. "Yes, but don't push" or "Okay, wait" is neither, so it goes to the model.
// A yes word may be followed only by filler such as "please" or "do it". Any other word ("but", "wait", "later") makes it a new request.
const YES_WORD = new Set(["yes", "yeah", "yep", "sure", "ok", "okay", "confirm", "confirmed", "approve", "approved", "do", "go"]);
const YES_FILLER = new Set(["yes", "yeah", "yep", "sure", "ok", "okay", "please", "do", "it", "go", "ahead", "for", "that", "now", "thanks", "thank", "you", "approve", "confirm"]);
const NO_WORD = new Set(["no", "nope", "cancel", "never", "nevermind", "don't", "do"]);
const NO_FILLER = new Set(["no", "nope", "please", "thanks", "thank", "you", "it", "that", "mind", "not", "don't"]);
const SPOKEN_FILLER = new Set(["uh", "um", "er", "erm", "well"]);
const CONFIRM_TTL_MS = 60_000;
const TURN_TIMEOUT_MS = 60_000;
/** In hands-free mode, speech that starts while we talk, or this soon after, may be our own voice. */
const ECHO_GRACE_MS = 1000;

/** "yes" or "no" when the whole utterance is one, else null. Case and punctuation do not matter. */
export function confirmAnswer(text: string): boolean | null {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").trim().split(/\s+/).filter((w) => w && !SPOKEN_FILLER.has(w));
  if (words.length === 0 || words.length > 4) return null;
  const [first, ...rest] = words;
  if (first === undefined) return null;
  if (first === "do" || first === "go") {
    // "do it", "go ahead" are yes. "do not", "don't" are no.
    const joined = words.join(" ");
    if (/^(do it|go ahead|go for it)( please| now)?$/.test(joined)) return true;
    if (/^(do not|don't)( do it| please)?$/.test(joined)) return false;
    return null;
  }
  if (YES_WORD.has(first) && rest.every((w) => YES_FILLER.has(w))) return true;
  if (NO_WORD.has(first) && rest.every((w) => NO_FILLER.has(w))) return false;
  return null;
}

/** True only when the whole utterance is the word "stop". Case and punctuation do not matter. "stop the server" and "don't stop" are not hard stops. */
export function isHardStop(text: string): boolean {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").trim().split(/\s+/).join(" ") === "stop";
}

/** Ticker text for an utterance that produced no words, so a dead mic is visible. */
function heardNothing({ seconds, peak }: { seconds: number; peak: number }): string {
  if (seconds < 0.3) return "No audio came in. Hold the key while you talk.";
  if (peak < 0.01) return `Silence from the mic (${seconds}s). Check the Windows input device.`;
  return `Heard sound but no words (${seconds}s, level ${peak}). Try again, closer to the mic.`;
}

export type OverlaySink = {
  send(message: ServerMessage): void;
  audio(pcm: Uint8Array): void;
};

type PendingConfirmation = Confirmation & { name: ToolName; input: Record<string, unknown> };

/** The one question the user hears for a waiting action. It comes from the action itself, never from the model. */
function spokenQuestion(summary: string): string {
  return summary.replace(/\s+/g, " ").replace(/[?.!]+$/, "") + "?";
}

/** Text that should not be spoken: markdown markers and code fences. */
function speakable(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
}

/** Accumulates streamed text and yields each finished sentence. */
export class SentenceBuffer {
  #buffer = "";

  push(delta: string): string[] {
    this.#buffer += delta;
    const out: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = /[.!?…]["')\]]*\s/.exec(this.#buffer))) {
      const end = match.index + match[0].length;
      const sentence = speakable(this.#buffer.slice(0, end));
      if (sentence) out.push(sentence);
      this.#buffer = this.#buffer.slice(end);
    }
    return out;
  }

  flush(): string[] {
    const rest = speakable(this.#buffer);
    this.#buffer = "";
    return rest ? [rest] : [];
  }
}

/** Plays sentences through TTS in order. stop() cancels synthesis and playback at once. */
class Speaker {
  #tts: Tts;
  #sink: OverlaySink;
  #queue: string[] = [];
  #abort = new AbortController();
  #running = false;
  #onChange: () => void;
  voice: string;
  /** When the speaker last went quiet. Used to tell the user's voice from our own echo. */
  endedAt = 0;

  constructor(tts: Tts, sink: OverlaySink, voice: string, onChange: () => void) {
    this.#tts = tts;
    this.#sink = sink;
    this.voice = voice;
    this.#onChange = onChange;
  }

  get active(): boolean {
    return this.#running || this.#queue.length > 0;
  }

  say(sentence: string): void {
    this.#queue.push(sentence);
    if (!this.#running) void this.#drain();
  }

  async stop(): Promise<void> {
    this.#queue = [];
    this.#abort.abort();
    this.#abort = new AbortController();
    this.#sink.send({ type: "audio_flush" });
    await this.#tts.stop();
  }

  async #drain(): Promise<void> {
    this.#running = true;
    this.#onChange();
    while (this.#queue.length > 0) {
      const sentence = this.#queue.shift()!;
      const signal = this.#abort.signal;
      try {
        for await (const pcm of this.#tts.stream(sentence, this.voice, signal)) {
          if (signal.aborted) break;
          this.#sink.audio(pcm);
        }
      } catch (error) {
        if (!signal.aborted) this.#sink.send({ type: "ticker", text: `Speech error: ${(error as Error).message}` });
      }
    }
    this.#running = false;
    this.endedAt = Date.now();
    this.#onChange();
  }
}

export type ControllerOptions = {
  brain: Brain | null;
  bridge: T3Bridge | null;
  tts: Tts;
  sink: OverlaySink;
  settings: Omit<OverlaySettings, "voices">;
  onListenModeChange?: (mode: ListenMode) => void;
  onClaudeViaChange?: (via: OverlaySettings["claudeVia"]) => void;
};

export class VoiceController {
  #brain: Brain | null;
  #bridge: T3Bridge | null;
  #sink: OverlaySink;
  #speaker: Speaker;
  #settings: Omit<OverlaySettings, "voices">;
  #onListenModeChange?: (mode: ListenMode) => void;
  #onClaudeViaChange?: (via: OverlaySettings["claudeVia"]) => void;
  #transcript: TranscriptEntry[] = [];
  #notes: string[] = [];
  #alerts: string[] = [];
  #pending: PendingConfirmation | null = null;
  #pendingTimer: ReturnType<typeof setTimeout> | null = null;
  #target: { id: string; title: string } | null = null;
  #turn: AbortController | null = null;
  #stopEpoch = 0;
  #listening = false;
  #echoSuspect = false;
  #transcribing = false;
  #transcribingTimer: ReturnType<typeof setTimeout> | null = null;
  #state: VoiceState = "starting";
  #error: string | null = null;

  constructor(options: ControllerOptions) {
    this.#brain = options.brain;
    this.#bridge = options.bridge;
    this.#sink = options.sink;
    this.#settings = options.settings;
    this.#onListenModeChange = options.onListenModeChange;
    this.#onClaudeViaChange = options.onClaudeViaChange;
    this.#speaker = new Speaker(options.tts, options.sink, options.settings.voice, () => this.#publishState());
    options.bridge?.onEvent((event) => this.#onBridgeEvent(event));
  }

  get settings(): OverlaySettings {
    return { ...this.#settings, voices: VOICES };
  }

  get pending(): Confirmation | null {
    return this.#pending && { id: this.#pending.id, tool: this.#pending.tool, summary: this.#pending.summary };
  }

  /** Called once startup finishes. Picks an initial target thread and leaves the starting state. */
  async ready(error: string | null): Promise<void> {
    this.#error = error;
    const active = await this.#bridge?.getActiveThreadState().catch(() => null);
    if (active) this.#setTarget(active.id, active.title);
    this.#publishState();
  }

  /** Show a failure that happens after startup (for example the speech worker dying). Null clears it. */
  setError(error: string | null): void {
    this.#error = error;
    if (error) this.#sink.send({ type: "ticker", text: error });
    this.#publishState();
  }

  replay(): void {
    this.#sink.send({ type: "settings", settings: this.settings });
    this.#sink.send({ type: "target", thread: this.#target });
    for (const entry of this.#transcript) this.#sink.send({ type: "transcript", entry });
    if (this.#pending) this.#sink.send({ type: "confirm_required", confirmation: this.pending! });
    this.#publishState();
  }

  // ---- overlay controls

  /** Swaps how Claude is reached. The old brain is closed; the conversation starts fresh. */
  async setBrain(via: OverlaySettings["claudeVia"], brain: Brain | null): Promise<void> {
    await this.interrupt();
    this.#brain?.close();
    this.#brain = brain;
    this.#settings.claudeVia = via;
    this.#sink.send({ type: "settings", settings: this.settings });
  }

  requestClaudeVia(via: OverlaySettings["claudeVia"]): void {
    if (via !== this.#settings.claudeVia) this.#onClaudeViaChange?.(via);
  }

  setMode(mode: ListenMode): void {
    this.#settings.mode = mode;
    this.#onListenModeChange?.(mode);
    this.#sink.send({ type: "settings", settings: this.settings });
  }

  setMuted(muted: boolean): void {
    this.#settings.muted = muted;
    this.#sink.send({ type: "settings", settings: this.settings });
  }

  setVoice(voice: string): void {
    this.#settings.voice = voice;
    this.#speaker.voice = voice;
    this.#sink.send({ type: "settings", settings: this.settings });
  }

  /** Stop button and barge-in: silence speech and cancel the model turn. */
  async interrupt(): Promise<void> {
    this.#turn?.abort();
    this.#turn = null;
    await this.#speaker.stop();
    this.#publishState();
  }

  /**
   * Spoken "stop". Runs as a script, never through the model: cut TTS, cancel the reply,
   * drop queued alerts and any open confirmation, and say nothing.
   */
  async hardStop(): Promise<void> {
    this.#stopEpoch++;
    this.#alerts = [];
    this.#dropPending("The user said stop, so this was cancelled");
    await this.interrupt();
  }

  // ---- speech worker events

  onSpeechStart(): void {
    this.#listening = true;
    if (this.#speaker.active || Date.now() - this.#speaker.endedAt < ECHO_GRACE_MS) this.#echoSuspect = true;
    if (this.#speaker.active || this.#turn) void this.interrupt();
    this.#publishState();
  }

  onSpeechEnd(): void {
    this.#listening = false;
    // Until the words arrive the app is still working on it, so the dot must not say "idle".
    this.#transcribing = true;
    if (this.#transcribingTimer) clearTimeout(this.#transcribingTimer);
    this.#transcribingTimer = setTimeout(() => {
      this.#transcribing = false;
      this.#publishState();
    }, 20_000);
    this.#publishState();
  }

  async onTranscript(text: string, heard?: { seconds: number; peak: number }): Promise<void> {
    this.#transcribing = false;
    if (this.#transcribingTimer) clearTimeout(this.#transcribingTimer);
    const echoSuspect = this.#echoSuspect;
    this.#echoSuspect = false;
    this.#publishState();
    const said = text.trim();
    if (!said) {
      if (heard) this.#sink.send({ type: "ticker", text: heardNothing(heard) });
      return;
    }
    this.#sink.send({ type: "ticker", text: `“${said}”` });
    this.#record("user", said);
    if (isHardStop(said)) return this.hardStop();
    if (this.#pending) {
      const answer = confirmAnswer(said);
      if (answer !== null && echoSuspect && this.#settings.mode === "vad") {
        // Hands-free: this may be our own voice coming back through the mic. Never let it approve.
        this.#sink.send({ type: "ticker", text: "Heard that while I was talking, so I ignored it. Say it again, or click Approve." });
        return;
      }
      if (answer !== null) return this.resolveConfirmation(this.#pending.id, answer);
      // Anything else is a new request. The old question is dropped, so a later "yes" cannot run it.
      this.#dropPending("The user moved on without answering, so this was cancelled");
      this.#sink.send({ type: "ticker", text: "Cancelled the waiting request. Ask again if you still want it." });
    }
    await this.runTurn(said);
  }

  // ---- confirmations

  /** Clears the open confirmation, tells the overlay and the model, and stops its timer. */
  #dropPending(why: string): void {
    const pending = this.#pending;
    if (this.#pendingTimer) clearTimeout(this.#pendingTimer);
    this.#pendingTimer = null;
    if (!pending) return;
    this.#pending = null;
    this.#notes.push(`${why}: ${pending.summary}.`);
    this.#sink.send({ type: "confirm_cleared", id: pending.id });
  }

  async resolveConfirmation(id: string, approved: boolean): Promise<void> {
    const pending = this.#pending;
    if (!pending || pending.id !== id) {
      this.#sink.send({ type: "ticker", text: "That request is no longer waiting." });
      return;
    }
    if (this.#pendingTimer) clearTimeout(this.#pendingTimer);
    this.#pendingTimer = null;
    this.#pending = null;
    this.#sink.send({ type: "confirm_cleared", id });
    if (!approved) {
      this.#notes.push(`The user declined: ${pending.summary}.`);
      this.#say("Okay, cancelled.");
      return;
    }
    try {
      this.#retarget(await TOOLS[pending.name].run(this.#bridge!, pending.input as never));
      this.#notes.push(`The user approved and it ran: ${pending.summary}.`);
      this.#say("Done.");
    } catch (error) {
      this.#notes.push(`The user approved but it failed: ${pending.summary}: ${(error as Error).message}`);
      this.#say(`That failed. ${(error as Error).message}`);
    }
  }

  // ---- the model turn

  async runTurn(said: string): Promise<void> {
    if (!this.#brain) {
      this.#say(this.#settings.claudeVia === "api" ? "I can't think right now. Add an Anthropic API key in the settings file." : "I can't reach Claude through your subscription. Sign in to Claude Code first.");
      return;
    }
    const epoch = this.#stopEpoch;
    await this.interrupt();
    if (epoch !== this.#stopEpoch) return; // a hard stop landed while this turn was starting
    const turn = new AbortController();
    this.#turn = turn;
    this.#publishState();
    const sentences = new SentenceBuffer();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      turn.abort();
    }, TURN_TIMEOUT_MS);
    try {
      await this.#brain.turn(
        `${this.#contextLine()}

User said: ${said}`,
        {
          onText: (delta) => {
            // Once a question is open, only the app speaks. The model could ask about something else.
            if (!turn.signal.aborted && !this.#pending) for (const s of sentences.push(delta)) this.#say(s);
          },
          runTool: (name, input) => this.#runTool(name, input, turn.signal),
        },
        turn.signal,
      );
      if (!turn.signal.aborted && !this.#pending) for (const s of sentences.flush()) this.#say(s);
      if (!turn.signal.aborted && this.#pending) this.#say(`${spokenQuestion(this.#pending.summary)} Say yes or no.`);
    } catch (error) {
      if (!turn.signal.aborted) {
        this.#say("Sorry, I hit an error talking to Claude.");
        this.#sink.send({ type: "ticker", text: `Claude error: ${(error as Error).message}` });
      }
    } finally {
      clearTimeout(timer);
      if (this.#turn === turn) this.#turn = null;
      if (timedOut) {
        this.#say("Sorry, that took too long.");
        this.#sink.send({ type: "ticker", text: `No answer from Claude in ${TURN_TIMEOUT_MS / 1000} s.` });
      }
      this.#flushAlerts();
      this.#publishState();
    }
  }

  /** Every tool call from either brain lands here, so the safety gate applies to both. */
  async #runTool(name: string, rawInput: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const result = (content: unknown, isError = false): ToolOutcome => ({
      content: typeof content === "string" ? content : JSON.stringify(content),
      isError,
    });
    if (!isToolName(name)) return result(`Unknown tool ${name}`, true);
    if (!this.#bridge) return result("T3 Code is not connected.", true);
    const spec = TOOLS[name];
    const parsed = spec.input.safeParse(rawInput);
    if (!parsed.success) return result({ INVALID_INPUT: JSON.stringify(rawInput) }, true);
    const input = parsed.data as Record<string, unknown>;
    const threadId = typeof input.threadId === "string" ? input.threadId : undefined;
    const thread = threadId ? await this.#bridge.getActiveThreadState(threadId).catch(() => null) : null;
    // The user may have said stop, or spoken again, while the lookup ran. Then nothing below may run or ask.
    if (signal.aborted) return result("Cancelled: the user interrupted.", true);
    if (thread) this.#setTarget(thread.id, thread.title);

    if (name === "abortTurn" && thread && !thread.isWorking) return result(`Nothing is running in "${thread.title}", so there is nothing to stop.`);
    if (classify(name, input) === "gated") {
      if (this.#pending) return result("Another action is already waiting for the user's answer. Do not request a second one.", true);
      const summary = (spec.confirmText as (i: unknown, t: typeof thread) => string)(input, thread);
      this.#pending = { id: randomUUID(), tool: name, summary, name, input };
      this.#pendingTimer = setTimeout(() => this.#dropPending("The question timed out, so this was cancelled"), CONFIRM_TTL_MS);
      this.#sink.send({ type: "confirm_required", confirmation: this.pending! });
      return result(`Awaiting confirmation: ${summary}. The user will answer by voice or with the Approve button. Ask them one short yes-or-no question and do not call this tool again.`);
    }
    try {
      const output = await (spec.run as (b: T3Bridge, i: unknown) => Promise<unknown>)(this.#bridge, input);
      this.#retarget(output);
      return result(output);
    } catch (error) {
      return result((error as Error).message, true);
    }
  }

  /** A tool that makes a thread returns its id and title. "It" then means that thread. */
  #retarget(output: unknown): void {
    const made = output as { created?: boolean; threadId?: unknown; title?: unknown } | null;
    if (made?.created && typeof made.threadId === "string" && typeof made.title === "string") this.#setTarget(made.threadId, made.title);
  }

  #contextLine(): string {
    const parts = [this.#target ? `Target thread: "${this.#target.title}" (thread id: ${this.#target.id}).` : "No target thread yet."];
    if (this.#pending) parts.push(`Awaiting the user's confirmation for: ${this.#pending.summary}.`);
    if (this.#notes.length) parts.push(`Since last turn: ${this.#notes.splice(0).join(" ")}`);
    return `[Context] ${parts.join(" ")}`;
  }

  // ---- proactive alerts

  #onBridgeEvent(event: BridgeEvent): void {
    const title = event.thread.title || "A thread";
    let line: string;
    if (event.type === "approval-needed") {
      this.#setTarget(event.thread.id, event.thread.title);
      line = `${title} needs your approval for a ${event.action.kind} request.`;
    } else {
      const outcome = event.thread.status === "interrupted" ? "was stopped" : "finished its turn";
      line = `${title} ${outcome}.`;
    }
    this.#notes.push(line);
    this.#alerts.push(line);
    this.#sink.send({ type: "ticker", text: line });
    if (!this.#turn && !this.#listening) this.#flushAlerts();
  }

  #flushAlerts(): void {
    for (const line of this.#alerts.splice(0)) this.#say(line);
  }

  // ---- plumbing

  /** Adds a line to the transcript. Back-to-back assistant sentences join into one entry. */
  #record(role: TranscriptEntry["role"], text: string): void {
    const last = this.#transcript.at(-1);
    const entry: TranscriptEntry =
      role === "assistant" && last?.role === "assistant"
        ? Object.assign(last, { text: `${last.text} ${text}` })
        : { id: randomUUID(), role, text, at: Date.now() };
    if (entry !== last) {
      this.#transcript.push(entry);
      if (this.#transcript.length > MAX_TRANSCRIPT) this.#transcript.shift();
    }
    this.#sink.send({ type: "transcript", entry: { ...entry } });
  }

  #say(sentence: string): void {
    this.#record("assistant", sentence);
    this.#sink.send({ type: "ticker", text: sentence });
    this.#speaker.say(sentence);
  }

  #setTarget(id: string, title: string): void {
    if (this.#target?.id === id && this.#target.title === title) return;
    this.#target = { id, title };
    this.#sink.send({ type: "target", thread: this.#target });
  }

  #publishState(): void {
    const state: VoiceState = this.#error
      ? "error"
      : this.#listening
        ? "listening"
        : this.#speaker.active
          ? "speaking"
          : this.#turn || this.#transcribing
            ? "thinking"
            : "idle";
    if (state === this.#state) return;
    this.#state = state;
    this.#sink.send({ type: "state", state, ...(this.#error ? { detail: this.#error } : {}) });
  }
}
