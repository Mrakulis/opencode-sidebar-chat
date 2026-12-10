import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  MAX_RPC_TIMEOUT_MS,
  timeoutForMethod,
} from "../webview-src/lib/rpcTimeouts";

describe("timeoutForMethod", () => {
  it("keeps the tight default for ordinary calls", () => {
    assert.equal(timeoutForMethod("session.prompt"), DEFAULT_RPC_TIMEOUT_MS);
    assert.equal(timeoutForMethod("models.list"), DEFAULT_RPC_TIMEOUT_MS);
    assert.equal(timeoutForMethod("session.compact"), DEFAULT_RPC_TIMEOUT_MS);
  });

  it("gives the known-slow calls a longer ceiling", () => {
    for (const method of [
      "btw.ask",
      "prompt.interrupt",
      "session.export",
      "session.import",
      "inbox.replace",
      "worktree.create",
      "mcp.connect",
      "attachment.preview",
    ]) {
      assert.ok(
        timeoutForMethod(method) > DEFAULT_RPC_TIMEOUT_MS,
        `${method} should exceed the default`,
      );
    }
  });

  it("never returns an unbounded value", () => {
    for (const method of [
      "btw.ask",
      "prompt.interrupt",
      "session.export",
      "inbox.replace",
      "mcp.connect",
    ]) {
      const timeout = timeoutForMethod(method);
      assert.ok(Number.isFinite(timeout) && timeout > 0);
      assert.ok(timeout <= MAX_RPC_TIMEOUT_MS);
    }
  });
});
