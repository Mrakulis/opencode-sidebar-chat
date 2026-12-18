import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, callsFor, render, stubRpc } from "./reactHarness";
import { App } from "../webview-src/App";

/**
 * Regressions for four App-level fixes found in the audit. Each one is driven
 * through the real event router with a stub rpc, the way the host would.
 */
async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function push(data: unknown): void {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

const SESSION = {
  id: "ses_1",
  title: "Test session",
  agent: "build",
  model: { providerID: "opencode", id: "big-pickle" },
  location: { directory: "E:\\proj" },
  time: { created: 1, updated: 1 },
};

const USER = { type: "user", id: "msg_u1", text: "do it", time: { created: 1 } };
const ASSISTANT = {
  type: "assistant",
  id: "msg_a1",
  agent: "build",
  time: { created: 2 },
  finish: "tool-calls",
  content: [
    {
      type: "tool",
      id: "tool_1",
      name: "edit",
      state: {
        status: "completed",
        input: { filePath: "E:\\proj\\a.ts", oldString: "a", newString: "b" },
      },
    },
  ],
};

function baseRpc(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "session.list":
      return [SESSION];
    case "messages.list":
      return [USER, ASSISTANT];
    case "permissions.pending":
      return {
        data: [
          {
            id: "perm_1",
            sessionID: "ses_1",
            action: "shell",
            resources: ["npm test"],
          },
        ],
      };
    case "sessions.active":
    case "queue.list":
    case "forms.pending":
      return [];
    case "vcs.info":
    case "vcs.status":
      return undefined;
    default:
      void params;
      return undefined;
  }
}

describe("App reconnect resync", () => {
  it("refetches the open session's messages when the connection comes back", async (t) => {
    const stub = stubRpc(baseRpc, t);
    const mounted = render(createElement(App));
    try {
      await flush();
      push({ type: "connection", state: "connected" });
      await flush();
      const first = callsFor(stub, "messages.list").length;
      assert.ok(first >= 1, "the first connect did not load the restored session");

      // A second connect is what a reconnect looks like to the webview. The
      // open session must be refetched: events lost during the gap are gone.
      push({ type: "connection", state: "connected" });
      await flush();
      assert.ok(
        callsFor(stub, "messages.list").length > first,
        "reconnect did not refetch the already-open session",
      );
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("App explorer badges", () => {
  it("sends the changed-file list once, not once per transcript refresh", async (t) => {
    const stub = stubRpc(baseRpc, t);
    const mounted = render(createElement(App));
    try {
      await flush();
      push({ type: "connection", state: "connected" });
      await flush();
      const afterConnect = callsFor(stub, "ui.agentFiles").length;
      assert.ok(afterConnect >= 1, "the first render never reported the turn's files");

      // Two resyncs refetch the transcript. The file list is unchanged, so the
      // host must not be re-notified (it was: one RPC per streamed chunk).
      push({ type: "resync" });
      await flush();
      push({ type: "resync" });
      await flush();
      assert.equal(
        callsFor(stub, "ui.agentFiles").length,
        afterConnect,
        "an unchanged file list was re-sent",
      );
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("App session deletion", () => {
  it("drops the open session when another client deletes it", async (t) => {
    const stub = stubRpc(baseRpc, t);
    const mounted = render(createElement(App));
    try {
      await flush();
      push({ type: "connection", state: "connected" });
      await flush();
      assert.match(mounted.container.innerHTML, /do it/, "transcript did not render");

      push({
        type: "event",
        event: { type: "session.deleted", data: { sessionID: "ses_1" } },
      });
      await flush();
      assert.doesNotMatch(
        mounted.container.innerHTML,
        /do it/,
        "the deleted session stayed on screen with its composer enabled",
      );
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("App session switching", () => {
  it("keeps pending permissions and other sessions' forms", async (t) => {
    const second = {
      ...SESSION,
      id: "ses_2",
      title: "Second session",
      time: { created: 1, updated: 1 },
    };
    const first = { ...SESSION, time: { created: 1, updated: 2 } };
    const stub = stubRpc((method, params) => {
      switch (method) {
        case "session.list":
          return [first, second];
        case "messages.list":
        case "sessions.active":
        case "queue.list":
          return [];
        case "permissions.pending":
          return {
            data: [{ id: "perm_1", sessionID: "ses_1", action: "shell", resources: ["ls"] }],
          };
        case "forms.pending":
          return [
            {
              id: "form_1",
              sessionID: "ses_2",
              title: "Which database?",
              fields: [{ key: "db", title: "Database", type: "string", required: true }],
            },
          ];
        case "vcs.info":
        case "vcs.status":
          return undefined;
        default:
          void params;
          return undefined;
      }
    }, t);
    const mounted = render(createElement(App));
    try {
      await flush();
      push({ type: "connection", state: "connected" });
      await flush();
      assert.match(mounted.container.innerHTML, /Allow once/, "initial permission did not render");

      push({ type: "selectSession", id: "ses_2" });
      await flush();
      assert.match(mounted.container.innerHTML, /Which database\?/, "form for ses_2 missing");

      push({ type: "selectSession", id: "ses_1" });
      await flush();
      assert.match(
        mounted.container.innerHTML,
        /Allow once/,
        "pending permission disappeared after switching sessions",
      );

      push({ type: "selectSession", id: "ses_2" });
      await flush();
      assert.match(
        mounted.container.innerHTML,
        /Which database\?/,
        "pending form disappeared after switching away and back",
      );
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("App permission answer", () => {
  it("hides the card it just answered even while the server still lists it", async (t) => {
    const stub = stubRpc(baseRpc, t);
    const mounted = render(createElement(App));
    try {
      await flush();
      push({ type: "connection", state: "connected" });
      await flush();

      const button = [...mounted.container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Allow once",
      );
      assert.ok(button, "permission card did not render");
      act(() => {
        button.click();
      });
      await flush();

      // The refetch that `permission.replied` triggers still sees the request
      // (the server lags). The answered card must not come back. Wait for that
      // refetch to actually complete instead of a fixed sleep.
      const before = callsFor(stub, "permissions.pending").length;
      push({
        type: "event",
        event: { type: "permission.replied", data: { sessionID: "ses_1", requestID: "perm_1" } },
      });
      for (let i = 0; i < 100 && callsFor(stub, "permissions.pending").length <= before; i++) {
        await flush(10);
      }
      await flush();
      assert.ok(
        callsFor(stub, "permissions.pending").length > before,
        "the answered permission never refetched",
      );

      const again = [...mounted.container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Allow once",
      );
      assert.equal(again, undefined, "the answered permission card reappeared");
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});
