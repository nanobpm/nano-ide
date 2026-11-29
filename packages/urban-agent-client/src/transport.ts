/**
 * The transport seam. The client is written against a minimal, injectable
 * transport so it can be exercised without a live hub (hub-down tolerance is a
 * first-class, unit-tested property) and so a host can supply any framing
 * (a real WebSocket, an in-process pipe, a test double).
 *
 * A transport carries WHOLE encoded frames as binary messages — one
 * {@link Uint8Array} in, one {@link Uint8Array} out. It never interprets the
 * bytes; the client owns encode/decode via the S0 codec.
 */

export interface TransportHooks {
  /** The channel is open and ready to send. */
  onOpen(): void;
  /** One binary frame arrived from the hub. */
  onFrame(bytes: Uint8Array): void;
  /** The channel closed (cleanly or otherwise). */
  onClose(info: TransportCloseInfo): void;
  /** A transport-level error occurred. Non-fatal on its own; a close follows. */
  onError(error: Error): void;
}

export interface TransportCloseInfo {
  readonly code?: number;
  readonly reason?: string;
  /** True when the close was requested by the client (a deregister / shutdown). */
  readonly local?: boolean;
}

export interface Transport {
  /**
   * Send one encoded frame. Implementations MUST throw synchronously if the
   * channel is not open, so the client can re-buffer the frame and stop
   * draining until the next reconnect.
   */
  send(bytes: Uint8Array): void;
  /** Close the channel. Idempotent. */
  close(code?: number, reason?: string): void;
}

/**
 * Builds a transport for a URL, wiring the hub's events into `hooks`. Called
 * once per connection attempt (a reconnect calls it again).
 */
export type TransportFactory = (url: string, hooks: TransportHooks) => Transport;

/** Request headers for the WebSocket upgrade (e.g. `{ Authorization: "Basic …" }`). */
export type TransportHeaders = Readonly<Record<string, string>>;

/**
 * Supplies upgrade headers. Called once per connection attempt — so a
 * reconnect re-resolves them, letting an OAuth token refresh between attempts.
 */
export type TransportHeadersProvider = () => TransportHeaders | Promise<TransportHeaders>;

export interface WebsocketTransportOptions {
  /**
   * Headers sent on the WebSocket upgrade request — typically the engine's
   * `Authorization` (Basic or Bearer). Without them, an engine/console behind
   * auth rejects the upgrade with 401. Pass a static record, or a provider
   * that is re-invoked on every (re)connect.
   */
  readonly headers?: TransportHeaders | TransportHeadersProvider;
}

/**
 * Builds the default transport: a binary WebSocket over the app's bound port.
 * Each agentic frame is one WebSocket binary message. Incoming messages are
 * normalised to {@link Uint8Array} regardless of whether the runtime delivers
 * an `ArrayBuffer`, a typed array, or a Node `Buffer`.
 *
 * Uses the global `WebSocket` (Node >= 22 provides one, backed by undici, which
 * accepts `new WebSocket(url, { headers })`). A host on an older runtime, or
 * one that wants a different framing, passes its own {@link TransportFactory}
 * to `connectAgenticChannel`.
 */
export function createWebsocketTransport(options: WebsocketTransportOptions = {}): TransportFactory {
  const { headers } = options;
  return (url, hooks) => {
    if (typeof WebSocket !== "function") {
      throw new Error(
        "No global WebSocket is available. Run on Node >= 22.6 (which provides a global WebSocket) " +
          "or pass a custom `transport` factory to connectAgenticChannel().",
      );
    }

    let socket: WebSocket | undefined;
    let localClose = false;

    const open = (resolved: TransportHeaders | undefined): void => {
      // The DOM lib types only declare the `protocols` second argument; Node's
      // undici WebSocket also accepts `{ headers }`. Reflect.construct keeps
      // this honest without an `as` cast.
      const s: WebSocket =
        resolved === undefined
          ? new WebSocket(url)
          : Reflect.construct(WebSocket, [url, { headers: resolved }]);
      socket = s;
      s.binaryType = "arraybuffer";
      // Node 22's undici WebSocket fires `error` but never `close` after a
      // refused upgrade (e.g. 401). Report the close once ourselves when the
      // socket errors before opening, and ignore any later duplicate close.
      let opened = false;
      let closeReported = false;
      s.addEventListener("open", () => {
        opened = true;
        hooks.onOpen();
      });
      s.addEventListener("message", (event) => deliverIncoming(event.data, hooks));
      s.addEventListener("error", (event) => {
        // Preserve the underlying error event as the cause so callers (tests,
        // operational logs) can inspect the transport-level failure rather than
        // only seeing a generic message.
        hooks.onError(new Error("agentic channel transport error", { cause: event }));
        if (!opened && !closeReported) {
          closeReported = true;
          hooks.onClose({ reason: "connect failed", local: localClose });
        }
      });
      s.addEventListener("close", (event) => {
        if (closeReported) return;
        closeReported = true;
        hooks.onClose({ code: event.code, reason: event.reason, local: localClose });
      });
    };

    if (typeof headers === "function") {
      // Re-resolved per connection attempt. Open once resolved, unless the
      // caller closed the transport in the meantime.
      Promise.resolve()
        .then(headers)
        .then(
          (resolved) => {
            if (localClose) {
              hooks.onClose({ reason: "closed before connect", local: true });
              return;
            }
            try {
              open(resolved);
            } catch (error: unknown) {
              // Asynchronous path: nobody can catch a throw here, so surface a
              // constructor failure (e.g. an invalid URL) through the hooks
              // rather than as an unhandled rejection.
              hooks.onError(new Error("agentic channel failed to open", { cause: error }));
              hooks.onClose({ reason: "connect failed", local: localClose });
            }
          },
          (error: unknown) => {
            hooks.onError(new Error("agentic channel header provider failed", { cause: error }));
            hooks.onClose({ reason: "header provider failed", local: localClose });
          },
        );
    } else {
      open(headers);
    }

    return {
      send(bytes: Uint8Array): void {
        if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
          throw new Error("agentic channel is not open");
        }
        socket.send(bytes);
      },
      close(code?: number, reason?: string): void {
        localClose = true;
        socket?.close(code, reason);
      },
    };
  };
}

/** The default transport with no upgrade headers. See {@link createWebsocketTransport}. */
export const websocketTransport: TransportFactory = createWebsocketTransport();

/**
 * Route one inbound transport message: a binary frame goes to `onFrame`; a
 * non-binary message (a protocol violation under the "one binary frame per
 * message" contract) is surfaced via `onError` rather than silently dropped, so
 * the client never hangs seeing no frames yet no error. This is the single
 * source of truth for the transport's message-dispatch branch.
 */
export function deliverIncoming(data: unknown, hooks: Pick<TransportHooks, "onFrame" | "onError">): void {
  const bytes = normaliseIncoming(data);
  if (bytes !== undefined) {
    hooks.onFrame(bytes);
    return;
  }
  hooks.onError(new Error("agentic channel received a non-binary message; expected one binary frame per message"));
}

/** Normalise a WebSocket message payload to bytes, or `undefined` if it is text. */
export function normaliseIncoming(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return undefined;
}
