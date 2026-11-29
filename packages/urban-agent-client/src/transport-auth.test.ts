import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { test } from "node:test";
import { AgenticClient } from "./client.ts";
import { createWebsocketTransport, websocketTransport } from "./transport.ts";
import type { TransportCloseInfo, TransportFactory } from "./transport.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const EXPECTED_AUTH = "Basic dXNlcjpwYXNz";

/**
 * A stub engine endpoint that rejects the WebSocket upgrade with 401 unless
 * the request carries the expected `Authorization`, and completes the
 * handshake (101) when it does. Records every upgrade's Authorization header.
 */
async function startAuthStub(): Promise<{
  url: string;
  seen: (string | undefined)[];
  drop: () => void;
  stop: () => Promise<void>;
}> {
  const seen: (string | undefined)[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    const auth = req.headers.authorization;
    seen.push(auth);
    if (auth !== EXPECTED_AUTH) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const key = String(req.headers["sec-websocket-key"]);
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address: AddressInfo | string | null = server.address();
  assert.ok(address !== null && typeof address === "object");
  const { port } = address;
  return {
    url: `ws://127.0.0.1:${port}/console/app-view/Workforce/agentic`,
    seen,
    drop: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    stop: () =>
      new Promise<void>((resolve) => {
        // Upgraded sockets are detached from the HTTP server; destroy them explicitly.
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Connects once; resolves "open" on 101, or "closed" if the upgrade is refused. */
function attempt(factory: TransportFactory, url: string): Promise<"open" | "closed"> {
  return new Promise((resolve) => {
    let opened = false;
    const transport = factory(url, {
      onOpen: () => {
        opened = true;
        transport.close();
        resolve("open");
      },
      onFrame: () => {},
      onError: () => {},
      onClose: (_info: TransportCloseInfo) => {
        if (!opened) resolve("closed");
      },
    });
  });
}

test("the upgrade is refused (401) without Authorization and accepted (101) with static headers", { timeout: 10_000 }, async () => {
  const stub = await startAuthStub();
  try {
    assert.equal(await attempt(websocketTransport, stub.url), "closed");
    assert.ok(stub.seen.length > 0);
    assert.ok(stub.seen.every((auth) => auth === undefined));
    const before = stub.seen.length;

    const authed = createWebsocketTransport({ headers: { Authorization: EXPECTED_AUTH } });
    assert.equal(await attempt(authed, stub.url), "open");
    assert.deepEqual(stub.seen.slice(before), [EXPECTED_AUTH]);
  } finally {
    await stub.stop();
  }
});

test("a header provider is re-resolved on every (re)connect attempt", { timeout: 10_000 }, async () => {
  const stub = await startAuthStub();
  try {
    let calls = 0;
    // First attempt carries a stale token (401); the reconnect gets a fresh one (101).
    const factory = createWebsocketTransport({
      headers: async () => {
        calls += 1;
        return { Authorization: calls === 1 ? "Bearer stale" : EXPECTED_AUTH };
      },
    });
    assert.equal(await attempt(factory, stub.url), "closed");
    assert.equal(await attempt(factory, stub.url), "open");
    assert.equal(calls, 2);
    // (undici may retry a refused upgrade, so the stale token can appear more than once.)
    assert.ok(stub.seen.includes("Bearer stale"));
    assert.equal(stub.seen.at(-1), EXPECTED_AUTH);
  } finally {
    await stub.stop();
  }
});

test("a failing header provider reports an error and a close instead of throwing", { timeout: 10_000 }, async () => {
  const errors: Error[] = [];
  const closed = await new Promise<TransportCloseInfo>((resolve) => {
    createWebsocketTransport({
      headers: () => {
        throw new Error("token refresh failed");
      },
    })("ws://127.0.0.1:1/never", {
      onOpen: () => {},
      onFrame: () => {},
      onError: (e) => errors.push(e),
      onClose: resolve,
    });
  });
  assert.equal(closed.reason, "header provider failed");
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /header provider failed/);
});

test("a socket constructor throw after an async header provider reports an error and a close", { timeout: 10_000 }, async () => {
  const errors: Error[] = [];
  const closed = await new Promise<TransportCloseInfo>((resolve) => {
    createWebsocketTransport({ headers: async () => ({ authorization: "Bearer x" }) })("http://[bad", {
      onOpen: () => {},
      onFrame: () => {},
      onError: (e) => errors.push(e),
      onClose: resolve,
    });
  });
  assert.equal(closed.reason, "connect failed");
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /failed to open/);
});

test("AgenticClient forwards options.headers to the default transport and re-invokes the provider on auto-reconnect", { timeout: 10_000 }, async () => {
  const stub = await startAuthStub();
  let calls = 0;
  const client = new AgenticClient({
    url: stub.url,
    headers: () => {
      calls += 1;
      return { Authorization: EXPECTED_AUTH };
    },
    schedule: (fn) => setImmediate(fn),
  });
  try {
    let opens = 0;
    const reopened = new Promise<void>((resolve) => {
      client.onOpen(() => {
        opens += 1;
        if (opens === 1) stub.drop();
        if (opens === 2) resolve();
      });
    });
    client.connect();
    await reopened;
    assert.equal(calls, 2);
    assert.deepEqual(stub.seen, [EXPECTED_AUTH, EXPECTED_AUTH]);
  } finally {
    client.close();
    await stub.stop();
  }
});

test("AgenticClient with a custom transport never invokes the header provider", { timeout: 10_000 }, () => {
  let calls = 0;
  let factoryCalls = 0;
  const transport: TransportFactory = () => {
    factoryCalls += 1;
    return { send: () => {}, close: () => {} };
  };
  const client = new AgenticClient({
    url: "ws://unused",
    transport,
    headers: () => {
      calls += 1;
      return { Authorization: EXPECTED_AUTH };
    },
    reconnect: { enabled: false },
  });
  client.connect();
  client.close();
  assert.equal(factoryCalls, 1);
  assert.equal(calls, 0);
});
