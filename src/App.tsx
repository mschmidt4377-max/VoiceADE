import { isTauri } from "@tauri-apps/api/core";
import { LogicalSize, PhysicalPosition, getCurrentWindow } from "@tauri-apps/api/window";
import { register, unregisterAll } from "@tauri-apps/plugin-global-shortcut";
import { Check, MessageSquareText, Mic, MicOff, Radio, Settings, Square, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { VoiceState } from "../src-orchestrator/protocol.ts";
import { AvatarSettings } from "./AvatarSettings.tsx";
import { Face } from "./Face.tsx";
import { Modal, ModalHeader } from "./Modal.tsx";
import { ReplyPeek, Transcript } from "./Transcript.tsx";
import type { DeviceOption } from "./lib/audioRouter.ts";
import { animationFor, avatarLabel, useAvatarPrefs } from "./lib/avatarPrefs.ts";
import { FACE_SIZE } from "./lib/face.ts";
import { useOrchestrator } from "./lib/useOrchestrator.ts";

const WIDTH = FACE_SIZE;
const COLLAPSED = FACE_SIZE + 88;
const CONFIRM_HEIGHT = FACE_SIZE + 190;
const TAP_MS = 220;
const PEEK_CLOSE_MS = 150;

const DOT: Record<VoiceState, string> = {
  starting: "bg-idle",
  idle: "bg-idle",
  listening: "bg-listening",
  thinking: "bg-thinking",
  speaking: "bg-speaking",
  error: "bg-error",
};

let animation = 0;

/** Grows or shrinks the window height over ~160 ms, keeping its bottom edge where it is.
 *  Starts from the window's real size, and a newer call cancels an older one. */
async function animateHeight(to: number): Promise<void> {
  if (!isTauri()) return;
  const id = ++animation;
  const win = getCurrentWindow();
  const [scale, position, size] = await Promise.all([win.scaleFactor(), win.outerPosition(), win.outerSize()]);
  const bottom = position.y + size.height;
  const from = size.height / scale;
  if (Math.abs(from - to) < 1) return;
  const t0 = performance.now();
  for (;;) {
    if (id !== animation) return;
    const t = Math.min(1, (performance.now() - t0) / 160);
    const h = Math.round(from + (to - from) * (1 - (1 - t) ** 3));
    await win.setSize(new LogicalSize(WIDTH, h));
    await win.setPosition(new PhysicalPosition(position.x, Math.round(bottom - h * scale)));
    if (t === 1) return;
    await new Promise(requestAnimationFrame);
  }
}

function IconButton(props: { label: string; active?: boolean; danger?: boolean; children: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { label, active, danger, children, ...rest } = props;
  return (
    <button
      {...rest}
      title={label}
      aria-label={label}
      className={`grid size-8 place-items-center rounded-full transition-colors ${
        danger ? "text-red-300 hover:bg-red-500/20" : active ? "bg-white/90 text-zinc-900" : "text-zinc-300 hover:bg-white/10"
      }`}
    >
      {children}
    </button>
  );
}

function DevicePicker({ label, value, devices, onChange }: { label: string; value: string; devices: DeviceOption[]; onChange: (deviceId: string) => void }) {
  const known = value === "" || devices.some((d) => d.deviceId === value);
  return (
    <label className="flex items-center justify-between gap-2">
      {label}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 max-w-[190px] truncate rounded-md border border-white/10 bg-zinc-800 px-2 py-1 text-zinc-100"
      >
        <option value="">Windows default</option>
        {!known && <option value={value}>Unplugged device</option>}
        {devices.map((d, i) => (
          <option key={d.deviceId} value={d.deviceId}>
            {d.label || `${label} ${i + 1}`}
          </option>
        ))}
      </select>
    </label>
  );
}

export function App() {
  const { state, send, voiceLevel, audio, setRoute } = useOrchestrator();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [avatarPrefs, setAvatarPrefs] = useAvatarPrefs();
  const [pttHeld, setPttHeld] = useState(false);
  const [peekOpen, setPeekOpen] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pressedAt = useRef(0);
  const settings = state.settings;
  const height = state.confirmation ? CONFIRM_HEIGHT : COLLAPSED;
  const closeSettings = () => {
    setSettingsOpen(false);
    setAvatarOpen(false);
  };

  useEffect(() => {
    void animateHeight(height);
  }, [height]);

  useEffect(() => () => clearTimeout(peekTimer.current), []);

  const peekEnter = () => {
    clearTimeout(peekTimer.current);
    setPeekOpen(true);
  };
  // A short delay lets the pointer cross from the ticker onto the card without the card closing.
  const peekLeave = () => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeekOpen(false), PEEK_CLOSE_MS);
  };

  useEffect(() => {
    if (!isTauri() || !settings?.hotkey) return;
    void register(settings.hotkey, (event) => {
      const down = event.state === "Pressed";
      setPttHeld(down);
      send({ type: "ptt", state: down ? "down" : "up" });
    }).catch((error: Error) => console.error(`hotkey ${settings.hotkey}: ${error.message}`));
    return () => void unregisterAll();
  }, [settings?.hotkey, send]);

  const micDown = () => {
    pressedAt.current = performance.now();
    if (settings?.mode !== "ptt") return;
    setPttHeld(true);
    send({ type: "ptt", state: "down" });
  };
  const micUp = () => {
    const tap = performance.now() - pressedAt.current < TAP_MS;
    if (settings?.mode === "ptt") {
      setPttHeld(false);
      send({ type: "ptt", state: "up" });
    }
    if (tap) send({ type: "set_mode", mode: settings?.mode === "vad" ? "ptt" : "vad" });
  };

  // A mic problem shows only while nothing newer is happening, so it never hides a question or an error.
  const ticker = !state.connected ? "Connecting to the orchestrator…" : audio?.micError && state.state === "idle" ? audio.micError : state.ticker;
  const pulsing = state.state === "listening" || state.state === "thinking" || state.state === "speaking";

  return (
    <div className="relative flex h-full flex-col overflow-hidden rounded-[26px] border border-white/10 bg-zinc-900/90 text-zinc-100 shadow-2xl backdrop-blur-xl">
      <Face voiceLevel={voiceLevel} avatar={avatarPrefs.avatar} animation={animationFor(avatarPrefs)} animated={avatarPrefs.animated} />
      <div data-tauri-drag-region className="flex h-[88px] shrink-0 flex-col justify-center gap-1.5 px-4">
        <div data-tauri-drag-region className="flex items-center gap-2.5">
          <span className="relative flex size-2.5 shrink-0" title={state.detail ?? state.state}>
            {pulsing && <span className={`pulse-ring absolute inset-0 rounded-full ${DOT[state.state]}`} />}
            <span className={`relative size-2.5 rounded-full ${DOT[state.state]}`} />
          </span>
          <p
            data-tauri-drag-region
            onPointerEnter={peekEnter}
            onPointerLeave={peekLeave}
            className="min-w-0 flex-1 truncate text-[13px] leading-5 text-zinc-200"
          >
            {ticker}
          </p>
          {isTauri() && (
            <button
              title="Quit"
              aria-label="Quit"
              onClick={() => void getCurrentWindow().close()}
              className="grid size-5 shrink-0 place-items-center rounded-full text-zinc-500 hover:bg-white/10 hover:text-zinc-200"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-1">
          <IconButton
            label={settings?.mode === "vad" ? "Listening hands-free. Tap for push-to-talk." : "Hold to talk. Tap for hands-free."}
            active={pttHeld || settings?.mode === "vad"}
            onPointerDown={micDown}
            onPointerUp={micUp}
            onPointerLeave={() => pttHeld && micUp()}
          >
            {settings?.mode === "vad" ? <Radio size={16} /> : <Mic size={16} />}
          </IconButton>
          <IconButton label="Stop speaking" onClick={() => send({ type: "stop" })}>
            <Square size={14} />
          </IconButton>
          <IconButton label={settings?.muted ? "Unmute mic" : "Mute mic"} active={settings?.muted} onClick={() => send({ type: "mute", muted: !settings?.muted })}>
            <MicOff size={16} />
          </IconButton>
          <IconButton label="Conversation" active={transcriptOpen} onClick={() => {
              closeSettings();
              setTranscriptOpen((open) => !open);
            }}>
            <MessageSquareText size={16} />
          </IconButton>
          <IconButton label="Settings" active={settingsOpen} onClick={() => {
              setTranscriptOpen(false);
              if (settingsOpen) closeSettings();
              else setSettingsOpen(true);
            }}>
            <Settings size={16} />
          </IconButton>
          <span
            data-tauri-drag-region
            title={state.target?.title ?? "No target thread"}
            className="ml-auto max-w-[150px] truncate rounded-full bg-white/8 px-2.5 py-1 text-[11px] text-zinc-300"
          >
            {state.target?.title ?? "no thread"}
          </span>
        </div>
      </div>

      {state.confirmation ? (
        <div className="flex flex-1 flex-col justify-between border-t border-amber-400/25 bg-amber-400/8 px-4 py-3">
          <div className="min-h-0 overflow-y-auto">
            <p className="text-[11px] font-medium tracking-wide text-amber-300 uppercase">Needs your OK</p>
            <p className="mt-1 text-[13px] leading-snug text-zinc-100">{state.confirmation.summary}</p>
          </div>
          <div className="flex justify-end gap-2">
            <button
              onClick={() => send({ type: "confirm", id: state.confirmation!.id, approved: false })}
              className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] text-zinc-300 hover:bg-white/10"
            >
              <X size={13} /> Cancel
            </button>
            <button
              onClick={() => send({ type: "confirm", id: state.confirmation!.id, approved: true })}
              className="flex items-center gap-1 rounded-full bg-amber-400 px-3 py-1.5 text-[12px] font-medium text-zinc-900 hover:bg-amber-300"
            >
              <Check size={13} /> Approve
            </button>
          </div>
        </div>
      ) : null}
      {peekOpen && !transcriptOpen && !settingsOpen && !state.confirmation && (
        <ReplyPeek entries={state.transcript} onPointerEnter={peekEnter} onPointerLeave={peekLeave} />
      )}
      {transcriptOpen && !state.confirmation && (
        <Modal label="Conversation" onClose={() => setTranscriptOpen(false)}>
          <Transcript entries={state.transcript} onClose={() => setTranscriptOpen(false)} />
        </Modal>
      )}
      {settingsOpen && settings && !state.confirmation && (
        <Modal label={avatarOpen ? "Avatar settings" : "Settings"} onClose={closeSettings}>
          {avatarOpen ? (
            <AvatarSettings prefs={avatarPrefs} onChange={setAvatarPrefs} onBack={() => setAvatarOpen(false)} onClose={closeSettings} />
          ) : (
            <div className="flex flex-col gap-2 px-4 py-3">
              <ModalHeader title="Settings" onClose={closeSettings} />
              <label className="flex items-center justify-between">
                Voice
                <select
                  value={settings.voice}
                  onChange={(e) => send({ type: "set_voice", voice: e.target.value })}
                  className="rounded-md border border-white/10 bg-zinc-800 px-2 py-1 text-zinc-100"
                >
                  {settings.voices.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
              {audio && (
                <>
                  <DevicePicker label="Mic" value={audio.route.input} devices={audio.inputs} onChange={(input) => setRoute({ input })} />
                  <DevicePicker label="Speaker" value={audio.route.output} devices={audio.outputs} onChange={(output) => setRoute({ output })} />
                </>
              )}
              <div className="flex items-center justify-between">
                Avatar
                <button onClick={() => setAvatarOpen(true)} className="rounded-md border border-white/10 bg-zinc-800 px-2 py-1 text-zinc-100 hover:bg-zinc-700">
                  {avatarLabel(avatarPrefs)} ›
                </button>
              </div>
              <div className="flex items-center justify-between">
                Claude
                <div className="flex rounded-full bg-zinc-800 p-0.5">
                  {(["subscription", "api"] as const).map((via) => (
                    <button
                      key={via}
                      onClick={() => send({ type: "set_claude_via", via })}
                      className={`rounded-full px-2.5 py-0.5 ${settings.claudeVia === via ? "bg-white/90 text-zinc-900" : ""}`}
                    >
                      {via === "subscription" ? "Subscription" : "API key"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between">
                Mode
                <div className="flex rounded-full bg-zinc-800 p-0.5">
                  {(["ptt", "vad"] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => send({ type: "set_mode", mode: m })}
                      className={`rounded-full px-2.5 py-0.5 ${settings.mode === m ? "bg-white/90 text-zinc-900" : ""}`}
                    >
                      {m === "ptt" ? "Push to talk" : "Hands-free"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 truncate text-zinc-500" title="Change it in ~/.t3-voice-sidecar/config.json">
                  Hotkey <span className="text-zinc-300">{settings.hotkey}</span> · set in config.json
                </p>
                {isTauri() && (
                  <button
                    onClick={() => void getCurrentWindow().close()}
                    className="shrink-0 rounded-full bg-red-500/20 px-3 py-0.5 text-red-200 hover:bg-red-500/30"
                  >
                    Quit app
                  </button>
                )}
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
