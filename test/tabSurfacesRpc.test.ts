import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { RpcMethod } from "../src/protocol";

/** Real `rpc.ts` imports `vscode`; install the same tiny stub other host tests use. */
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

type AuxCall = { name: string; params: Record<string, unknown> };

function setup(aux?: {
  openBtw(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
  openSideThread(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
  focusMain(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
}) {
  const calls: AuxCall[] = [];
  const auxHandles = aux ?? {
    openBtw: async (params: Record<string, unknown>) => {
      calls.push({ name: "openBtw", params });
      return { ok: true };
    },
    openSideThread: async (params: Record<string, unknown>) => {
      calls.push({ name: "openSideThread", params });
      return { ok: true };
    },
    focusMain: async (params: Record<string, unknown>) => {
      calls.push({ name: "focusMain", params });
      return { ok: true };
    },
  };
  const client = { permission: {}, session: {} };
  const controller = {
    getClient: () => client,
    endpoint: { url: "http://127.0.0.1:4096/", headers: {} },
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
    auxHandles,
  );
  return { dispatcher, calls };
}

function callRpc(method: RpcMethod, params: Record<string, unknown> = {}) {
  return { type: "rpc", id: 1, method, params } as const;
}

function fakeResponse(status: number, body: string): Response {
  const bytes = Buffer.from(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type"
          ? "application/json"
          : name.toLowerCase() === "content-length"
            ? String(bytes.length)
            : null,
    },
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("editor-tab RPC handlers", () => {
  it("forwards btw.open, panel.openSideThread and panel.focusMain to the panel manager", async () => {
    const { dispatcher, calls } = setup();
    const btw = await dispatcher.handle(
      callRpc("btw.open", { sessionID: "ses_1", question: "why did it fail?" }),
    );
    assert.equal(btw.ok, true);
    const open = await dispatcher.handle(
      callRpc("panel.openSideThread", { sessionID: "ses_side", title: "Why?" }),
    );
    assert.equal(open.ok, true);
    const focus = await dispatcher.handle(callRpc("panel.focusMain", { sessionID: "ses_main" }));
    assert.equal(focus.ok, true);
    assert.deepEqual(calls, [
      { name: "openBtw", params: { sessionID: "ses_1", question: "why did it fail?" } },
      { name: "openSideThread", params: { sessionID: "ses_side", title: "Why?" } },
      { name: "focusMain", params: { sessionID: "ses_main" } },
    ]);
  });

  it("degrades gracefully when editor tabs are unavailable", async () => {
    const { dispatcher } = setup({
      openBtw: async () => ({ ok: true }),
      openSideThread: async () => ({ ok: true }),
      focusMain: async () => ({ ok: true }),
    });
    const noAux = createRpcDispatcher(
      { getClient: () => ({}), endpoint: undefined } as never,
      fakeLog as never,
    );
    const btw = await noAux.handle(callRpc("btw.open", { sessionID: "s", question: "q" }));
    assert.equal(btw.ok, true);
    assert.equal((btw.result as { ok?: boolean }).ok, false);
    assert.match((btw.result as { message?: string }).message ?? "", /not available/);
    assert.equal(
      (await dispatcher.handle(callRpc("panel.focusMain", { sessionID: "m" }))).ok,
      true,
    );
  });

  it("keeps a tab-open failure visible in the result instead of throwing", async () => {
    const { dispatcher } = setup({
      openBtw: async () => ({
        ok: false,
        message: "Could not open the side question tab: window is closing",
      }),
      openSideThread: async () => ({ ok: true }),
      focusMain: async () => ({ ok: true }),
    });
    const res = await dispatcher.handle(
      callRpc("btw.open", { sessionID: "ses_1", question: "why?" }),
    );
    assert.equal(res.ok, true);
    const result = res.result as { ok?: boolean; message?: string };
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /window is closing/);
  });

  it("side.open creates the thread, then opens its editor tab", async () => {
    const { dispatcher, calls } = setup();
    const seen: Array<{ url: string; method: string; body: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "";
      seen.push({ url, method: init?.method ?? "GET", body });
      return fakeResponse(200, JSON.stringify({ data: { id: "ses_side", title: "Why?" } }));
    }) as typeof fetch;
    const res = await dispatcher.handle(
      callRpc("side.open", { sessionID: "ses_main", question: "why?" }),
    );
    assert.equal(res.ok, true);
    assert.match(seen[0]?.url ?? "", /\/api\/experimental\/session\/ses_main\/side$/);
    assert.equal(seen[0]?.method, "POST");
    assert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), { question: "why?" });
    assert.deepEqual(calls, [
      { name: "openSideThread", params: { sessionID: "ses_side", title: "Why?" } },
    ]);
    assert.deepEqual(res.result, {
      ok: true,
      thread: { id: "ses_side", title: "Why?" },
      opened: true,
    });
  });

  it("side.open explains an old daemon and never opens a tab", async () => {
    const { dispatcher, calls } = setup();
    globalThis.fetch = (async () => fakeResponse(404, "404 page not found")) as typeof fetch;
    const res = await dispatcher.handle(
      callRpc("side.open", { sessionID: "ses_main", question: "why?" }),
    );
    assert.equal(res.ok, true);
    const result = res.result as { ok?: boolean; message?: string };
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /2\.7\.0/);
    assert.equal(calls.length, 0);
  });
});
