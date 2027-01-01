import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  coerceSocketData,
  parseCursor,
  parsePtyRoute,
  PtyChannelRegistry,
  PTY_BUFFER_BYTES,
  type PtyChannelDeps,
} from "../src/ptyChannel";
import type { PtySocket } from "../src/ptyBridge";

describe("parsePtyRoute", () => {
  it("recognises the two terminal routes", () => {
    assert.deepEqual(parsePtyRoute("/opencode2/pty/pty_1/stream"), {
      ptyID: "pty_1",
      action: "stream",
    });
    assert.deepEqual(parsePtyRoute("/opencode2/pty/pty_1/input"), {
      ptyID: "pty_1",
      action: "input",
    });
  });
  it("decodes the id, since ids are interpolated into a URL", () => {
    assert.deepEqual(parsePtyRoute("/opencode2/pty/a%2Fb/stream"), {
      ptyID: "a/b",
      action: "stream",
    });
  });
  it("ignores everything else, including malformed encodings", () => {
    assert.equal(parsePtyRoute("/opencode2/health"), undefined);
    assert.equal(parsePtyRoute("/opencode2/pty"), undefined);
    assert.equal(parsePtyRoute("/opencode2/pty/pty_1"), undefined);
    assert.equal(parsePtyRoute("/opencode2/pty/pty_1/resize"), undefined);
    assert.equal(parsePtyRoute("/opencode2/pty//stream"), undefined);
    assert.equal(parsePtyRoute("/opencode2/pty/%zz/stream"), undefined);
    assert.equal(parsePtyRoute("/api/pty/pty_1/connect"), undefined);
  });
});

describe("parseCursor", () => {
  it("reads a non-negative offset", () => {
    assert.equal(parseCursor("0"), 0);
    assert.equal(parseCursor("1234"), 1234);
    assert.equal(parseCursor("12.9"), 12);
  });
  it("treats absent, blank and nonsense as 'from the tail'", () => {
    assert.equal(parseCursor(undefined), undefined);
    assert.equal(parseCursor(null), undefined);
    assert.equal(parseCursor(""), undefined);
    assert.equal(parseCursor("  "), undefined);
    assert.equal(parseCursor("-1"), undefined);
    assert.equal(parseCursor("abc"), undefined);
    assert.equal(parseCursor("Infinity"), undefined);
  });
});

describe("coerceSocketData", () => {
  it("keeps bytes as bytes", () => {
    assert.deepEqual(coerceSocketData("hi"), Buffer.from("hi"));
    assert.deepEqual(coerceSocketData(new Uint8Array([1, 2])), Buffer.from([1, 2]));
    assert.deepEqual(coerceSocketData(new Uint8Array([65, 66]).buffer), Buffer.from("AB"));
  });
  it("ignores frames it cannot read", () => {
    assert.equal(coerceSocketData(42), undefined);
    assert.equal(coerceSocketData(undefined), undefined);
    assert.equal(coerceSocketData({ data: "x" }), undefined);
  });
});

interface FakeSocket extends PtySocket {
  sent: Uint8Array[];
  closed: boolean;
}

