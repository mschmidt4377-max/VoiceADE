import type { Gaze } from "./face.ts";
import { REST, type Drive } from "./faceMotion.ts";
import { CALM_GAZE, gazeDirector } from "./gaze.ts";

/** What one variant wants the face to do this frame. `mouth` is the final mouth opening (0..1). A `null` drive leaves hair and brows still. */
export type Pose = { drive: Drive | null; gaze: Gaze; mouth: number };

/** Called every frame with the time (ms) and how loud she is speaking (0..1 mouth opening). Each call to `createPerformer` owns its own state. */
export type Performer = (now: number, speech: number) => Pose;

export type Variant = {
  id: string;
  name: string;
  /** 1 (barely moves) to 5 (full performance). */
  intensity: number;
  style: string;
  blurb: string;
  createPerformer: () => Performer;
};

const TAU = Math.PI * 2;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Smooth, never-repeating-looking wander between -1 and 1. Different `seed` values give independent wanders. */
function wander(seconds: number, seed: number): number {
  return (Math.sin(TAU * (0.37 * seconds + seed)) + 0.6 * Math.sin(TAU * (0.91 * seconds + seed * 2.3)) + 0.4 * Math.sin(TAU * (0.17 * seconds + seed * 5.1))) / 2;
}

/** Moves `value` toward `target` like a damped spring would settle: a larger `seconds` means a slower, softer follow. */
const ease = (value: number, target: number, dt: number, seconds: number) => value + (target - value) * (1 - Math.exp(-dt / seconds));

/** Tracks time between frames, capped so a hidden tab does not cause a jump. */
function clock(): (now: number) => number {
  let last = -1;
  return (now) => {
    const dt = last < 0 ? 1 / 60 : clamp((now - last) / 1000, 0.001, 0.1);
    last = now;
    return dt;
  };
}

/** Hair that lags behind the head: returns how far behind the hair is, so the caller can push it back as follow-through. */
function laggard(seconds: number): (value: number, dt: number) => number {
  let lagged = 0;
  return (value, dt) => {
    lagged = ease(lagged, value, dt, seconds);
    return lagged - value;
  };
}

const drive = (patch: Partial<Drive>): Drive => ({ ...REST, ...patch });

/** Pixels the hair sits from the head's neck pivot, used to turn a head tilt into a sideways shift for the follow-through lag. */
const HAIR_REACH = 180;

type Mood = {
  name: string;
  tilt: number;
  bobY: number;
  browL: number;
  browR: number;
  cheek: number;
  corner: number;
  cornerR: number;
  widen: number;
  squint: number;
  mouth: number;
  look: readonly [number, number];
};

const MOODS: readonly Mood[] = [
  { name: "neutral", tilt: 0, bobY: 0, browL: 0, browR: 0, cheek: 0, corner: 0, cornerR: 0, widen: 0, squint: 0, mouth: 0, look: [0, 0] },
  { name: "warm", tilt: 0.02, bobY: -1, browL: 1.5, browR: 2, cheek: 4.5, corner: 5, cornerR: 5.5, widen: 3.5, squint: 0.32, mouth: 0, look: [0, 0] },
  { name: "curious", tilt: -0.04, bobY: 1, browL: 1, browR: 7, cheek: 0, corner: 0, cornerR: 2.5, widen: 0, squint: 0, mouth: 0, look: [1, -1] },
  { name: "neutral", tilt: 0, bobY: 0, browL: 0, browR: 0, cheek: 0, corner: 0, cornerR: 0, widen: 0, squint: 0, mouth: 0, look: [0, 0] },
  { name: "surprised", tilt: 0, bobY: 3, browL: 8, browR: 8.5, cheek: 0, corner: 0, cornerR: 0, widen: 0, squint: 0, mouth: 0.28, look: [0, 0] },
  { name: "pensive", tilt: 0.035, bobY: -2, browL: -3, browR: -2, cheek: 0, corner: -3, cornerR: -3, widen: -2, squint: 0.1, mouth: 0, look: [-1, -1] },
  { name: "warm", tilt: -0.02, bobY: -1, browL: 1.5, browR: 2, cheek: 4.5, corner: 5, cornerR: 5.5, widen: 3.5, squint: 0.32, mouth: 0, look: [0, 0] },
];
const MOOD_MS = 4200;

