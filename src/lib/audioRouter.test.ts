// Run: npm run test:audio
import assert from "node:assert/strict";
import { test } from "node:test";
import { AudioRouter } from "./audioRouter.ts";

type Dev = { kind: MediaDeviceKind; deviceId: string; label: string };

function fakeMachine(initial: Dev[]) {
  let devices = initial;
  const listeners = new Set<() => void>();
  const openMics: { deviceId: string; stopped: boolean; end: () => void }[] = [];
  const sinks: string[] = [];
  const router = new AudioRouter(
    {
      devices: {
        enumerateDevices: async () => devices.map((d) => ({ ...d, groupId: "", toJSON: () => d })) as MediaDeviceInfo[],
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      } as never,
      openMic: async (deviceId, onEnded) => {
        if (!devices.some((d) => d.kind === "audioinput" && d.deviceId === deviceId)) throw new Error(`no device ${deviceId}`);
        const mic = { deviceId, stopped: false, end: onEnded };
        openMics.push(mic);
        return () => void (mic.stopped = true);
      },
      setSpeaker: async (deviceId) => void sinks.push(deviceId),
      log: () => {},
    },
    { input: "", output: "" },
  );
  return {
    router,
    sinks,
    live: () => openMics.filter((m) => !m.stopped).map((m) => m.deviceId),
    opens: () => openMics.length,
    lastMic: () => openMics.at(-1)!,
    /** Windows changes its device list, then fires devicechange (twice, as it often does). */
    change: async (next: Dev[]) => {
      devices = next;
      for (const fn of listeners) fn();
      for (const fn of listeners) fn();
      await router.sync();
    },
  };
}

const usbMic: Dev = { kind: "audioinput", deviceId: "usb-mic", label: "USB Mic" };
const laptopMic: Dev = { kind: "audioinput", deviceId: "laptop-mic", label: "Laptop Mic" };
const headphones: Dev = { kind: "audiooutput", deviceId: "headphones", label: "Headphones" };
const speakers: Dev = { kind: "audiooutput", deviceId: "speakers", label: "Speakers" };
const defaults = (mic: Dev, out: Dev): Dev[] => [
  { kind: "audioinput", deviceId: "default", label: `Default - ${mic.label}` },
  { kind: "audiooutput", deviceId: "default", label: `Default - ${out.label}` },
];
const machine = (mic: Dev, out: Dev) => [...defaults(mic, out), usbMic, laptopMic, headphones, speakers];

test("starts on the Windows default devices", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  assert.deepEqual(m.live(), ["laptop-mic"]);
  assert.deepEqual(m.sinks, ["speakers"]);
});

test("switching the mic mid-session reopens only the mic", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  await m.router.setRoute({ input: "usb-mic" });
  assert.deepEqual(m.live(), ["usb-mic"], "old mic stopped, new mic open");
  assert.deepEqual(m.sinks, ["speakers"], "speaker untouched");
});

test("switching the speaker mid-session moves output and leaves the mic open", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  await m.router.setRoute({ output: "headphones" });
  assert.deepEqual(m.sinks, ["speakers", "headphones"]);
  assert.equal(m.opens(), 1, "mic not reopened");
});

test("follows Windows when its default device changes", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  await m.change(machine(usbMic, headphones));
  assert.deepEqual(m.live(), ["usb-mic"]);
  assert.deepEqual(m.sinks, ["speakers", "headphones"]);
  assert.equal(m.opens(), 2, "double devicechange events reopen once");
});

test("a picked device that is unplugged falls back to the default, then returns when replugged", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  await m.router.setRoute({ input: "usb-mic", output: "headphones" });
  m.lastMic().end();
  await m.change([...defaults(laptopMic, speakers), laptopMic, speakers]);
  assert.deepEqual(m.live(), ["laptop-mic"]);
  assert.equal(m.sinks.at(-1), "speakers");
  assert.equal(m.router.snapshot.micError, null);
  await m.change(machine(laptopMic, speakers));
  assert.deepEqual(m.live(), ["usb-mic"], "pick is kept and used again");
  assert.equal(m.sinks.at(-1), "headphones");
});

test("no mic at all shows an error, and plugging one in clears it", async () => {
  const m = fakeMachine([...defaults(laptopMic, speakers).slice(1), speakers]);
  await m.router.start();
  assert.match(m.router.snapshot.micError ?? "", /No microphone/);
  await m.change(machine(laptopMic, speakers));
  assert.deepEqual(m.live(), ["laptop-mic"]);
  assert.equal(m.router.snapshot.micError, null);
});

test("dispose stops the mic and ignores later device changes", async () => {
  const m = fakeMachine(machine(laptopMic, speakers));
  await m.router.start();
  m.router.dispose();
  await m.change(machine(usbMic, headphones));
  assert.deepEqual(m.live(), []);
  assert.equal(m.opens(), 1);
});
