// Messages between the overlay (src/) and the orchestrator over one local WebSocket.
// Binary frames: overlay -> orchestrator is mic PCM (int16, 16 kHz, mono);
// orchestrator -> overlay is TTS PCM (int16, 24 kHz, mono).
import { z } from "zod";

export const MIC_SAMPLE_RATE = 16_000;
export const TTS_SAMPLE_RATE = 24_000;

export type VoiceState = "starting" | "idle" | "listening" | "thinking" | "speaking" | "error";
export type ListenMode = "ptt" | "vad";
export type ClaudeVia = "subscription" | "api";

export type StartupStep = {
  name: "speech-worker" | "t3-code" | "claude";
  status: "pending" | "running" | "ok" | "error";
  detail: string;
};

export type Confirmation = {
  id: string;
  tool: string;
  summary: string;
};

export type OverlaySettings = {
  mode: ListenMode;
  claudeVia: ClaudeVia;
  muted: boolean;
  voice: string;
  hotkey: string;
  voices: string[];
};

/** One line of the conversation. `text` of an assistant entry grows while the reply streams; the id stays the same. */
export type TranscriptEntry = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type ServerMessage =
  | { type: "transcript"; entry: TranscriptEntry }
  | { type: "state"; state: VoiceState; detail?: string }
  | { type: "ticker"; text: string }
  | { type: "target"; thread: { id: string; title: string } | null }
  | { type: "startup"; steps: StartupStep[] }
  | { type: "confirm_required"; confirmation: Confirmation }
  | { type: "confirm_cleared"; id: string }
  | { type: "audio_flush" }
  | { type: "settings"; settings: OverlaySettings };

export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ptt"), state: z.enum(["down", "up"]) }),
  z.object({ type: z.literal("set_mode"), mode: z.enum(["ptt", "vad"]) }),
  z.object({ type: z.literal("stop") }),
  z.object({ type: z.literal("mute"), muted: z.boolean() }),
  z.object({ type: z.literal("set_voice"), voice: z.string().min(1) }),
  z.object({ type: z.literal("set_claude_via"), via: z.enum(["subscription", "api"]) }),
  z.object({ type: z.literal("confirm"), id: z.string(), approved: z.boolean() }),
  z.object({ type: z.literal("client_log"), text: z.string().max(4000) }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;
