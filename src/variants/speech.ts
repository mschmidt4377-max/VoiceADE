export type SpeechMode = "idle" | "talking" | "auto";

const PHRASE_MS = 4200;
const PAUSE_MS = 3000;

/** Stand-in for her voice: bursts of syllables with gaps between words. Returns a mouth opening (0..1). Same output for every tile at the same time. */
export function fakeSpeech(now: number, mode: SpeechMode): number {
  if (mode === "idle") return 0;
  const t = now / 1000;
  if (mode === "auto") {
    const inCycle = now % (PHRASE_MS + PAUSE_MS);
    if (inCycle > PHRASE_MS) return 0;
  }
  const syllable = Math.abs(Math.sin(Math.PI * 2.6 * t));
  const wordGate = Math.min(1, Math.max(0, (Math.sin(Math.PI * 2 * 0.85 * t + 0.8) + 0.55) * 3));
  const stress = 0.65 + 0.35 * Math.sin(Math.PI * 2 * 0.37 * t);
  return Math.min(1, wordGate * (0.12 + 0.7 * syllable * stress));
}
