// Finds a running T3 Code server, launches one when none is running, and mints a scoped bearer token.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { run, spawnOwned, waitFor } from "./processes.ts";

type RuntimeState = { origin: string; pid: number };

async function readRuntimeState(t3Home: string): Promise<RuntimeState | undefined> {
  try {
    const state = JSON.parse(await readFile(join(t3Home, "userdata", "server-runtime.json"), "utf8")) as RuntimeState;
    return typeof state.origin === "string" ? state : undefined;
  } catch {
    return undefined;
  }
}

async function reachable(origin: string): Promise<boolean> {
  try {
    const response = await fetch(new URL("/api/auth/session", origin), { signal: AbortSignal.timeout(1500) });
    return response.status < 500;
  } catch {
    return false;
  }
}

/** Returns the server origin and whether this process launched T3 Code. */
export async function ensureT3Running(config: Config, log: (m: string) => void): Promise<{ origin: string; launched: boolean }> {
  const existing = await readRuntimeState(config.t3Home);
  if (existing && (await reachable(existing.origin))) return { origin: existing.origin, launched: false };

  const [command, ...args] = config.t3LaunchCommand;
  log(`T3 Code is not running; launching ${command}`);
  const child = spawnOwned(command!, args, { stdio: "ignore", detached: false });
  child.once("error", (error) => log(`T3 Code launch failed: ${error.message}`));
  const origin = await waitFor(async () => {
    const state = await readRuntimeState(config.t3Home);
    return state && (await reachable(state.origin)) ? state.origin : undefined;
  }, 90_000);
  return { origin, launched: true };
}

export type T3Session = { token: string; sessionId: string; expiresAt: string };

export async function issueSession(config: Config): Promise<T3Session> {
  const stdout = await run(config.t3Cli, [
    "auth", "session", "issue",
    "--scope", "orchestration:read",
    "--scope", "orchestration:operate",
    "--ttl", "24h",
    "--label", "t3-voice-sidecar",
    "--json",
  ]);
  const session = JSON.parse(stdout.slice(stdout.indexOf("{"))) as Partial<T3Session>;
  if (!session.token || !session.sessionId) throw new Error("t3 auth session issue returned no token");
  return session as T3Session;
}

export async function revokeSession(config: Config, sessionId: string): Promise<void> {
  await run(config.t3Cli, ["auth", "session", "revoke", sessionId], 20_000);
}

/** Keeps a valid token, reissuing an hour before expiry. */
export class T3TokenSource {
  #config: Config;
  #session: T3Session | null = null;

  constructor(config: Config) {
    this.#config = config;
  }

  async get(): Promise<string> {
    const expiresSoon = this.#session && Date.parse(this.#session.expiresAt) - Date.now() < 60 * 60_000;
    if (!this.#session || expiresSoon) {
      const previous = this.#session;
      this.#session = await issueSession(this.#config);
      if (previous) void revokeSession(this.#config, previous.sessionId).catch(() => undefined);
    }
    return this.#session.token;
  }

  async revoke(): Promise<void> {
    if (this.#session) await revokeSession(this.#config, this.#session.sessionId).catch(() => undefined);
    this.#session = null;
  }
}