function makeRegistry(
  over: {
    endpoint?: { url: string; headers?: Record<string, string> } | undefined;
    bufferBytes?: number;
    idleMs?: number;
    maxChannels?: number;
    maxChannelsPerClient?: number;
  } = {},
) {
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  let now = 1_000;
  const deps: PtyChannelDeps = {
    openSocket: (_url, _headers) => {
      const socket: FakeSocket = {
        sent: [],
        closed: false,
        send(d) {
          socket.sent.push(typeof d === "string" ? Buffer.from(d) : d);
        },
        close() {
          socket.closed = true;
        },
      };
      sockets.push(socket);
      return socket;
    },
    endpoint: async () => over.endpoint,
    bufferBytes: over.bufferBytes ?? PTY_BUFFER_BYTES,
    idleMs: over.idleMs ?? 1_000,
    ...(over.maxChannels !== undefined ? { maxChannels: over.maxChannels } : {}),
    ...(over.maxChannelsPerClient !== undefined
      ? { maxChannelsPerClient: over.maxChannelsPerClient }
      : {}),
    reapIntervalMs: 0,
    // Injected clock, so no test ever waits for the reaper's timer.
    now: () => now,
    log: (message) => logs.push(message),
  };
  const registry = new PtyChannelRegistry(deps);
  return {
    registry,
    sockets,
    logs,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/**
 * The socket is opened after the endpoint lookup resolves, so tests must let a
 * macrotask pass before the fake exists.
 */
async function waitForSocket(sockets: FakeSocket[], index: number): Promise<FakeSocket> {
  for (let i = 0; i < 50; i++) {
    const socket = sockets[index];
    if (socket) return socket;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`socket ${index} was never opened`);
}

async function attachAndOpen(
  registry: PtyChannelRegistry,
  sockets: FakeSocket[],
  id = "pty_1",
  index = 0,
): Promise<{ socket: FakeSocket; result: { ok: boolean; error?: string } }> {
  const pending = registry.attach(id);
  const socket = await waitForSocket(sockets, index);
  socket.onopen?.();
  const result = await pending;
  return { socket, result };
}

const endpoint = { url: "http://127.0.0.1:4096", headers: { authorization: "Basic x" } };

describe("PtyChannelRegistry", () => {
  it("caps channels per client as well as globally", async () => {
    const { registry, sockets } = makeRegistry({
      endpoint,
      maxChannels: 2,
      maxChannelsPerClient: 1,
    });
    const first = registry.attach("pty_1", "client-a");
    const firstSocket = await waitForSocket(sockets, 0);
    firstSocket.onopen?.();
    assert.deepEqual(await first, { ok: true });

    assert.deepEqual(await registry.attach("pty_2", "client-a"), {
      ok: false,
      error: "too many terminal channels for this client",
    });

    const second = registry.attach("pty_3", "client-b");
    const secondSocket = await waitForSocket(sockets, 1);
    secondSocket.onopen?.();
    assert.deepEqual(await second, { ok: true });

    assert.deepEqual(await registry.attach("pty_4", "client-c"), {
      ok: false,
      error: "too many terminal channels",
    });
  });

  it("attaches a socket and refuses when no service is running", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const { result } = await attachAndOpen(registry, sockets);
    assert.deepEqual(result, { ok: true });
    assert.equal(registry.activeCount, 1);

    const none = makeRegistry({ endpoint: undefined });
    assert.deepEqual(await none.registry.attach("pty_1"), {
      ok: false,
      error: "no local OpenCode service available",
    });
    assert.equal(none.sockets.length, 0);
    assert.equal(none.registry.activeCount, 0);
  });

  it("reuses the socket for a second attach", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    await attachAndOpen(registry, sockets);
    assert.deepEqual(await registry.attach("pty_1"), { ok: true });
    assert.equal(sockets.length, 1);
  });

  it("shares one in-flight attach between concurrent callers", async () => {
    const sockets: FakeSocket[] = [];
    let resolveEndpoint: (value: { url: string } | undefined) => void = () => undefined;
    const endpointPromise = new Promise<{ url: string } | undefined>((resolve) => {
      resolveEndpoint = resolve;
    });
    const registry = new PtyChannelRegistry({
      openSocket: () => {
        const socket: FakeSocket = {
          sent: [],
          closed: false,
          send() {},
          close() {},
        };
        sockets.push(socket);
        return socket;
      },
      endpoint: () => endpointPromise,
      bufferBytes: PTY_BUFFER_BYTES,
      idleMs: 1_000,
      reapIntervalMs: 0,
    });
    const first = registry.attach("pty_1");
    const second = registry.attach("pty_1");
    resolveEndpoint({ url: "http://127.0.0.1:4096" });
    const socket = await waitForSocket(sockets, 0);
    socket.onopen?.();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }]);
    assert.equal(sockets.length, 1);
  });

  it("serves output from the retained tail and from a cursor", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const { socket } = await attachAndOpen(registry, sockets);

    socket.onmessage?.({ data: "tick 1\n" });
    const fresh = registry.read("pty_1");
    assert.equal(fresh.data.toString(), "tick 1\n");
    assert.equal(fresh.from, 0);
    assert.equal(fresh.to, 7);
    assert.equal(fresh.dropped, 0);
    assert.equal(fresh.closed, false);

    socket.onmessage?.({ data: "tick 2\n" });
    const resumed = registry.read("pty_1", fresh.to);
    assert.equal(resumed.data.toString(), "tick 2\n");
    assert.equal(resumed.from, 7);
    assert.equal(resumed.to, 14);
    // Nothing new since the last read: an empty read is how a stream idles.
    const idle = registry.read("pty_1", resumed.to);
    assert.equal(idle.data.length, 0);
    assert.equal(idle.from, 14);
  });

  it("reports bytes that fell off the front of the buffer", async () => {
    const { registry, sockets } = makeRegistry({ endpoint, bufferBytes: 8 });
    const { socket } = await attachAndOpen(registry, sockets);
    socket.onmessage?.({ data: "12345678" });
    socket.onmessage?.({ data: "abcdefgh" });

    const tail = registry.read("pty_1");
    assert.equal(tail.data.toString(), "abcdefgh");
    assert.equal(tail.from, 8);
    assert.equal(tail.dropped, 0);

    const stale = registry.read("pty_1", 0);
    assert.equal(stale.data.toString(), "abcdefgh");
    assert.equal(stale.from, 8);
    assert.equal(stale.dropped, 8);

    const middle = registry.read("pty_1", 10);
    assert.equal(middle.data.toString(), "cdefgh");
    assert.equal(middle.dropped, 0);
  });

  it("keeps the tail readable, and says so, after the socket dies", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const { socket } = await attachAndOpen(registry, sockets);
    socket.onmessage?.({ data: "bye\n" });
    socket.onclose?.({ code: 1006 });

    const after = registry.read("pty_1", 0);
    assert.equal(after.data.toString(), "bye\n");
    assert.equal(after.closed, true);

    // The pty outlives the socket in the daemon, so a re-attach is normal: the
    // buffer continues and the next read admits there may be a gap.
    await attachAndOpen(registry, sockets, "pty_1", 1);
    const resumed = registry.read("pty_1", 4);
    assert.equal(resumed.closed, false);
    assert.equal(resumed.reconnected, true);
    // The flag is one-shot: a stream reports it, the next read does not.
    assert.equal(registry.read("pty_1", 4).reconnected, false);
  });

  it("reports a socket that closes before it opened", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const pending = registry.attach("pty_1");
    const socket = await waitForSocket(sockets, 0);
    socket.onclose?.({ code: 1006 });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /closed before it opened/);
    assert.equal(registry.activeCount, 0);
  });

  it("writes keystrokes, attaching on demand", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const writing = registry.write("pty_1", Buffer.from("ls\n"));
    const socket = await waitForSocket(sockets, 0);
    socket.onopen?.();
    assert.equal(await writing, true);
    assert.equal(Buffer.from(socket.sent[0] ?? []).toString(), "ls\n");

    // Bytes survive the trip, which is why input is not JSON.
    await registry.write("pty_1", Buffer.from([0, 27, 255]));
    assert.deepEqual([...(socket.sent[1] ?? [])], [0, 27, 255]);
  });

  it("refuses to write when nothing is attached and no service answers", async () => {
    const { registry } = makeRegistry({ endpoint: undefined });
    assert.equal(await registry.write("pty_1", Buffer.from("x")), false);
    assert.equal(await registry.write("pty_1", Buffer.alloc(0)), true);
  });

  it("reports an unwritable socket instead of throwing", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    const { socket } = await attachAndOpen(registry, sockets);
    socket.send = () => {
      throw new Error("socket is closing");
    };
    assert.equal(await registry.write("pty_1", Buffer.from("x")), false);
  });

  it("reaps an idle channel but not one with a reader", async () => {
    const { registry, sockets, advance } = makeRegistry({ endpoint, idleMs: 1_000 });
    await attachAndOpen(registry, sockets);

    const release = registry.addReader("pty_1");
    advance(5_000);
    registry.sweep();
    assert.equal(registry.activeCount, 1, "a live reader keeps the channel");

    release();
    advance(5_000);
    registry.sweep();
    assert.equal(registry.activeCount, 0);
    assert.equal(sockets[0]?.closed, true);
  });

  it("closes one channel, or all of them", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    await attachAndOpen(registry, sockets, "pty_1", 0);
    await attachAndOpen(registry, sockets, "pty_2", 1);
    assert.equal(registry.activeCount, 2);
    registry.close("pty_1");
    assert.equal(sockets[0]?.closed, true);
    assert.equal(sockets[1]?.closed, false);
    assert.equal(registry.activeCount, 1);

    registry.closeAll();
    assert.equal(sockets[1]?.closed, true);
    assert.equal(registry.activeCount, 0);
    // A closed registry serves nothing rather than pretending to be attached.
    const read = registry.read("pty_1");
    assert.equal(read.closed, true);
    assert.equal(read.data.length, 0);
  });

  it("exposes attached channels for diagnostics", async () => {
    const { registry, sockets } = makeRegistry({ endpoint });
    assert.equal(registry.has("pty_1"), false);
    await attachAndOpen(registry, sockets);
    assert.equal(registry.has("pty_1"), true);
    assert.deepEqual(registry.stats(), [{ id: "pty_1", readers: 0, closed: false }]);
    const release = registry.addReader("pty_1");
    assert.equal(registry.stats()[0]?.readers, 1);
    release();
    release(); // releasing twice must not go negative
    assert.equal(registry.stats()[0]?.readers, 0);
  });
});
