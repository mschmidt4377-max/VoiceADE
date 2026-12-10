import cellsUrl from "../assets/face-cells.bin?url";

export const FACE_SIZE = 400;
export const PITCH = 3;
const DOT = 2;
const CYCLE_MS = 3360;

const DUST = { dirX: 0.8, dirY: -0.6, travel: 220, curl: 3, spread: 0.25, rise: 0.15, minAttached: 0.04, fadeIn: 0.08, slowFactor: 0.3 };
const MOUTH = { x: 208, y: 231, halfWidth: 32, maxOpen: 12 };
const EYES = [
  { x: 139, y: 127, rx: 22, ry: 9 },
  { x: 243, y: 118, rx: 26, ry: 9 },
];
const LASH_DEPTH = 0.22;
export const GRID = Math.ceil(FACE_SIZE / PITCH);
const BG = [1, 6, 2] as const;
const LIME = [150, 255, 70] as const;
const FADE = [20, 120, 40] as const;

/** One record per lit grid cell, stored as parallel typed arrays. */
export type FaceCells = {
  count: number;
  homeX: Float32Array;
  homeY: Float32Array;
  rgb: Uint8Array;
  erosion: Float32Array;
  slow: Uint8Array;
  phase: Float32Array;
  speed: Float32Array;
  angle: Float32Array;
  wobblePhase: Float32Array;
  /** How far each cell follows the jaw when the mouth opens, from -0.25 (upper lip) to 1 (lower lip). */
  jaw: Float32Array;
  /** Cell index at each grid position (row * GRID + col), or -1 where the grid is dark. */
  cellAt: Int32Array;
  inEye: Uint8Array;
  eyeSpots: EyeSpots;
};

/** Grid positions inside the eyes, the skin just below each eye (used as the closed lid), and how deep each sits (0 at the top, 1 at the bottom). */
type EyeSpots = { at: Int32Array; lid: Int32Array; depth: Float32Array };

/** Where she looks, in grid steps (x: -1 left .. 1 right, y: -1 up .. 0), and how shut her eyes are (0..1). */
export type Gaze = { x: number; y: number; blink: number };

/** How far to move the picture at each grid position (row * GRID + col), in pixels. Hair, brows and head motion write here. */
export type Warp = { dx: Float32Array; dy: Float32Array };

export function createWarp(): Warp {
  return { dx: new Float32Array(GRID * GRID), dy: new Float32Array(GRID * GRID) };
}

/** Per-cell results of the last frame: whether the cell is attached, and how bright it is while attached. */
export type FaceState = { attached: Uint8Array; alpha: Float32Array };

