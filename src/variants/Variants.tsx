import { useEffect, useRef, useState } from "react";
import { FACE_SIZE, createFacePainter, createFaceState, createWarp, drawFace, loadFaceCells, type FaceCells } from "../lib/face.ts";
import { createMotion } from "../lib/faceMotion.ts";
import { ACTIVE, STATIONARY, type Performer, type Variant } from "../lib/faceVariants.ts";
import { fakeSpeech, type SpeechMode } from "./speech.ts";

type Controls = { mode: SpeechMode; paused: boolean };

function Tile({ variant, cells, controls }: { variant: Variant; cells: FaceCells; controls: React.RefObject<Controls> }) {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const painter = createFacePainter(canvas.current!.getContext("2d")!);
    const state = createFaceState(cells.count);
    const performer: Performer = variant.createPerformer();
    const motion = createMotion();
    const warp = createWarp();
    let frame = 0;
    const tick = (now: number) => {
      if (!controls.current.paused) {
        const pose = performer(now, fakeSpeech(now, controls.current.mode));
        if (pose.drive) motion(pose.drive, now, warp);
        drawFace(cells, painter.pixels, now, pose.mouth, pose.gaze, state, pose.drive ? warp : undefined);
        painter.paint();
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [variant, cells, controls]);

  return (
    <figure style={{ margin: 0, width: FACE_SIZE }}>
      <canvas ref={canvas} width={FACE_SIZE} height={FACE_SIZE} style={{ display: "block", imageRendering: "pixelated", background: "#010602" }} />
      <figcaption style={{ padding: "8px 2px", color: "#b6f58a", fontSize: 14 }}>
        <strong style={{ fontSize: 16 }}>{variant.name}</strong>
        <div style={{ opacity: 0.75, margin: "2px 0" }}>
          {variant.intensity > 0 ? `${"●".repeat(variant.intensity)}${"○".repeat(5 - variant.intensity)} · ` : ""}
          {variant.style}
        </div>
        <div style={{ opacity: 0.6, fontSize: 13, lineHeight: 1.35 }}>{variant.blurb}</div>
      </figcaption>
    </figure>
  );
}

const MODES: readonly SpeechMode[] = ["auto", "talking", "idle"];

export function Variants() {
  const [cells, setCells] = useState<FaceCells | null>(null);
  const [mode, setMode] = useState<SpeechMode>("auto");
  const [paused, setPaused] = useState(false);
  const controls = useRef<Controls>({ mode, paused });
  controls.current = { mode, paused };

  useEffect(() => {
    void loadFaceCells().then(setCells).catch((error: Error) => console.error(error.message));
  }, []);

  const button = (active: boolean): React.CSSProperties => ({
    padding: "6px 14px",
    border: "1px solid #3a6b22",
    background: active ? "#2f6b1a" : "transparent",
    color: "#d8ffb8",
    cursor: "pointer",
    font: "inherit",
  });

  return (
    <div style={{ minHeight: "100vh", background: "#050a05", color: "#d8ffb8", fontFamily: "'Segoe UI', system-ui, sans-serif", padding: 24, boxSizing: "border-box" }}>
      <div style={{ display: "flex", gap: 24, alignItems: "center", flexWrap: "wrap", marginBottom: 20 }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>Sidecar face · animation variants</h1>
        <span>
          Voice:{" "}
          {MODES.map((m) => (
            <button key={m} style={button(mode === m)} onClick={() => setMode(m)}>
              {m}
            </button>
          ))}
        </span>
        <button style={button(paused)} onClick={() => setPaused(!paused)}>
          {paused ? "Resume" : "Pause"}
        </button>
      </div>
      {cells ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}>
          {[STATIONARY, ACTIVE].map((v) => (
            <Tile key={v.id} variant={v} cells={cells} controls={controls} />
          ))}
        </div>
      ) : (
        <p>Loading face…</p>
      )}
    </div>
  );
}
