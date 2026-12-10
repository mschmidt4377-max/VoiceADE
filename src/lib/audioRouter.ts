/** The device the user picked for each direction. An empty string follows the Windows default. */
export type AudioRoute = { input: string; output: string };

export type DeviceOption = { deviceId: string; label: string };

/** The device a stream is open on. `label` changes when Windows moves its default, even if `deviceId` stays "default". */
type OpenDevice = { deviceId: string; label: string };

export type AudioRouterSnapshot = {
  route: AudioRoute;
  inputs: DeviceOption[];
  outputs: DeviceOption[];
  input: OpenDevice | null;
  output: OpenDevice | null;
  micError: string | null;
};

export type AudioRouterDeps = {
  devices: Pick<MediaDevices, "enumerateDevices" | "addEventListener" | "removeEventListener">;
  /** Opens capture on one device. Calls `onEnded` if the device goes away, and resolves to a stop function. */
  openMic: (deviceId: string, onEnded: () => void) => Promise<() => void>;
  setSpeaker: (deviceId: string) => Promise<void>;
  log: (text: string) => void;
};

const ALIASES = new Set(["default", "communications"]);

function listOf(devices: readonly MediaDeviceInfo[], kind: MediaDeviceKind): DeviceOption[] {
  return devices.filter((d) => d.kind === kind && !ALIASES.has(d.deviceId)).map((d) => ({ deviceId: d.deviceId, label: d.label }));
}

/** The concrete device to open for a pick: the picked one if still plugged in, else whatever Windows calls default. */
export function resolveDevice(devices: readonly MediaDeviceInfo[], kind: MediaDeviceKind, picked: string): OpenDevice | null {
  const real = listOf(devices, kind);
  const chosen = real.find((d) => d.deviceId === picked);
  if (chosen) return chosen;
  const alias = devices.find((d) => d.kind === kind && d.deviceId === "default");
  if (!alias) return real[0] ?? null;
  const target = real.find((d) => alias.label === `Default - ${d.label}`) ?? real.find((d) => d.label && alias.label.endsWith(d.label));
  return target ?? { deviceId: alias.deviceId, label: alias.label };
}

const same = (a: OpenDevice | null, b: OpenDevice | null) => a?.deviceId === b?.deviceId && a?.label === b?.label;

/**
 * Keeps the mic stream and the speaker output on the right device while the app runs.
 * Every trigger (a new pick, a Windows device change, an unplugged mic) runs the same `sync`,
 * which reopens only the side whose device changed. Syncs run one at a time.
 */
export class AudioRouter {
  #deps: AudioRouterDeps;
  #snapshot: AudioRouterSnapshot;
  #stopMic: (() => void) | null = null;
  #queue: Promise<void> = Promise.resolve();
  #listeners = new Set<(s: AudioRouterSnapshot) => void>();
  #disposed = false;
  #onDeviceChange = () => this.sync();

  constructor(deps: AudioRouterDeps, route: AudioRoute) {
    this.#deps = deps;
    this.#snapshot = { route, inputs: [], outputs: [], input: null, output: null, micError: null };
  }

  get snapshot(): AudioRouterSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (s: AudioRouterSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start(): Promise<void> {
    this.#deps.devices.addEventListener("devicechange", this.#onDeviceChange);
    return this.sync();
  }

  setRoute(patch: Partial<AudioRoute>): Promise<void> {
    this.#update({ route: { ...this.#snapshot.route, ...patch } });
    return this.sync();
  }

  sync(): Promise<void> {
    this.#queue = this.#queue.then(() => this.#apply()).catch((e: Error) => this.#deps.log(`audio sync failed: ${e.message}`));
    return this.#queue;
  }

  dispose(): void {
    this.#disposed = true;
    this.#deps.devices.removeEventListener("devicechange", this.#onDeviceChange);
    this.#stopMic?.();
    this.#stopMic = null;
  }

  async #apply(): Promise<void> {
    if (this.#disposed) return;
    const all = await this.#deps.devices.enumerateDevices();
    const { route } = this.#snapshot;
    const input = resolveDevice(all, "audioinput", route.input);
    const output = resolveDevice(all, "audiooutput", route.output);
    this.#update({ inputs: listOf(all, "audioinput"), outputs: listOf(all, "audiooutput") });

    if (!same(input, this.#snapshot.input) || !this.#stopMic) await this.#openMic(input);
    if (!same(output, this.#snapshot.output) && output) {
      try {
        await this.#deps.setSpeaker(output.deviceId);
        this.#deps.log(`speaker -> ${output.label || output.deviceId}`);
        this.#update({ output });
      } catch (e) {
        this.#deps.log(`speaker switch to ${output.label} failed: ${(e as Error).message}`);
      }
    }
  }

  async #openMic(input: OpenDevice | null): Promise<void> {
    this.#stopMic?.();
    this.#stopMic = null;
    if (!input) {
      this.#update({ input: null, micError: "No microphone found. Plug one in." });
      return;
    }
    try {
      // Assigned after the call because the callback reads it; it may run before the assignment finishes.
      let stop: (() => void) | undefined;
      // eslint-disable-next-line prefer-const
      stop = await this.#deps.openMic(input.deviceId, () => {
        if (!stop || this.#stopMic !== stop) return;
        this.#deps.log(`mic ${input.label} ended; reconnecting`);
        stop();
        this.#stopMic = null;
        void this.sync();
      });
      if (this.#disposed) return stop();
      this.#stopMic = stop;
      this.#deps.log(`mic -> ${input.label || input.deviceId}`);
      this.#update({ input, micError: null });
    } catch (e) {
      this.#deps.log(`mic open on ${input.label} failed: ${(e as Error).message}`);
      this.#update({ input: null, micError: `Microphone unavailable: ${(e as Error).message || (e as Error).name}. Allow the mic in Windows Settings > Privacy > Microphone.` });
    }
  }

  #update(patch: Partial<AudioRouterSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener(this.#snapshot);
  }
}