export function createFaceState(count: number): FaceState {
  return { attached: new Uint8Array(count), alpha: new Float32Array(count) };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function eyeAt(x: number, y: number): boolean {
  return EYES.some((e) => ((x - e.x) / e.rx) ** 2 + ((y - e.y) / e.ry) ** 2 <= 1);
}

function eyeSpots(): EyeSpots {
  const at: number[] = [];
  const lid: number[] = [];
  const depth: number[] = [];
  for (const e of EYES) {
    for (let col = Math.floor((e.x - e.rx) / PITCH); col <= Math.ceil((e.x + e.rx) / PITCH); col++) {
      const x = col * PITCH;
      const span = 1 - ((x - e.x) / e.rx) ** 2;
      if (span < 0) continue;
      const lidRow = Math.floor((e.y - e.ry * Math.sqrt(span)) / PITCH) - 1;
      const bottomRow = Math.ceil((e.y + e.ry * Math.sqrt(span)) / PITCH);
      for (let row = lidRow + 1; row <= bottomRow; row++) {
        if (!eyeAt(x, row * PITCH)) continue;
        at.push(row * GRID + col);
        lid.push((bottomRow + 1) * GRID + col);
        depth.push((row - lidRow) / (bottomRow - lidRow));
      }
    }
  }
  return { at: Int32Array.from(at), lid: Int32Array.from(lid), depth: Float32Array.from(depth) };
}

function jawWeight(x: number, y: number): number {
  const across = 1 - ((x - MOUTH.x) / MOUTH.halfWidth) ** 2;
  if (across <= 0) return 0;
  if (y > MOUTH.y) return across * smoothstep(MOUTH.y + 45, MOUTH.y + 12, y);
  if (y > MOUTH.y - 9) return -0.25 * across;
  return 0;
}

export function parseFaceCells(buffer: ArrayBuffer): FaceCells {
  const view = new DataView(buffer);
  const count = view.getUint32(0, true);
  const bytes = new Uint8Array(buffer, 4, count * 7);
  const random = mulberry32(8);
  const cells: FaceCells = {
    count,
    homeX: new Float32Array(count),
    homeY: new Float32Array(count),
    rgb: new Uint8Array(count * 3),
    erosion: new Float32Array(count),
    slow: new Uint8Array(count),
    phase: new Float32Array(count),
    speed: new Float32Array(count),
    angle: new Float32Array(count),
    wobblePhase: new Float32Array(count),
    jaw: new Float32Array(count),
    cellAt: new Int32Array(GRID * GRID).fill(-1),
    inEye: new Uint8Array(count),
    eyeSpots: eyeSpots(),
  };
  for (let i = 0; i < count; i++) {
    const o = i * 7;
    const x = bytes[o]! * PITCH;
    const y = bytes[o + 1]! * PITCH;
    cells.homeX[i] = x;
    cells.homeY[i] = y;
    cells.rgb.set(bytes.subarray(o + 2, o + 5), i * 3);
    cells.erosion[i] = bytes[o + 5]! / 255;
    cells.slow[i] = bytes[o + 6]!;
    cells.phase[i] = random();
    cells.speed[i] = 0.45 + 0.95 * random();
    cells.angle[i] = (random() - 0.5) * DUST.spread;
    cells.wobblePhase[i] = random();
    cells.jaw[i] = jawWeight(x, y);
    cells.cellAt[bytes[o + 1]! * GRID + bytes[o]!] = i;
    cells.inEye[i] = eyeAt(x, y) ? 1 : 0;
  }
  return cells;
}

export async function loadFaceCells(): Promise<FaceCells> {
  const response = await fetch(cellsUrl);
  if (!response.ok) throw new Error(`face cells: HTTP ${response.status}`);
  return parseFaceCells(await response.arrayBuffer());
}

function putDot(pixels: Uint8ClampedArray, x: number, y: number, r: number, g: number, b: number): void {
  for (let oy = 0; oy < DOT; oy++) {
    let p = ((y + oy) * FACE_SIZE + x) * 4;
    for (let ox = 0; ox < DOT; ox++, p += 4) {
      if (r > pixels[p]!) pixels[p] = r;
      if (g > pixels[p + 1]!) pixels[p + 1] = g;
      if (b > pixels[p + 2]!) pixels[p + 2] = b;
    }
  }
}

const toGrid = (px: number) => Math.round(px / PITCH);

/**
 * Redraws the eyes with their content shifted by the gaze. While blinking, a lid of under-eye skin with a dark lash edge slides down.
 * Reads from attached cells only, so a dusting eye stays a dusting eye. The warp moves the whole eye with the head.
 */
function drawEyes(cells: FaceCells, pixels: Uint8ClampedArray, state: FaceState, gaze: Gaze, warp: Warp | undefined): void {
  const { at, lid, depth } = cells.eyeSpots;
  const shift = Math.round(gaze.y) * GRID + Math.round(gaze.x);
  for (let k = 0; k < at.length; k++) {
    const spot = at[k]!;
    const row = Math.floor(spot / GRID);
    const lidded = depth[k]! <= gaze.blink;
    if (lidded && depth[k]! > gaze.blink - LASH_DEPTH) continue;
    let source = lidded ? lid[k]! : spot - shift;
    if (!lidded) {
      const j = cells.cellAt[source] ?? -1;
      if (j >= 0 && !cells.inEye[j]) source = spot;
    }
    const j = cells.cellAt[source] ?? -1;
    if (j < 0 || !state.attached[j]) continue;
    const x = ((spot % GRID) + (warp ? toGrid(warp.dx[spot]!) : 0)) * PITCH;
    const y = (row + (warp ? toGrid(warp.dy[spot]!) : 0)) * PITCH;
    if (x < 0 || y < 0 || x > FACE_SIZE - DOT || y > FACE_SIZE - DOT) continue;
    putDot(pixels, x, y, cells.rgb[j * 3]!, cells.rgb[j * 3 + 1]!, cells.rgb[j * 3 + 2]!);
  }
}

/** Draws every attached cell. With a warp, each grid position pulls its color from where the warp says it came from, so moving regions leave no holes. */
function drawAttached(cells: FaceCells, pixels: Uint8ClampedArray, state: FaceState, open: number, warp: Warp | undefined): void {
  for (let g = 0; g < GRID * GRID; g++) {
    const col = g % GRID;
    const row = (g - col) / GRID;
    const sourceCol = warp ? col - toGrid(warp.dx[g]!) : col;
    const sourceRow = warp ? row - toGrid(warp.dy[g]!) : row;
    if (sourceCol < 0 || sourceRow < 0 || sourceCol >= GRID || sourceRow >= GRID) continue;
    const i = cells.cellAt[sourceRow * GRID + sourceCol]!;
    if (i < 0 || !state.attached[i] || cells.inEye[i]) continue;
    const x = col * PITCH;
    const y = row * PITCH + Math.round((open * cells.jaw[i]!) / PITCH) * PITCH;
    const alpha = state.alpha[i]!;
    if (alpha <= 0.004 || y < 0 || x > FACE_SIZE - DOT || y > FACE_SIZE - DOT) continue;
    putDot(pixels, x, y, cells.rgb[i * 3]! * alpha, cells.rgb[i * 3 + 1]! * alpha, cells.rgb[i * 3 + 2]! * alpha);
  }
}

/**
 * Draws one frame into `pixels` (400x400 RGBA). `timeMs` drives the seamless dust loop.
 * `mouthOpen` (0..1) drops the lower lip and jaw, leaving a dark gap. `gaze` moves the eyes and blinks.
 * `warp` (optional) moves hair, brows and the whole head.
 */
export function drawFace(cells: FaceCells, pixels: Uint8ClampedArray, timeMs: number, mouthOpen: number, gaze: Gaze, state: FaceState, warp?: Warp): void {
  for (let p = 0; p < pixels.length; p += 4) {
    pixels[p] = BG[0];
    pixels[p + 1] = BG[1];
    pixels[p + 2] = BG[2];
    pixels[p + 3] = 255;
  }
  const t = (timeMs % CYCLE_MS) / CYCLE_MS;
  const open = Math.round((mouthOpen * MOUTH.maxOpen) / PITCH) * PITCH;
  const keep = 1 - DUST.minAttached;

  for (let i = 0; i < cells.count; i++) {
    const s = (t + cells.phase[i]!) % 1;
    const attachedUntil = 1 - cells.erosion[i]! * keep;
    const attached = s < attachedUntil;
    state.attached[i] = attached ? 1 : 0;
    if (attached) {
      state.alpha[i] = attachedUntil > 0.999 ? 1 : smoothstep(0, DUST.fadeIn, s);
      continue;
    }
    state.alpha[i] = 0;
    const q = Math.min(1, (s - attachedUntil) / Math.max(1 - attachedUntil, 1e-3));
    const tt = s - attachedUntil;
    const ca = Math.cos(cells.angle[i]!);
    const sa = Math.sin(cells.angle[i]!);
    const ux = DUST.dirX * ca - DUST.dirY * sa;
    const uy = DUST.dirX * sa + DUST.dirY * ca;
    const d = DUST.travel * cells.speed[i]! * tt ** 1.2;
    const wobble = DUST.curl * Math.sin(2 * Math.PI * (1.4 * q + cells.wobblePhase[i]!)) * Math.sqrt(q);
    let dx = ux * d - uy * wobble;
    let dy = uy * d + ux * wobble - DUST.rise * tt * tt * 60;
    if (cells.slow[i]) {
      dx *= DUST.slowFactor;
      dy *= DUST.slowFactor;
    }
    const x = Math.round((cells.homeX[i]! + dx) / PITCH) * PITCH;
    const y = Math.round((cells.homeY[i]! + dy) / PITCH) * PITCH;
    const alpha = (1 - q) ** 0.8;
    if (alpha <= 0.004 || x < 0 || y < 0 || x > FACE_SIZE - DOT || y > FACE_SIZE - DOT) continue;
    const r = Math.max(cells.rgb[i * 3]! * 1.6, LIME[0] * 0.75) * (1 - q) + FADE[0] * q;
    const g = Math.max(cells.rgb[i * 3 + 1]! * 1.6, LIME[1] * 0.75) * (1 - q) + FADE[1] * q;
    const b = Math.max(cells.rgb[i * 3 + 2]! * 1.6, LIME[2] * 0.75) * (1 - q) + FADE[2] * q;
    putDot(pixels, x, y, r * alpha, g * alpha, b * alpha);
  }
  drawAttached(cells, pixels, state, open, warp);
  drawEyes(cells, pixels, state, gaze, warp);
}

/** Owns the pixel buffer and shows each frame on `target` with the soft glow. */
export function createFacePainter(target: CanvasRenderingContext2D): { pixels: Uint8ClampedArray; paint: () => void } {
  const buffer = new OffscreenCanvas(FACE_SIZE, FACE_SIZE);
  const bufferContext = buffer.getContext("2d")!;
  const image = bufferContext.createImageData(FACE_SIZE, FACE_SIZE);
  return {
    pixels: image.data,
    paint: () => {
      bufferContext.putImageData(image, 0, 0);
      target.globalCompositeOperation = "copy";
      target.filter = "none";
      target.globalAlpha = 1;
      target.drawImage(buffer, 0, 0);
      target.globalCompositeOperation = "lighter";
      target.filter = "blur(2.5px)";
      target.globalAlpha = 0.55;
      target.drawImage(buffer, 0, 0);
    },
  };
}
