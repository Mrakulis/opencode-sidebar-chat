import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, callsFor, flush, renderHook, stubRpc } from "./reactHarness";
import { useShellWatches } from "../webview-src/lib/useShellWatches";
import { useTurnActions, type TurnActionDeps } from "../webview-src/lib/useTurnActions";
import { useMessageRefresh, type MessageRefreshDeps } from "../webview-src/lib/useMessageRefresh";
import type { AnyMessage, SessionSummary } from "../webview-src/lib/rpc";

function assistantMsg(
  id: string,
  content: unknown[],
  extra: Record<string, unknown> = {},
): AnyMessage {
  return {
    type: "assistant",
    id,
    time: { created: 1 },
    content,
    ...extra,
  } as unknown as AnyMessage;
}

// ---- useShellWatches -------------------------------------------------------

describe("useShellWatches", () => {
  it("polls shell.output with the session directory while a shell runs", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const stub = stubRpc(() => ({ output: "" }), t);
    const messagesRef = { current: [] as AnyMessage[] };
    const { result, unmount } = renderHook(() => useShellWatches(messagesRef, () => undefined));

    act(() => result.current.watchShellOutput("sh1", "m1", "t1", "/dir"));
    await act(async () => {
      t.mock.timers.tick(1000);
    });
    await flush();
    const calls = callsFor(stub, "shell.output");
    unmount();
    stub.restore();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.params["id"], "sh1");
    assert.equal(calls[0]?.params["directory"], "/dir");
  });

  it("starts only one poller per tool call", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const stub = stubRpc(() => ({ output: "" }), t);
    const { result, unmount } = renderHook(() => useShellWatches({ current: [] }, () => undefined));

    act(() => {
      result.current.watchShellOutput("sh1", "m1", "t1");
      result.current.watchShellOutput("sh1", "m1", "t1");
    });
    await act(async () => {
      t.mock.timers.tick(1000);
    });
    await flush();
    const count = callsFor(stub, "shell.output").length;
    unmount();
    stub.restore();
    assert.equal(count, 1);
  });

  it("stops polling a shell on request and on unmount", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const stub = stubRpc(() => ({ output: "" }), t);
    const { result, unmount } = renderHook(() => useShellWatches({ current: [] }, () => undefined));

    act(() => result.current.watchShellOutput("sh1", "m1", "t1"));
    act(() => result.current.stopShellWatch("t1"));
    act(() => result.current.watchShellOutput("sh2", "m2", "t2"));
    unmount();
    await act(async () => {
      t.mock.timers.tick(3000);
    });
    await flush();
    const count = callsFor(stub, "shell.output").length;
    stub.restore();
    assert.equal(count, 0);
  });
});

// ---- useTurnActions --------------------------------------------------------

function turnDeps(over: Partial<TurnActionDeps> = {}): TurnActionDeps {
  return {
    activeId: "s1",
    activeTitle: "Title",
    workspaceDir: "/work",
    composerDirectory: "/work",
    vcsBranch: undefined,
    turnChanges: [] as unknown as TurnActionDeps["turnChanges"],
    messagesRef: { current: [] },
    revertTargetRef: { current: undefined },
    refreshSessions: async (): Promise<SessionSummary[]> => [],
    selectSession: () => undefined,
    notify: () => undefined,
    setActionError: () => undefined,
    ...over,
  };
}

describe("useTurnActions", () => {
  it("undo stages and commits at the newest assistant message", async (t) => {
    const stub = stubRpc(() => ({}), t);
    const revertTargetRef = { current: undefined as string | undefined };
    const deps = turnDeps({
      messagesRef: { current: [assistantMsg("a1", []), { type: "user", id: "u1", text: "x" }] },
      revertTargetRef,
    });
    const { result } = renderHook(() => useTurnActions(deps));
    await act(async () => {
      await result.current.undoLastTurn();
    });
    stub.restore();
    assert.equal(callsFor(stub, "session.revert.stage")[0]?.params["messageID"], "a1");
    assert.equal(callsFor(stub, "session.revert.commit").length, 1);
    assert.equal(revertTargetRef.current, "a1");
  });

  it("redo is a no-op when the newest assistant is already the target", async (t) => {
    const stub = stubRpc(() => ({}), t);
    const deps = turnDeps({
      messagesRef: { current: [assistantMsg("a1", [])] },
      revertTargetRef: { current: "a1" },
    });
    const { result } = renderHook(() => useTurnActions(deps));
    await act(async () => {
      await result.current.redoRevert();
    });
    stub.restore();
    assert.equal(callsFor(stub, "session.revert.stage").length, 0);
  });

  it("import refreshes the list and selects the created session", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "dialog.openText") return '{"v":1}';
      if (method === "session.import") return { id: "new1" };
      return undefined;
    }, t);
    const selected: Array<string | undefined> = [];
    const deps = turnDeps({ selectSession: (id) => selected.push(id) });
    const { result } = renderHook(() => useTurnActions(deps));
    await act(async () => {
      await result.current.importSessionFile();
    });
    stub.restore();
    assert.deepEqual(selected, ["new1"]);
    assert.equal(callsFor(stub, "session.import").length, 1);
  });

  it("openWorkingDiff passes directory and branch", async (t) => {
    const stub = stubRpc(() => undefined, t);
    const deps = turnDeps({ composerDirectory: "/work", vcsBranch: "main" });
    const { result } = renderHook(() => useTurnActions(deps));
    await act(async () => {
      await result.current.openWorkingDiff();
    });
    stub.restore();
    const call = callsFor(stub, "diff.open")[0];
    assert.equal(call?.params["directory"], "/work");
    assert.equal(call?.params["branch"], "main");
  });
});

