import { GRID, PITCH, type Warp } from "./face.ts";

/**
 * One frame of body language. Distances are in pixels of the 400x400 face.
 * Positive: bobX moves right, bobY and breath move up, tilt turns clockwise, brows/cheek/corners move up, cornerWiden moves the corners apart.
 */
export type Drive = {
  /** Head turn about the neck, in radians. */
  tilt: number;
  bobX: number;
  bobY: number;
  /** Rise of the shoulders and collar. */
  breath: number;
  /** Sideways and up-down reach of the loose hair. */
  hairSway: number;
  hairLift: number;
  /** Extra push on the hair, for follow-through after the head moves. */
  hairKickX: number;
  hairKickY: number;
  /** How fast the hair ripples (waves per second), and how big the gusts are (0..1). */
  hairSpeed: number;
  hairGust: number;
  browL: number;
  browR: number;
  cheek: number;
  cornerL: number;
  cornerR: number;
  /** Mouth corners moving apart. */
  cornerWiden: number;
};

export const REST: Readonly<Drive> = {
  tilt: 0,
  bobX: 0,
  bobY: 0,
  breath: 0,
  hairSway: 0,
  hairLift: 0,
  hairKickX: 0,
  hairKickY: 0,
  hairSpeed: 0.2,
  hairGust: 0,
  browL: 0,
  browR: 0,
  cheek: 0,
  cornerL: 0,
  cornerR: 0,
  cornerWiden: 0,
};

const NECK = { x: 200, y: 330 };
const FACE_OVAL = { x: 200, y: 195, rx: 108, ry: 102 };
const BROW_L = { x: 145, y: 106, rx: 34, ry: 9 };
const BROW_R = { x: 243, y: 97, rx: 36, ry: 9 };
const CHEEK_L = { x: 130, y: 172, rx: 28, ry: 24 };
const CHEEK_R = { x: 258, y: 168, rx: 28, ry: 24 };
const CORNER_L = { x: 176, y: 233, rx: 16, ry: 10 };
const CORNER_R = { x: 240, y: 229, rx: 16, ry: 10 };
const HAIR_WAVELENGTH = 150;

type Blob = { x: number; y: number; rx: number; ry: number };

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const blob = (b: Blob, x: number, y: number) => Math.exp(-(((x - b.x) / b.rx) ** 2 + ((y - b.y) / b.ry) ** 2));

/** Where on the face each kind of motion applies (0..1 at every grid position). */
type Regions = {
  head: Float32Array;
  body: Float32Array;
  hair: Float32Array;
  browL: Float32Array;
  browR: Float32Array;
  cheek: Float32Array;
  cornerL: Float32Array;
  cornerR: Float32Array;
};

function mapRegions(): Regions {
  const make = () => new Float32Array(GRID * GRID);
  const r: Regions = { head: make(), body: make(), hair: make(), browL: make(), browR: make(), cheek: make(), cornerL: make(), cornerR: make() };
  for (let g = 0; g < GRID * GRID; g++) {
    const x = (g % GRID) * PITCH;
    const y = Math.floor(g / GRID) * PITCH;
    const oval = Math.hypot((x - FACE_OVAL.x) / FACE_OVAL.rx, (y - FACE_OVAL.y) / FACE_OVAL.ry);
    const looseHair = smoothstep(0.95, 1.3, oval) * smoothstep(330, 260, y);
    r.head[g] = smoothstep(350, 290, y);
    r.body[g] = smoothstep(280, 320, y);
    r.hair[g] = looseHair * (0.35 + 0.65 * smoothstep(20, 280, y));
    r.browL[g] = blob(BROW_L, x, y);
    r.browR[g] = blob(BROW_R, x, y);
    r.cheek[g] = Math.max(blob(CHEEK_L, x, y), blob(CHEEK_R, x, y));
    r.cornerL[g] = blob(CORNER_L, x, y);
    r.cornerR[g] = blob(CORNER_R, x, y);
  }
  return r;
}

/** Turns a `Drive` into a pixel warp. Build once, then call the returned function every frame. */
export function createMotion(): (drive: Drive, timeMs: number, warp: Warp) => void {
  const region = mapRegions();
  return (drive, timeMs, warp) => {
    const t = timeMs / 1000;
    const gust = 1 + drive.hairGust * (0.6 * Math.sin(2 * Math.PI * t * 0.13) + 0.4 * Math.sin(2 * Math.PI * t * 0.31 + 1));
    for (let g = 0; g < GRID * GRID; g++) {
      const x = (g % GRID) * PITCH;
      const y = Math.floor(g / GRID) * PITCH;
      const head = region.head[g]!;
      let dx = (drive.bobX - drive.tilt * (y - NECK.y)) * head;
      let dy = (drive.tilt * (x - NECK.x) - drive.bobY) * head - drive.breath * region.body[g]!;

      const hair = region.hair[g]!;
      if (hair > 0.001) {
        const along = y / HAIR_WAVELENGTH + x / (HAIR_WAVELENGTH * 2.3);
        dx += hair * (drive.hairSway * gust * Math.sin(2 * Math.PI * (drive.hairSpeed * t - along)) + drive.hairKickX);
        dy += hair * (drive.hairLift * gust * Math.sin(2 * Math.PI * (drive.hairSpeed * 1.3 * t + x / (HAIR_WAVELENGTH * 1.4))) + drive.hairKickY);
      }

      dy -= drive.browL * region.browL[g]! + drive.browR * region.browR[g]! + drive.cheek * region.cheek[g]!;
      dy -= drive.cornerL * region.cornerL[g]! + drive.cornerR * region.cornerR[g]!;
      dx += drive.cornerWiden * (region.cornerR[g]! - region.cornerL[g]!);
      warp.dx[g] = dx;
      warp.dy[g] = dy;
    }
  };
}
