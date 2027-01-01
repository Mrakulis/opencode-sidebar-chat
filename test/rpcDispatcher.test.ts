import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { before, describe, it } from "node:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import { canonicalizeDirectory } from "../src/directory";
import type { RpcMethod } from "../src/protocol";

/**
 * Dispatcher-level tests for the host RPC surface that the webview and the
 * P0 rules depend on: permission reply validation, auto-accept state, plan
 * save path refusal and session-move directory canonicalization.
 *
 * `src/rpc.ts` imports `vscode`, so this file installs a tiny stub through the
 * CommonJS loader before importing it.
 */

class FakeEventEmitter<T> {
  private readonly listeners: Array<(value: T) => void> = [];
  readonly event = (listener: (value: T) => void): (() => void) => {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  };
  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose(): void {
    this.listeners.length = 0;
  }
}

const fakeVscode = {
  EventEmitter: FakeEventEmitter,
  Uri: {
    parse: (value: string) => ({ toString: () => value, fsPath: value }),
    file: (value: string) => ({ toString: () => value, fsPath: value }),
    joinPath: (base: { fsPath?: string }, ...parts: string[]) => ({
      fsPath: path.join(base.fsPath ?? "", ...parts),
    }),
  },
  workspace: {
    getConfiguration: () => ({
      get: <T>(_key: string, fallback: T): T => fallback,
      update: async () => undefined,
    }),
    registerTextDocumentContentProvider: () => ({ dispose: () => undefined }),
    workspaceFolders: [],
    onDidChangeConfiguration: () => ({ dispose: () => undefined }),
    getWorkspaceFolder: () => undefined,
    openTextDocument: async () => undefined,
  },
  window: {
    activeTextEditor: undefined,
    state: { focused: true },
    createOutputChannel: () => ({
      info: () => undefined,
      debug: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    withProgress: async (_options: unknown, task: () => Promise<unknown>) => task(),
  },
  env: {
    clipboard: { writeText: async () => undefined },
    openExternal: async () => true,
    asExternalUri: async (uri: unknown) => uri,
  },
  commands: { executeCommand: async () => undefined },
  ConfigurationTarget: { Global: 1 },
};

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
let createRpcDispatcher: typeof import("../src/rpc").createRpcDispatcher;

before(async () => {
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    if (request === "vscode") return fakeVscode;
    // The client's ./service subpath is only resolvable through the bundle's
    // exports mapping; controller imports it at module load.
    if (request === "@opencode/client/service") {
      return {
        Service: {
          headers: () => ({}),
          discover: async () => undefined,
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  ({ createRpcDispatcher } = await import("../src/rpc"));
});

const fakeLog = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function setup() {
  const calls: Array<{ kind: string; input: unknown }> = [];
  const client = {
    permission: {
      reply: async (input: unknown) => {
        calls.push({ kind: "permission.reply", input });
      },
    },
    session: {
      move: async (input: unknown) => {
        calls.push({ kind: "session.move", input });
      },
    },
  };
  const controller = {
    getClient: () => client,
    endpoint: undefined,
  };
  const dispatcher = createRpcDispatcher(
    controller as never,
    fakeLog as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  );
  return { dispatcher, calls };
}

describe("rpc dispatcher", () => {
  it("validates permission.reply and forwards a valid decision", async () => {
    const { dispatcher, calls } = setup();

    const invalid = await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "permission.reply",
      params: { sessionID: "s1", requestID: "p1", reply: "maybe" },
    });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? "", /must be once, always or reject/);
    assert.equal(calls.length, 0);

    const valid = await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "permission.reply",
      params: { sessionID: "s1", requestID: "p1", reply: "once", message: "ok" },
    });
    assert.equal(valid.ok, true);
    assert.deepEqual(calls, [
      {
        kind: "permission.reply",
        input: {
          sessionID: "s1",
          requestID: "p1",
          decision: "once",
          message: "ok",
        },
      },
    ]);
  });

  it("tracks the auto-accept session set and replaces it wholesale", async () => {
    const { dispatcher } = setup();

    const replace = await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "ui.autoAcceptSessions",
      params: { ids: ["ses_1", "ses_2", "", 42] },
    });
    assert.equal(replace.ok, true);
    assert.equal(dispatcher.isSessionAutoAccepted("ses_1"), true);
    assert.equal(dispatcher.isSessionAutoAccepted("ses_2"), true);
    assert.equal(dispatcher.isSessionAutoAccepted("ses_3"), false);

    await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "ui.autoAcceptSessions",
      params: { ids: ["ses_3"] },
    });
    assert.equal(dispatcher.isSessionAutoAccepted("ses_1"), false);
    assert.equal(dispatcher.isSessionAutoAccepted("ses_3"), true);
  });

  it("refuses a plan.save path that escapes the workspace", async () => {
    const { dispatcher } = setup();
    const refused = await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "plan.save",
      params: { path: path.join("..", "..", "escaped-plan.md"), content: "x" },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /plan\.save path escapes workspace/);
  });

  it("does not dispatch the removed secret and voice-instructions RPCs", async () => {
    const { dispatcher } = setup();
    for (const method of ["secrets.list", "secrets.set", "secrets.remove", "voice.speakReply"]) {
      const result = await dispatcher.handle({ type: "rpc", id: 1, method: method as RpcMethod });
      assert.equal(result.ok, false, method);
      assert.match(result.error ?? "", /Unknown rpc method/, method);
    }
  });

  it("confines host file reads/previews and prompts before opening outside roots", async () => {
    const { dispatcher } = setup();
    const outside = path.join(os.tmpdir(), `oc2-outside-${process.pid}-${Date.now()}.txt`);
    fs.writeFileSync(outside, "secret");
    try {
      const read = await dispatcher.handle({
        type: "rpc",
        id: 1,
        method: "file.read",
        params: { path: outside },
      });
      assert.equal(read.ok, false);
      assert.match(read.error ?? "", /outside the workspace/);

      const preview = await dispatcher.handle({
        type: "rpc",
        id: 2,
        method: "attachment.preview",
        params: { uri: outside },
      });
      assert.equal(preview.ok, true);
      assert.deepEqual(preview.result, {
        kind: "none",
        reason: "outside-workspace",
        path: outside,
      });

      // The stub's modal answer is undefined (cancel), so the open is refused.
      const open = await dispatcher.handle({
        type: "rpc",
        id: 3,
        method: "file.open",
        params: { path: outside },
      });
      assert.equal(open.ok, false);
      assert.match(open.error ?? "", /cancelled/);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it("canonicalizes the directory on session.move", async () => {
    const { dispatcher, calls } = setup();
    const input = process.platform === "win32" ? "e:\\projects\\demo" : "/tmp/demo/../demo";
    const result = await dispatcher.handle({
      type: "rpc",
      id: 1,
      method: "session.move",
      params: { sessionID: "ses_1", directory: input },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      {
        kind: "session.move",
        input: { sessionID: "ses_1", directory: canonicalizeDirectory(input) },
      },
    ]);
  });
});
