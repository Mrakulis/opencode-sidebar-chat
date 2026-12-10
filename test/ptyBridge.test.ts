import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PtyBridge, encodeSocketData, ptySocketUrl, type PtySocket } from "../src/ptyBridge";

describe("ptySocketUrl", () => {
  it("maps http to ws and keeps the path", () => {
    assert.equal(
      ptySocketUrl("http://127.0.0.1:4096", "pty_1"),
      "ws://127.0.0.1:4096/api/pty/pty_1/connect",
    );
  });
  it("maps https to wss and tolerates a trailing slash", () => {
    assert.equal(
      ptySocketUrl("https://host:8443/", "pty_2"),
      "wss://host:8443/api/pty/pty_2/connect",
    );
  });
  it("encodes ids instead of interpolating them raw", () => {
    assert.match(ptySocketUrl("http://h", "a/b c") ?? "", /a%2Fb%20c/);
  });
  it("keeps a reverse-proxy path prefix", () => {
    // A leading slash would resolve against the origin and drop the prefix.
    assert.equal(
      ptySocketUrl("https://host/opencode/", "pty_1"),
      "wss://host/opencode/api/pty/pty_1/connect",
    );
  });
  it("keeps a prefix given without a trailing slash", () => {
    assert.equal(
      ptySocketUrl("https://host/opencode", "pty_1"),
      "wss://host/opencode/api/pty/pty_1/connect",
    );
  });
  it("returns undefined for a base URL that cannot be parsed", () => {
    assert.equal(ptySocketUrl("not a url", "pty_1"), undefined);
  });
});

describe("encodeSocketData", () => {
  it("passes text through untouched", () => {
    assert.equal(encodeSocketData("hello"), "hello");
    assert.equal(encodeSocketData("\u001b[2J"), "\u001b[2J");
  });
  it("marks and base64-encodes binary frames", () => {
    const bytes = new Uint8Array([0, 1, 2, 250]);
    const encoded = encodeSocketData(bytes);
    assert.equal(encoded, `\u0000b64:${Buffer.from(bytes).toString("base64")}`);
    assert.equal(encoded?.slice(0, 5), "\u0000b64:");
  });
  it("handles ArrayBuffer and ignores anything else", () => {
    const buf = new Uint8Array([65, 66]).buffer;
    assert.equal(encodeSocketData(buf), `\u0000b64:${Buffer.from("AB").toString("base64")}`);
    assert.equal(encodeSocketData(42), undefined);
    assert.equal(encodeSocketData(undefined), undefined);
  });
});

interface FakeSocket extends PtySocket {
  sent: Array<string | Uint8Array>;
  closed: boolean;
}

function makeBridge(over: { endpoint?: { url: string; headers?: Record<string, string> } } = {}) {
  const data: Array<[string, string]> = [];
  const exits: Array<[string, number | undefined]> = [];
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const bridge = new PtyBridge({
    openSocket: (_url, _headers) => {
      const socket: FakeSocket = {
        sent: [],
        closed: false,
        send(d) {
          socket.sent.push(d);
        },
        close() {
          socket.closed = true;
        },
      };
      sockets.push(socket);
      return socket;
    },
    endpoint: () => over.endpoint,
    onData: (id, d) => data.push([id, d]),
    onExit: (id, code) => exits.push([id, code]),
    log: (m) => logs.push(m),
  });
  return { bridge, sockets, data, exits, logs };
}

describe("PtyBridge", () => {
  const endpoint = { url: "http://127.0.0.1:4096", headers: { authorization: "Basic x" } };

  it("opens a socket, forwards output and reports closure", async () => {
    const { bridge, sockets, data, exits } = makeBridge({ endpoint });
    const pending = bridge.connect("pty_1");
    const socket = sockets[0]!;
    socket.onopen?.();
    assert.deepEqual(await pending, { ok: true });
    assert.deepEqual(bridge.connectedIDs, ["pty_1"]);

    socket.onmessage?.({ data: "screen text" });
    assert.deepEqual(data, [["pty_1", "screen text"]]);

    socket.onclose?.({ code: 1000 });
    assert.deepEqual(exits, [["pty_1", 1000]]);
    assert.deepEqual(bridge.connectedIDs, []);
  });

  it("reuses an existing socket for the same pty", async () => {
    const { bridge, sockets } = makeBridge({ endpoint });
    const first = bridge.connect("pty_1");
    sockets[0]!.onopen?.();
    await first;
    assert.deepEqual(await bridge.connect("pty_1"), { ok: true });
    assert.equal(sockets.length, 1);
  });

  it("refuses to connect without a service endpoint", async () => {
    const { bridge, sockets } = makeBridge();
    assert.deepEqual(await bridge.connect("pty_1"), {
      ok: false,
      error: "not connected to an OpenCode service",
    });
    assert.equal(sockets.length, 0);
  });

  it("reports a socket that closes before it opened", async () => {
    const { bridge, sockets } = makeBridge({ endpoint });
    const pending = bridge.connect("pty_1");
    sockets[0]!.onclose?.({ code: 1006 });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /closed before it opened/);
  });

  it("sends input only while a socket is live", async () => {
    const { bridge, sockets } = makeBridge({ endpoint });
    assert.equal(bridge.send("pty_1", "x"), false);

    const pending = bridge.connect("pty_1");
    sockets[0]!.onopen?.();
    await pending;
    assert.equal(bridge.send("pty_1", "ls\n"), true);
    assert.deepEqual(sockets[0]!.sent, ["ls\n"]);
    assert.equal(bridge.send("pty_1", ""), false);
    assert.equal(bridge.send("pty_other", "x"), false);
  });

  it("closes one socket or all of them", async () => {
    const { bridge, sockets } = makeBridge({ endpoint });
    for (const id of ["pty_1", "pty_2"]) {
      const pending = bridge.connect(id);
      sockets[sockets.length - 1]!.onopen?.();
      await pending;
    }
    bridge.close("pty_1");
    assert.equal(sockets[0]!.closed, true);
    assert.equal(sockets[1]!.closed, false);
    bridge.close();
    assert.equal(sockets[1]!.closed, true);
    assert.deepEqual(bridge.connectedIDs, []);
  });
});
