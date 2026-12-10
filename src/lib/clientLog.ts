// Sends window errors to the orchestrator log, because a release build has no visible console.
let sender: ((text: string) => void) | null = null;
const pending: string[] = [];

export function setClientLogSender(send: ((text: string) => void) | null): void {
  sender = send;
  if (send) for (const text of pending.splice(0)) send(text);
}

export function clientLog(text: string): void {
  if (sender) sender(text);
  else if (pending.length < 50) pending.push(text);
}

export function installGlobalErrorLogging(): void {
  window.addEventListener("error", (e) => clientLog(`error: ${e.message} at ${e.filename}:${e.lineno}\n${e.error?.stack ?? ""}`));
  window.addEventListener("unhandledrejection", (e) => clientLog(`unhandledrejection: ${(e.reason as Error)?.stack ?? String(e.reason)}`));
}
