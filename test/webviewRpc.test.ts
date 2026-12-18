import "./domEnv";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

/**
 * The webview RPC bridge itself: id matching, ok/error settlement and timeout
 * cleanup. Every other component test stubs `rpc.call`, so this is the one
 * place the real pending map is exercised.
 */

let posted: Array<Record<string, unknown>> = [];
let rpc: typeof import("../webview-src/lib/rpc").rpc;

before(async () => {
  (globalThis as unknown as Record<string, unknown>).acquireVsCodeApi = () => ({
    postMessage: (message: Record<string, unknown>) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  ({ rpc } = await import("../webview-src/lib/rpc"));
});

function reply(id: unknown, ok: boolean, payload: { result?: unknown; error?: string }): void {
  window.dispatchEvent(
    new MessageEvent("message", { data: { type: "rpcResult", id, ok, ...payload } }),
  );
}

describe("webview rpc client", () => {
  it("resolves the matching request id", async () => {
    posted = [];
    const pending = rpc.call("models.list");
    assert.equal(posted.length, 1);
    const id = posted[0]?.id;
    assert.equal(typeof id, "number");
    reply(id, true, { result: [{ id: "m1" }] });
    assert.deepEqual(await pending, [{ id: "m1" }]);
  });

  it("rejects with the host error message", async () => {
    posted = [];
    const pending = rpc.call("session.move", { sessionID: "s", directory: "/x" });
    reply(posted[0]?.id, false, { error: "boom" });
    await assert.rejects(pending, /boom/);
  });

  it("rejects on timeout and removes the pending entry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    posted = [];
    const pending = rpc.call("models.list");
    const id = posted[0]?.id;
    assert.equal(typeof id, "number");
    t.mock.timers.tick(30_000);
    await assert.rejects(pending, /models\.list timed out/);
    // A late result for the timed-out id must be ignored (no throw, no state).
    reply(id, true, { result: "late" });
    const next = rpc.call("models.list");
    assert.notEqual(posted.at(-1)?.id, id);
    reply(posted.at(-1)?.id, true, { result: "fresh" });
    assert.equal(await next, "fresh");
  });
});