/** Moods: she slides through a loop of expressions (warm, curious, surprised, pensive). Speech overrides the mood's mouth. */
function moods(): Performer {
  const blinker = gazeDirector({ ...CALM_GAZE, glances: [[0, 0]], blinkEvery: [2200, 5200] });
  const hairLag = laggard(0.35);
  const hairLagY = laggard(0.3);
  const dtOf = clock();
  let start = -1;
  const s = { tilt: 0, bobY: 0, browL: 0, browR: 0, cheek: 0, cornerL: 0, cornerR: 0, widen: 0, squint: 0, mouth: 0, lookX: 0, lookY: 0 };
  return (now, speech) => {
    const dt = dtOf(now);
    if (start < 0) start = now;
    const t = now / 1000;
    const index = Math.floor((now - start) / MOOD_MS) % MOODS.length;
    const m = MOODS[index]!;
    const settle = 0.32;
    s.tilt = ease(s.tilt, m.tilt, dt, settle * 1.4);
    s.bobY = ease(s.bobY, m.bobY, dt, settle);
    s.browL = ease(s.browL, m.browL, dt, settle * 0.8);
    s.browR = ease(s.browR, m.browR, dt, settle * 0.7);
    s.cheek = ease(s.cheek, m.cheek, dt, settle);
    s.cornerL = ease(s.cornerL, m.corner, dt, settle);
    s.cornerR = ease(s.cornerR, m.cornerR, dt, settle);
    s.widen = ease(s.widen, m.widen, dt, settle);
    s.squint = ease(s.squint, m.squint, dt, settle);
    s.mouth = ease(s.mouth, m.mouth, dt, settle * 0.6);
    s.lookX = ease(s.lookX, m.look[0], dt, 0.12);
    s.lookY = ease(s.lookY, m.look[1], dt, 0.12);
    const blink = blinker(now, speech > 0.04);
    const talking = speech > 0.04;
    const tilt = s.tilt + 0.006 * wander(t, 0.1);
    return {
      drive: drive({
        tilt,
        bobY: s.bobY + 0.8 * wander(t, 0.4),
        breath: 1.6 * Math.sin(TAU * t / 4.2),
        hairSway: 4,
        hairLift: 1.6,
        hairKickX: 3 * hairLag(tilt * HAIR_REACH, dt),
        hairKickY: 1.5 * hairLagY(s.bobY, dt),
        hairSpeed: 0.22,
        hairGust: 0.6,
        browL: s.browL,
        browR: s.browR,
        cheek: s.cheek,
        cornerL: s.cornerL,
        cornerR: s.cornerR,
        cornerWiden: s.widen,
      }),
      gaze: { x: talking ? 0 : Math.round(s.lookX), y: talking ? 0 : Math.round(s.lookY), blink: Math.max(blink.blink, s.squint) },
      mouth: Math.max(speech, s.mouth),
    };
  };
}

/** Off state: the original face. Only the eyes, the mouth and the dust move. */
export const STATIONARY: Variant = {
  id: "static",
  name: "Static",
  intensity: 0,
  style: "Original",
  blurb: "Eyes, mouth and dust only. Nothing else moves.",
  createPerformer: () => {
    const gaze = gazeDirector();
    return (now, speech) => ({ drive: null, gaze: gaze(now, speech > 0.04), mouth: speech });
  },
};

/** On state: the one animated portrait. */
export const ACTIVE: Variant = {
  id: "active",
  name: "Active",
  intensity: 4,
  style: "Expression loop",
  blurb: "She slides through warm, curious, surprised and pensive looks every few seconds. Hair drifts and her head sways.",
  createPerformer: moods,
};
