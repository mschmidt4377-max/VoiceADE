// Minimal client for T3 Code's Effect RPC WebSocket (/ws), JSON serialization.
// Envelope verified against T3 Code 0.1.11-nightly:
//   -> {"_tag":"Request","id":"1","tag":"orchestration.dispatchCommand","payload":{...},"headers":[]}
//   <- {"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":...}}
//   <- {"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{...}}]}}
//   <- {"_tag":"Chunk","requestId":"1","values":[...]}   (streams; each chunk is answered with Ack)

type Exit =
  | { _tag: "Success"; value: unknown }
  | { _tag: "Failure"; cause: Array<{ _tag: string; error?: { _tag?: string; message?: string }; defect?: unknown }> };

type Incoming =
  | { _tag: "Exit"; requestId: string; exit: Exit }
  | { _tag: "Chunk"; requestId: string; values: unknown[] }
  | { _tag: "Ping" }
  | { _tag: "Pong" }
  | { _tag: "Defect"; defect: unknown }
  | { _tag: "ClientProtocolError"; error: unknown };

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onValues?: (values: unknown[]) => void;
};

export class RpcError extends Error {
  readonly tag: string;
  constructor(tag: string, message: string) {
    super(`${tag}: ${message}`);
    this.tag = tag;
  }
}

export class EffectRpcSocket {
  #socket: WebSocket | null = null;
  #nextId = 1;
  #pending = new Map<string, Pending>();
  #closeListeners = new Set<(reason: string) => void>();

  async connect(url: string): Promise<void> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error(`WebSocket failed to open: ${redact(url)}`)), { once: true });
    });
    socket.addEventListener("message", (event) => this.#onMessage(String(event.data)));
    socket.addEventListener("close", (event) => this.#onClose(`${event.code} ${event.reason}`));
    this.#socket = socket;
  }

  get isOpen(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  onClose(listener: (reason: string) => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  call<T>(tag: string, payload: unknown): Promise<T> {
    return this.#send(tag, payload) as Promise<T>;
  }

  /** Starts a stream. Resolves when the stream ends; `onValues` gets every chunk. */
  stream(tag: string, payload: unknown, onValues: (values: unknown[]) => void): { done: Promise<void>; cancel: () => void } {
    const id = String(this.#nextId);
    const done = this.#send(tag, payload, onValues).then(() => undefined);
    return { done, cancel: () => this.#write({ _tag: "Interrupt", requestId: id }) };
  }

  close(): void {
    this.#socket?.close();
  }

  #send(tag: string, payload: unknown, onValues?: (values: unknown[]) => void): Promise<unknown> {
    if (!this.isOpen) return Promise.reject(new Error("T3 RPC socket is not connected"));
    const id = String(this.#nextId++);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onValues });
      this.#write({ _tag: "Request", id, tag, payload, headers: [] });
    });
  }

  #write(message: unknown): void {
    if (this.isOpen) this.#socket!.send(JSON.stringify(message));
  }

  #onMessage(raw: string): void {
    const message = JSON.parse(raw) as Incoming;
    switch (message._tag) {
      case "Ping":
        this.#write({ _tag: "Pong" });
        return;
      case "Chunk": {
        this.#pending.get(message.requestId)?.onValues?.(message.values);
        this.#write({ _tag: "Ack", requestId: message.requestId });
        return;
      }
      case "Exit": {
        const pending = this.#pending.get(message.requestId);
        if (!pending) return;
        this.#pending.delete(message.requestId);
        if (message.exit._tag === "Success") pending.resolve(message.exit.value);
        else pending.reject(failureToError(message.exit.cause));
        return;
      }
      case "Defect":
      case "ClientProtocolError":
        this.#socket?.close(4000, `protocol error: ${JSON.stringify(message).slice(0, 200)}`);
        return;
    }
  }

  #onClose(reason: string): void {
    this.#socket = null;
    for (const pending of this.#pending.values()) pending.reject(new Error(`T3 RPC socket closed (${reason})`));
    this.#pending.clear();
    for (const listener of this.#closeListeners) listener(reason);
  }
}

function failureToError(cause: Extract<Exit, { _tag: "Failure" }>["cause"]): Error {
  const first = cause[0];
  if (first?._tag === "Fail" && first.error) return new RpcError(first.error._tag ?? "Fail", first.error.message ?? "request failed");
  return new RpcError(first?._tag ?? "Failure", JSON.stringify(first?.defect ?? cause).slice(0, 300));
}

function redact(url: string): string {
  return url.replace(/(wsTicket=)[^&]+/, "$1***");
}
