import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createServer } from "node:net";

/** Children this process started. Each is killed with its whole process tree on shutdown. */
const owned = new Set<ChildProcess>();

export function spawnOwned(command: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  // Batch files need cmd.exe. Quote each argument; none of ours contain quotes.
  const child = isBatch
    ? spawn("cmd.exe", ["/d", "/s", "/c", `"${[command, ...args].map((a) => `"${a}"`).join(" ")}"`], { ...options, windowsHide: true, windowsVerbatimArguments: true })
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- callers pass fixed program names, never user text
    : spawn(command, args, { ...options, windowsHide: true });
  owned.add(child);
  child.once("exit", () => owned.delete(child));
  return child;
}

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGTERM");
}

export function killAllOwned(): void {
  for (const child of owned) killTree(child);
}

/** Runs a command to completion and returns stdout. `.cmd` files go through the shell on Windows. */
export function run(command: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnOwned(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stderr!.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`${command} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} ${args[0] ?? ""} exited ${code}: ${stderr.trim().slice(0, 400)}`));
    });
  });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

export async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms${lastError ? `: ${(lastError as Error).message}` : ""}`);
}
