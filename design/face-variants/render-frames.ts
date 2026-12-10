// Renders frames of each variant to raw RGBA files in the folder given as argv[2]. Used to check the motion without a browser.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createFaceState, createWarp, drawFace, parseFaceCells, FACE_SIZE } from "../../src/lib/face.ts";
import { createMotion } from "../../src/lib/faceMotion.ts";
import { ACTIVE, STATIONARY } from "../../src/lib/faceVariants.ts";
import { fakeSpeech } from "../../src/variants/speech.ts";

const out = process.argv[2]!;
mkdirSync(out, { recursive: true });
const bin = readFileSync("src/assets/face-cells.bin");
const cells = parseFaceCells(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
const times = (process.argv[3] ?? "1000,2200,3400").split(",").map(Number);
const mode = (process.argv[4] ?? "talking") as "talking" | "idle";
for (const v of [STATIONARY, ACTIVE]) {
  const perform = v.createPerformer();
  const motion = createMotion();
  const warp = createWarp();
  const state = createFaceState(cells.count);
  const pixels = new Uint8ClampedArray(FACE_SIZE * FACE_SIZE * 4);
  let frame = 0;
  for (let now = 0; now <= Math.max(...times); now += 1000 / 60) {
    const pose = perform(now, fakeSpeech(now, mode));
    if (pose.drive) motion(pose.drive, now, warp);
    drawFace(cells, pixels, now, pose.mouth, pose.gaze, state, pose.drive ? warp : undefined);
    if (times.some((t) => Math.abs(now - t) < 8.4)) writeFileSync(`${out}/${v.id}-${frame++}.rgba`, pixels);
  }
}
console.log("done");
