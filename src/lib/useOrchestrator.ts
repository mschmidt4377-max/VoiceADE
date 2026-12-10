import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ClientMessage, Confirmation, OverlaySettings, ServerMessage, StartupStep, TranscriptEntry, VoiceState } from "../../src-orchestrator/protocol.ts";
import { PcmPlayer, startMic } from "./audio.ts";
import { AudioRouter, type AudioRoute, type AudioRouterSnapshot } from "./audioRouter.ts";
import { clientLog, setClientLogSender } from "./clientLog.ts";

export type OverlayState = {
  connected: boolean;
  state: VoiceState;
  detail: string | null;
  ticker: string;
  target: { id: string; title: string } | null;
  startup: StartupStep[];
  confirmation: Confirmation | null;
  settings: OverlaySettings | null;
  transcript: TranscriptEntry[];
};

const MAX_TRANSCRIPT = 200;

const initial: OverlayState = {
  connected: false,
  state: "starting",
  detail: null,
  ticker: "Starting…",
  target: null,
  startup: [],
  confirmation: null,
  settings: null,
  transcript: [],
};

type Action = ServerMessage | { type: "connected"; connected: boolean };

function reduce(s: OverlayState, a: Action): OverlayState {
  switch (a.type) {
    case "connected":
      return { ...s, connected: a.connected, ...(a.connected ? {} : { state: "starting" as const, confirmation: null, ticker: "Connecting to the orchestrator…" }) };
    case "state":
      return { ...s, state: a.state, detail: a.detail ?? null };
    case "ticker":
      return { ...s, ticker: a.text };
    case "target":
      return { ...s, target: a.thread };
    case "startup": {
      const running = a.steps.find((st) => st.status === "running") ?? a.steps.find((st) => st.status === "error");
      return { ...s, startup: a.steps, ticker: running && s.state === "starting" ? `${running.name}: ${running.detail}` : s.ticker };
    }
    case "confirm_required":
      return { ...s, confirmation: a.confirmation };
    case "confirm_cleared":
      return s.confirmation?.id === a.id ? { ...s, confirmation: null } : s;
    case "settings":
      return { ...s, settings: a.settings };
    case "transcript": {
      const at = s.transcript.findIndex((e) => e.id === a.entry.id);
      const transcript = at < 0 ? [...s.transcript, a.entry].slice(-MAX_TRANSCRIPT) : s.transcript.with(at, a.entry);
      return { ...s, transcript };
    }
    case "audio_flush":
      return s;
  }
}

const ROUTE_KEY = "t3-voice-sidecar.audio-route";

function loadRoute(): AudioRoute {
  try {
    const saved = JSON.parse(localStorage.getItem(ROUTE_KEY) ?? "null") as Partial<AudioRoute> | null;
    return { input: typeof saved?.input === "string" ? saved.input : "", output: typeof saved?.output === "string" ? saved.output : "" };
  } catch {
    return { input: "", output: "" };
  }
}

function saveRoute(route: AudioRoute): void {
  try {
    localStorage.setItem(ROUTE_KEY, JSON.stringify(route));
  } catch {
    // Storage can be blocked. The route is then not remembered.
  }
}

async function orchestratorUrl(): Promise<string> {
  if (isTauri()) return invoke<string>("orchestrator_url");
  return `ws://127.0.0.1:${import.meta.env.VITE_ORCH_PORT ?? 47821}`;
}

export function useOrchestrator() {
  const [state, dispatch] = useReducer(reduce, initial);
  const socket = useRef<WebSocket | null>(null);
  const player = useRef<PcmPlayer | null>(null);
  const live = useRef({ mode: "ptt" as OverlaySettings["mode"], muted: false, pttDown: false });

  useEffect(() => {
    live.current.mode = state.settings?.mode ?? "ptt";
    live.current.muted = state.settings?.muted ?? false;
  }, [state.settings]);

  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout>;
    player.current ??= new PcmPlayer();
    const open = async () => {
      const ws = new WebSocket(await orchestratorUrl());
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        setClientLogSender((text) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "client_log", text })));
        clientLog(`overlay connected; audio ${player.current?.state ?? "n/a"}`);
        dispatch({ type: "connected", connected: true });
      };
      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) return player.current!.play(event.data);
        const message = JSON.parse(event.data as string) as ServerMessage;
        if (message.type === "audio_flush") player.current!.flush();
        dispatch(message);
      };
      ws.onclose = () => {
        dispatch({ type: "connected", connected: false });
        if (!stopped) retry = setTimeout(open, 800);
      };
      socket.current = ws;
    };
    void open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.current?.close();
    };
  }, []);

  const [audio, setAudio] = useState<AudioRouterSnapshot | null>(null);
  const router = useRef<AudioRouter | null>(null);

  useEffect(() => {
    const onFrame = (frame: ArrayBuffer) => {
      const { mode, muted, pttDown } = live.current;
      if (!muted && (mode === "vad" || pttDown) && socket.current?.readyState === WebSocket.OPEN) socket.current.send(frame);
    };
    const r = new AudioRouter(
      {
        devices: navigator.mediaDevices,
        openMic: (deviceId, onEnded) => startMic(deviceId, onFrame, onEnded),
        setSpeaker: (deviceId) => player.current!.setSink(deviceId),
        log: clientLog,
      },
      loadRoute(),
    );
    router.current = r;
    const unsubscribe = r.subscribe(setAudio);
    void r.start();
    return () => {
      unsubscribe();
      r.dispose();
    };
  }, []);

  const setRoute = useCallback((patch: Partial<AudioRoute>) => {
    const r = router.current;
    if (!r) return;
    void r.setRoute(patch);
    saveRoute(r.snapshot.route);
  }, []);

  const send = useCallback((message: ClientMessage) => {
    if (message.type === "ptt") live.current.pttDown = message.state === "down";
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }, []);

  const voiceLevel = useCallback(() => player.current?.level() ?? 0, []);

  return { state, send, voiceLevel, audio, setRoute };
}
