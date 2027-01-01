import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { RpcRequest } from "../src/protocol";

/**
 * Host-side tests for the editor-tab panel manager, with a tiny webview-panel
 * double. The sidebar RPC surface is covered separately in
 * `test/tabSurfacesRpc.test.ts`.
 */

interface FakePanel {
  title: string;
  posted: unknown[];
  webview: {
    cspSource: string;
    options: unknown;
    html: string;
    asWebviewUri(uri: { fsPath: string }): { with(opts: unknown): { toString(): string } };
    onDidReceiveMessage(cb: (raw: unknown) => void): { dispose(): void };
    postMessage(message: unknown): Promise<boolean>;
  };
  onDidDispose(cb: () => void): { dispose(): void };
  reveal(): void;
  dispose(): void;
}

const created: FakePanel[] = [];
const reveals: string[] = [];

function makePanel(title: string): FakePanel {
  let messageListener: ((raw: unknown) => void) | undefined;
  let disposeListener: (() => void) | undefined;
  const posted: unknown[] = [];
  const panel: FakePanel = {
    title,
    posted,
    webview: {
      cspSource: "vscode-webview:",
      options: undefined,
      html: "",
      asWebviewUri: (uri) => ({
        with: () => ({ toString: () => `webview:${uri.fsPath}` }),
      }),
      onDidReceiveMessage: (cb) => {
        messageListener = cb;
        return { dispose: () => undefined };
      },
      postMessage: async (message) => {
        posted.push(message);
        return true;
      },
    },
    onDidDispose: (cb) => {
      disposeListener = cb;
      return { dispose: () => undefined };
    },
    reveal: () => {
      reveals.push(title);
    },
    dispose: () => {
      disposeListener?.();
    },
  };
  Object.defineProperty(panel, "emit", {
    value: (raw: unknown) => messageListener?.(raw),
  });
  return panel;
}

function emit(panel: FakePanel, raw: unknown): void {
  (panel as unknown as { emit(raw: unknown): void }).emit(raw);
}

const fakeVscode = {
  Uri: {
    joinPath: (base: { fsPath?: string }, ...parts: string[]) => ({
      fsPath: path.join(base.fsPath ?? "", ...parts),
      toString: () => path.join(base.fsPath ?? "", ...parts),
    }),
  },
  workspace: {
    getConfiguration: () => ({
      get: <T>(_key: string, fallback: T): T => fallback,
    }),
  },
  window: {
    createWebviewPanel: (_viewType: string, title: string) => {
      const panel = makePanel(title);
      created.push(panel);
      return panel;
    },
  },
  ViewColumn: { Active: -1 },
};

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
let AuxPanelManager: typeof import("../src/auxPanels").AuxPanelManager;

before(async () => {
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    if (request === "vscode") return fakeVscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  ({ AuxPanelManager } = await import("../src/auxPanels"));
});

function makeManager(handle?: (request: RpcRequest) => unknown) {
  const rpc = {
    handle: async (request: RpcRequest) =>
      handle?.(request) ?? { id: request.id, ok: true, result: { text: "because" } },
  };
  return new AuxPanelManager({
    extensionUri: { fsPath: "D:/ext" } as never,
    controller: {} as never,
    rpc: rpc as never,
    cliState: () => ({ updateAvailable: false }),
    focusMain: () => undefined,
  });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("AuxPanelManager.openBtw", () => {
  it("rejects a missing session or question with a readable sentence", async () => {
    const manager = makeManager();
    const noSession = await manager.openBtw({ question: "why?" });
    assert.equal(noSession.ok, false);
    assert.match(noSession.message ?? "", /conversation/i);
    const noQuestion = await manager.openBtw({ sessionID: "ses_1", question: "   " });
    assert.equal(noQuestion.ok, false);
    assert.match(noQuestion.message ?? "", /Add a question after \/btw/i);
    assert.equal(created.length, 0);
  });

  it("queues the question until hello, routes RPCs and reuses one tab per session", async () => {
    const manager = makeManager((request) => ({
      id: request.id,
      ok: true,
      result: { text: "because" },
    }));
    const res = await manager.openBtw({
      sessionID: "ses_btw",
      question: "why?",
      sessionTitle: "Fix auth",
    });
    assert.deepEqual(res, { ok: true });
    const panel = created[created.length - 1];
    assert.ok(panel);
    assert.equal(panel.title, "Side question · Fix auth");
    assert.match(panel.webview.html, /btw\.js/);
    assert.deepEqual(panel.posted, [], "nothing is sent before the webview says hello");
    emit(panel, { type: "hello" });
    assert.deepEqual(panel.posted, [{ type: "btwAsk", question: "why?" }]);

    emit(panel, {
      type: "rpc",
      id: 7,
      method: "btw.ask",
      params: { sessionID: "ses_btw", question: "why?" },
    });
    await settle();
    assert.deepEqual(panel.posted.at(-1), {
      type: "rpcResult",
      id: 7,
      ok: true,
      result: { text: "because" },
    });

    const again = await manager.openBtw({ sessionID: "ses_btw", question: "again?" });
    assert.deepEqual(again, { ok: true });
    assert.equal(created.length, 1, "the same session reuses one tab");
    assert.ok(reveals.length >= 1);
    assert.deepEqual(panel.posted.at(-1), { type: "btwAsk", question: "again?" });

    // A disposed panel is forgotten, so the next question opens a fresh tab.
    panel.dispose();
    const after = await manager.openBtw({ sessionID: "ses_btw", question: "third?" });
    assert.deepEqual(after, { ok: true });
    assert.equal(created.length, 2, "a closed tab opens fresh");
    assert.deepEqual(created[created.length - 1]?.posted, []);
    manager.dispose();
  });

  it("rejects RPC methods outside the panel allowlist before dispatch", async () => {
    let dispatched = false;
    const manager = makeManager((request) => {
      dispatched = true;
      return { id: request.id, ok: true };
    });
    await manager.openBtw({ sessionID: "ses_btw", question: "why?" });
    const panel = created[created.length - 1];
    assert.ok(panel);
    emit(panel, { type: "hello" });
    for (const method of ["shell.create", "pty.create", "file.read", "companion.status"]) {
      emit(panel, { type: "rpc", id: 11, method, params: {} });
    }
    await settle();
    assert.equal(dispatched, false, "methods outside the allowlist must not reach the dispatcher");
    assert.equal(
      panel.posted.filter((m) => {
        const msg = m as { type?: unknown; ok?: unknown };
        return msg.type === "rpcResult" && msg.ok === false;
      }).length,
      4,
    );
    manager.dispose();
  });

  it("returns an rpc failure to the panel instead of throwing", async () => {
    const manager = makeManager((request) => {
      if (request.method === "btw.ask") throw new Error("model unavailable");
      return { id: request.id, ok: true };
    });
    await manager.openBtw({ sessionID: "ses_fail", question: "why?" });
    const panel = created[created.length - 1];
    assert.ok(panel);
    emit(panel, { type: "hello" });
    emit(panel, {
      type: "rpc",
      id: 9,
      method: "btw.ask",
      params: { sessionID: "ses_fail", question: "why?" },
    });
    await settle();
    assert.deepEqual(panel.posted.at(-1), {
      type: "rpcResult",
      id: 9,
      ok: false,
      error: "model unavailable",
    });
    manager.dispose();
  });
});
