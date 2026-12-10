import { useEffect, useRef } from "react";
import { FACE_SIZE, createFacePainter, createFaceState, createWarp, drawFace, loadFaceCells } from "./lib/face.ts";
import { createMotion } from "./lib/faceMotion.ts";
import type { Variant } from "./lib/faceVariants.ts";
import type { AvatarId } from "./lib/avatarPrefs.ts";

const OPEN_FLOOR = 0.012;
const OPEN_RANGE = 0.1;
const RELEASE_PER_FRAME = 0.8;

type DrawFrame = (now: number, open: number, pixels: Uint8ClampedArray) => void;

/** The green pixel-grid portrait: dust loop, plus whatever `animation` asks of hair, brows and head. */
async function createPortrait(chosen: { current: Variant }): Promise<DrawFrame> {
  const cells = await loadFaceCells();
  const state = createFaceState(cells.count);
  const motion = createMotion();
  const warp = createWarp();
  let playing = chosen.current;
  let perform = playing.createPerformer();
  return (now, open, pixels) => {
    if (chosen.current !== playing) {
      playing = chosen.current;
      perform = playing.createPerformer();
    }
    const pose = perform(now, open);
    if (pose.drive) motion(pose.drive, now, warp);
    drawFace(cells, pixels, now, pose.mouth, pose.gaze, state, pose.drive ? warp : undefined);
  };
}

/** The assistant's face: a pixel portrait whose mouth follows `voiceLevel()` (RMS, 0..1) and whose eyes blink. `avatar` picks the portrait. `animation` decides how much else moves in the green one. */
export function Face({ voiceLevel, avatar, animation, animated }: { voiceLevel: () => number; avatar: AvatarId; animation: Variant; animated: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const level = useRef(voiceLevel);
  level.current = voiceLevel;
  const chosen = useRef(animation);
  chosen.current = animation;
  const isAnimated = useRef(animated);
  isAnimated.current = animated;

  useEffect(() => {
    let frame = 0;
    let stopped = false;
    const painter = createFacePainter(canvas.current!.getContext("2d")!);
    let envelope = 0;

    void createPortrait(chosen)
      .then((draw) => {
        const tick = (now: number) => {
          if (stopped) return;
          envelope = Math.max(level.current(), envelope * RELEASE_PER_FRAME);
          draw(now, Math.min(1, Math.max(0, (envelope - OPEN_FLOOR) / OPEN_RANGE)), painter.pixels);
          painter.paint();
          frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      })
      .catch((error: Error) => console.error(error.message));

    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
    };
  }, [avatar]);

  return (
    <div data-tauri-drag-region className="relative shrink-0" style={{ width: FACE_SIZE, height: FACE_SIZE }}>
      <canvas ref={canvas} width={FACE_SIZE} height={FACE_SIZE} className="face-canvas pointer-events-none block" />
      <div data-tauri-drag-region className="face-vignette absolute inset-0" />
    </div>
  );
}
