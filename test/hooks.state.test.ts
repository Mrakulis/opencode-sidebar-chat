import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, callsFor, flush, renderHook, stubRpc } from "./reactHarness";
import { useSessions } from "../webview-src/lib/useSessions";
import { useCompanionRunning } from "../webview-src/lib/useCompanionRunning";
import { useCliUpdate } from "../webview-src/lib/useCliUpdate";
import { useVcs } from "../webview-src/lib/useVcs";
import type { SessionSummary } from "../webview-src/lib/rpc";

function session(id: string, directory = "/work"): SessionSummary {
  return {
    id,
    title: id,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    location: { directory },
  };
}

describe("useSessions", () => {
  it("derives active from the list and the given id", () => {
    let activeId: string | undefined = "s1";
    const { result, rerender } = renderHook(() => useSessions(activeId));
    act(() => result.current.setSessions([session("s1"), session("s2")]));
    assert.equal(result.current.active?.id, "s1");

    activeId = "s2";
    rerender();
    assert.equal(result.current.active?.id, "s2");
  });

  it("derives busy from busySessions and mirrors it into the ref", () => {
    const { result } = renderHook(() => useSessions("s1"));
    assert.equal(result.current.busy, false);
    act(() => result.current.setBusySessions({ s1: true }));
    assert.equal(result.current.busy, true);
    assert.equal(result.current.busySessionsRef.current["s1"], true);
  });

  it("reports no active session when the id is undefined", () => {
    const { result } = renderHook(() => useSessions(undefined));
    act(() => result.current.setSessions([session("s1")]));
    assert.equal(result.current.active, undefined);
    assert.equal(result.current.busy, false);
  });
});

describe("useCompanionRunning", () => {
  it("reads status on mount and exposes a settable flag", async (t) => {
    const stub = stubRpc(() => ({ running: true }), t);
    const { result, unmount } = renderHook(() => useCompanionRunning());
    await flush();
    try {
      assert.equal(result.current.companionRunning, true);
      act(() => result.current.setCompanionRunning(false));
      assert.equal(result.current.companionRunning, false);
    } finally {
      unmount();
      stub.restore();
    }
  });

  it("keeps false when the call fails, and refreshes on window focus", async (t) => {
    const stub = stubRpc(() => {
      throw new Error("offline");
    }, t);
    const { result, unmount } = renderHook(() => useCompanionRunning());
    await flush();
    try {
      assert.equal(result.current.companionRunning, false);
      assert.equal(callsFor(stub, "companion.status").length, 1);
      window.dispatchEvent(new Event("focus"));
      await flush();
      assert.equal(callsFor(stub, "companion.status").length, 2);
    } finally {
      unmount();
      stub.restore();
    }
  });

  it("polls every 10 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const stub = stubRpc(() => ({ running: true }), t);
    const { unmount } = renderHook(() => useCompanionRunning());
    await flush();
    try {
      assert.equal(callsFor(stub, "companion.status").length, 1);
      t.mock.timers.tick(10_000);
      await flush();
      assert.equal(callsFor(stub, "companion.status").length, 2);
    } finally {
      unmount();
      stub.restore();
    }
  });
});

describe("useCliUpdate", () => {
  it("applies an update and stores the pushed state", async (t) => {
    const state = { updateAvailable: true, installed: "1", latest: "2" };
    const stub = stubRpc((method) => (method === "cli.update" ? state : {}), t);
    const notes: string[] = [];
    const { result } = renderHook(() => useCliUpdate((m) => notes.push(m)));
    await act(async () => {
      await result.current.applyCliUpdate();
    });
    stub.restore();
    assert.equal(result.current.cliUpdate?.latest, "2");
    assert.deepEqual(notes, []);
    assert.equal(callsFor(stub, "cli.update").length, 1);
  });

  it("reports a failed update through notify", async (t) => {
    const stub = stubRpc(() => {
      throw new Error("no channel");
    }, t);
    const notes: string[] = [];
    const { result } = renderHook(() => useCliUpdate((m) => notes.push(m)));
    await act(async () => {
      await result.current.applyCliUpdate();
    });
    stub.restore();
    assert.equal(notes.length, 1);
    assert.match(notes[0] ?? "", /no channel/);
  });

  it("surfaces a refusal the host reported in result", async (t) => {
    // With no banner left, this line has to reach the notice bar or a click
    // would look like it did nothing.
    const stub = stubRpc(() => ({ updateAvailable: false, result: "not npm-managed" }), t);
    const notes: string[] = [];
    const { result } = renderHook(() => useCliUpdate((m) => notes.push(m)));
    await act(async () => {
      await result.current.applyCliUpdate();
    });
    stub.restore();
    assert.deepEqual(notes, ["not npm-managed"]);
  });
});

describe("useVcs", () => {
  it("fetches branch and counts once when connected", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "vcs.info") return { branch: "main" };
      if (method === "vcs.status") return { files: 1, added: 2, removed: 3 };
      return undefined;
    }, t);
    const { result } = renderHook(() => useVcs(true, "/work"));
    await flush();
    stub.restore();
    assert.equal(result.current.vcsBranch, "main");
    assert.deepEqual(result.current.vcsDiff, { files: 1, added: 2, removed: 3 });
    assert.equal(callsFor(stub, "vcs.info")[0]?.params["directory"], "/work");
  });

  it("does not fetch while disconnected", async (t) => {
    const stub = stubRpc(() => undefined, t);
    const { unmount } = renderHook(() => useVcs(false, "/work"));
    await flush();
    unmount();
    stub.restore();
    assert.equal(callsFor(stub, "vcs.info").length, 0);
    assert.equal(callsFor(stub, "vcs.status").length, 0);
  });

  it("debounces scheduled counts into one scan", async (t) => {
    const stub = stubRpc(() => ({ files: 0, added: 0, removed: 0 }), t);
    const { result, unmount } = renderHook(() => useVcs(false, "/work"));
    await flush();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    act(() => {
      result.current.scheduleVcsCounts();
      result.current.scheduleVcsCounts();
      result.current.scheduleVcsCounts();
    });
    await act(async () => {
      t.mock.timers.tick(1200);
      await Promise.resolve();
      await Promise.resolve();
    });
    const count = callsFor(stub, "vcs.status").length;
    unmount();
    stub.restore();
    assert.equal(count, 1);
  });
});
