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
    showOpenDialog: async () => [
      {
        fsPath: "D:/proj/src",
        toString: () => "file:///D:/proj/src",
      },
    ],
    createWebviewPanel: (_viewType: string, title: string) => {
      const panel = {
        title,
        webview: {
          html: "",
          onDidDispose: () => ({ dispose: () => undefined }),
        },
        reveal: () => undefined,
        dispose: () => undefined,
        onDidDispose: () => ({ dispose: () => undefined }),
      };
      previewPanels.push(panel);
      return panel;
    },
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
  ViewColumn: { Active: -1 },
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

const previewPanels: Array<{ title: string; webview: { html: string } }> = [];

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
    text: async () => body,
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

  it("mcp.resource.read previews safely and mcp.app.call returns structured results", async () => {
    const { dispatcher } = setup();
    const seen: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      seen.push({ url, body });
      if (url.includes("/app/resource")) {
        return fakeResponse(
          200,
          JSON.stringify({
            data: {
              server: "docs",
              uri: "ui://chart",
              contents: [{ type: "text", text: "<b>chart</b>", mimeType: "text/html" }],
            },
          }),
        );
      }
      return fakeResponse(
        200,
        JSON.stringify({
          data: { isError: false, content: [{ type: "text", text: "ok" }] },
        }),
      );
    }) as typeof fetch;

    const read = await dispatcher.handle(
      callRpc("mcp.resource.read", {
        server: "docs",
        uri: "ui://chart",
        sessionID: "ses_1",
      }),
    );
    assert.equal(read.ok, true);
    assert.deepEqual(read.result, { ok: true, opened: "preview", parts: 1 });
    assert.match(seen[0]?.url ?? "", /\/api\/experimental\/mcp\/docs\/app\/resource/);
    assert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), {
      sessionID: "ses_1",
      uri: "ui://chart",
    });
    const panel = previewPanels[previewPanels.length - 1];
    assert.ok(panel);
    assert.match(panel.webview.html, /script-src 'none'/);
    assert.match(panel.webview.html, /<iframe class="mcp-html" sandbox=""/);

    const called = await dispatcher.handle(
      callRpc("mcp.app.call", {
        server: "docs",
        name: "chart",
        sessionID: "ses_1",
        arguments: { points: 3 },
      }),
    );
    assert.equal(called.ok, true);
    assert.deepEqual(called.result, {
      ok: true,
      result: { isError: false, content: [{ type: "text", text: "ok" }] },
    });
    assert.deepEqual(JSON.parse(seen[1]?.body ?? "{}"), {
      sessionID: "ses_1",
      name: "chart",
      arguments: { points: 3 },
    });
  });

  it("mcp handlers validate input and explain a missing flag or old daemon", async () => {
    const { dispatcher } = setup();
    const noSession = await dispatcher.handle(
      callRpc("mcp.resource.read", { server: "docs", uri: "ui://chart" }),
    );
    assert.equal((noSession.result as { ok?: boolean }).ok, false);
    assert.match((noSession.result as { message?: string }).message ?? "", /Open a session/);
    globalThis.fetch = (async () => fakeResponse(404, "404 page not found")) as typeof fetch;
    const unsupported = await dispatcher.handle(
      callRpc("mcp.app.call", { server: "docs", name: "chart", sessionID: "ses_1" }),
    );
    assert.equal((unsupported.result as { ok?: boolean }).ok, false);
    assert.match((unsupported.result as { message?: string }).message ?? "", /mcp_apps/);
    const badArgs = await dispatcher.handle(
      callRpc("mcp.app.call", {
        server: "docs",
        name: "chart",
        sessionID: "ses_1",
        arguments: [1, 2],
      }),
    );
    assert.equal((badArgs.result as { ok?: boolean }).ok, false);
    assert.match((badArgs.result as { message?: string }).message ?? "", /JSON object/);
  });

  it("goal.get reads the plugin RPC and explains an absent goal plugin", async () => {
    const { dispatcher } = setup();
    globalThis.fetch = (async () =>
      fakeResponse(
        200,
        JSON.stringify({
          output: {
            id: "g1",
            objective: "Finish the release",
            status: "active",
            rounds: 2,
            maxRounds: 50,
            updatedAt: 10,
          },
        }),
      )) as typeof fetch;
    const res = await dispatcher.handle(
      callRpc("goal.get", { sessionID: "ses_1", directory: "D:/proj" }),
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.result, {
      available: true,
      goal: {
        id: "g1",
        objective: "Finish the release",
        status: "active",
        rounds: 2,
        maxRounds: 50,
        updatedAt: 10,
      },
    });
    globalThis.fetch = (async () => fakeResponse(404, "404 page not found")) as typeof fetch;
    const absent = await dispatcher.handle(callRpc("goal.get", { sessionID: "ses_1" }));
    const result = absent.result as { available?: boolean; message?: string };
    assert.equal(result.available, false);
    assert.match(result.message ?? "", /goal plugin/);
  });

  it("files.pickFolder returns a file URI for the selected folder", async () => {
    const { dispatcher } = setup();
    const res = await dispatcher.handle(callRpc("files.pickFolder"));
    assert.equal(res.ok, true);
    assert.deepEqual(res.result, { uri: "file:///D:/proj/src", name: "src" });
  });
});