// ---- useMessageRefresh -----------------------------------------------------

function makeMessageDeps(): { deps: MessageRefreshDeps; captured(): AnyMessage[] | undefined } {
  let captured: AnyMessage[] | undefined;
  const overlays = new Map<string, Map<string, "plan" | "build">>();
  const deps: MessageRefreshDeps = {
    messagesRef: { current: [] },
    deltaAccRef: { current: new Map<string, string>() },
    setMessages: (next) => {
      captured = typeof next === "function" ? next(captured ?? []) : next;
    },
    getPlanOverlay: (id) => {
      let m = overlays.get(id);
      if (!m) {
        m = new Map<string, "plan" | "build">();
        overlays.set(id, m);
      }
      return m;
    },
    questionInputsRef: { current: new Map() },
    lastFailureRef: { current: undefined },
  };
  return { deps, captured: () => captured };
}

describe("useMessageRefresh", () => {
  it("keeps longer local streamed text over the server snapshot", async (t) => {
    const stub = stubRpc(
      () => [assistantMsg("a1", [{ type: "text", text: "hel" }], { agent: "build" })],
      t,
    );
    const { deps, captured } = makeMessageDeps();
    deps.messagesRef.current = [
      assistantMsg("a1", [{ type: "text", text: "hello" }], { agent: "build" }),
    ];
    const { result } = renderHook(() => useMessageRefresh(deps));
    await act(async () => {
      await result.current("s1");
    });
    stub.restore();
    const content = captured()?.[0] as unknown as { content: Array<{ text?: string }> };
    assert.equal(content.content[0]?.text, "hello");
  });

  it("filters system-reminder content out of the list", async (t) => {
    const stub = stubRpc(
      () => [
        assistantMsg("a1", [{ type: "text", text: "<system-reminder>noise</system-reminder>" }]),
        assistantMsg("a2", [{ type: "text", text: "real answer" }]),
      ],
      t,
    );
    const { deps, captured } = makeMessageDeps();
    const { result } = renderHook(() => useMessageRefresh(deps));
    await act(async () => {
      await result.current("s1");
    });
    stub.restore();
    assert.deepEqual(
      captured()?.map((m) => m.id),
      ["a2"],
    );
  });

  it("keeps user text that merely looks like a reminder", async (t) => {
    const stub = stubRpc(
      () => [
        {
          type: "user",
          id: "u1",
          text: "You are in the wrong folder, check /src",
          time: { created: 1 },
        },
      ],
      t,
    );
    const { deps, captured } = makeMessageDeps();
    const { result } = renderHook(() => useMessageRefresh(deps));
    await act(async () => {
      await result.current("s1");
    });
    stub.restore();
    assert.deepEqual(
      captured()?.map((m) => (m as { id?: string }).id),
      ["u1"],
    );
  });

  it("stamps the sticky plan/build tag onto user messages", async (t) => {
    const stub = stubRpc(() => [{ type: "user", id: "u1", text: "hi", time: { created: 1 } }], t);
    const { deps, captured } = makeMessageDeps();
    deps.getPlanOverlay("s1").set("u1", "plan");
    const { result } = renderHook(() => useMessageRefresh(deps));
    await act(async () => {
      await result.current("s1");
    });
    stub.restore();
    assert.equal((captured()?.[0] as unknown as { planAtSend?: string }).planAtSend, "plan");
  });

  it("captures the newest assistant failure and clears it on success", async (t) => {
    const stub = stubRpc(
      () => [
        assistantMsg("a1", [{ type: "text", text: "ok" }], {
          agent: "build",
          finish: "error",
          error: { message: "boom" },
          model: { id: "m", providerID: "p" },
        }),
      ],
      t,
    );
    const { deps } = makeMessageDeps();
    const { result } = renderHook(() => useMessageRefresh(deps));
    await act(async () => {
      await result.current("s1");
    });
    assert.equal(deps.lastFailureRef.current?.message, "boom");
    assert.equal(deps.lastFailureRef.current?.modelKey, "p/m");

    stub.restore();
    const stub2 = stubRpc(
      () => [
        assistantMsg("a1", [{ type: "text", text: "ok" }], { agent: "build", finish: "stop" }),
      ],
      t,
    );
    await act(async () => {
      await result.current("s1");
    });
    stub2.restore();
    assert.equal(deps.lastFailureRef.current, undefined);
  });
});
