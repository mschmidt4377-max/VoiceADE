import { WebSocketServer, type WebSocket } from "ws";
import { ClientMessage, type ServerMessage } from "./protocol.ts";
import type { OverlaySink } from "./controller.ts";

export type OverlayHandlers = {
  onConnect: () => void;
  onMessage: (message: ClientMessage) => void;
  onAudio: (pcm: Uint8Array) => void;
};

const ALLOWED_ORIGINS = new Set(["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost", "http://localhost:1420", "http://127.0.0.1:1420"]);

/** Local WebSocket the overlay connects to. Broadcasts to every connected overlay. */
export class OverlayServer implements OverlaySink {
  #wss: WebSocketServer;
  #clients = new Set<WebSocket>();
  #handlers: OverlayHandlers | null = null;
  #lastStartup: ServerMessage | null = null;

  constructor(port: number) {
    // A web page in the user's browser can open ws://127.0.0.1 too. Browsers always send an Origin, so only the app's
    // own pages (Tauri window, Vite dev server) get in. Local tools such as the smoke tests send no Origin.
    this.#wss = new WebSocketServer({
      host: "127.0.0.1",
      port,
      verifyClient: ({ origin }: { origin: string }) => !origin || ALLOWED_ORIGINS.has(origin),
    });
    this.#wss.on("connection", (socket) => {
      this.#clients.add(socket);
      socket.on("close", () => this.#clients.delete(socket));
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          const buffer = data as Buffer;
          this.#handlers?.onAudio(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
          return;
        }
        let json: unknown;
        try {
          json = JSON.parse(String(data));
        } catch {
          return; // one bad frame must not crash the orchestrator
        }
        const parsed = ClientMessage.safeParse(json);
        if (parsed.success) this.#handlers?.onMessage(parsed.data);
      });
      if (this.#lastStartup) socket.send(JSON.stringify(this.#lastStartup));
      this.#handlers?.onConnect();
    });
  }

  listening(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#wss.once("listening", resolve);
      this.#wss.once("error", reject);
    });
  }

  setHandlers(handlers: OverlayHandlers): void {
    this.#handlers = handlers;
  }

  send(message: ServerMessage): void {
    if (message.type === "startup") this.#lastStartup = message;
    const json = JSON.stringify(message);
    for (const client of this.#clients) if (client.readyState === client.OPEN) client.send(json);
  }

  audio(pcm: Uint8Array): void {
    for (const client of this.#clients) if (client.readyState === client.OPEN) client.send(pcm, { binary: true });
  }

  close(): void {
    for (const client of this.#clients) client.terminate();
    this.#wss.close();
  }
}
