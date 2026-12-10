import type { Gaze } from "./face.ts";

const BLINK_MS = 150;

export type GazeStyle = {
  /** Glance targets in grid steps. */
  glances: readonly (readonly [number, number])[];
  /** How long she holds still, then how long she holds a glance (ms). */
  holdStill: readonly [number, number];
  holdGlance: readonly [number, number];
  /** Time between blinks (ms) and the chance that a blink comes twice in a row. */
  blinkEvery: readonly [number, number];
  doubleBlink: number;
};

export const CALM_GAZE: GazeStyle = {
  glances: [[-1, 0], [1, 0], [-1, -1], [1, -1], [0, -1]],
  holdStill: [2500, 6500],
  holdGlance: [700, 1800],
  blinkEvery: [2500, 6500],
  doubleBlink: 0,
};

const between = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

/** Idle eye behavior: hold still, glance somewhere for a moment, come back, blink now and then. Looks ahead while talking. */
export function gazeDirector(style: GazeStyle = CALM_GAZE): (now: number, talking: boolean) => Gaze {
  let x = 0;
  let y = 0;
  let nextMove = -1;
  let nextBlink = -1;
  let blinksLeft = 1;
  return (now, talking) => {
    if (nextMove < 0) {
      nextMove = now + between(1500, 4000);
      nextBlink = now + between(2000, 5000);
    }
    if (talking) {
      x = 0;
      y = 0;
      nextMove = Math.max(nextMove, now + 1200);
    } else if (now >= nextMove) {
      const centered = x === 0 && y === 0;
      const glance = style.glances[Math.floor(Math.random() * style.glances.length)]!;
      [x, y] = centered ? glance : [0, 0];
      nextMove = now + (centered ? between(...style.holdGlance) : between(...style.holdStill));
    }
    let blink = 0;
    if (now >= nextBlink) {
      const phase = (now - nextBlink) / BLINK_MS;
      if (phase >= 1) {
        blinksLeft -= 1;
        if (blinksLeft > 0) nextBlink = now + 90;
        else {
          nextBlink = now + between(...style.blinkEvery);
          blinksLeft = Math.random() < style.doubleBlink ? 2 : 1;
        }
      } else blink = 1 - Math.abs(2 * phase - 1);
    }
    return { x, y, blink };
  };
}
