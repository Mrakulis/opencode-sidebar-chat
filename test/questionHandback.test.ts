import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findStaleQuestionAbort,
  hasPendingForm,
  hasPendingQuestionGate,
  normalizePermissionAction,
  planQuestionHandback,
  type HandbackInput,
} from "../webview-src/lib/questionHandback";
import type { AnyMessage } from "../webview-src/lib/rpc";

function assistant(parts: unknown[]): AnyMessage {
  return { type: "assistant", id: "a1", content: parts } as unknown as AnyMessage;
}
function user(): AnyMessage {
  return { type: "user", id: "u1", text: "hi" } as unknown as AnyMessage;
}
function parked(id: string, input: unknown): unknown {
  return { type: "tool", name: "question", id, state: { status: "running", input } };
}
function terminal(id: string): unknown {
  return { type: "tool", name: "question", id, state: { status: "error" } };
}
const QUESTIONS = { questions: [{ header: "OS", question: "Which?" }] };

function handbackInput(over: Partial<HandbackInput>): HandbackInput {
  return {
    messages: [],
    answerPathPending: false,
    handedBack: new Set<string>(),
    firstSeen: new Map<string, number>(),
    attempts: new Map<string, number>(),
    now: 1000,
    graceMs: 1500,
    maxAttempts: 3,
    ...over,
  };
}

describe("question gate helpers", () => {
  it("detects a pending form for the active session or a global one", () => {
    assert.equal(hasPendingForm([{ sessionID: undefined }] as never, "s1"), true);
    assert.equal(hasPendingForm([{ sessionID: "s1" }] as never, "s1"), true);
    assert.equal(hasPendingForm([{ sessionID: "s2" }] as never, "s1"), false);
    assert.equal(hasPendingForm([], "s1"), false);
  });

  it("normalizes permission actions for comparison", () => {
    assert.equal(normalizePermissionAction("external-directory"), "external_directory");
    assert.equal(normalizePermissionAction("  Question  "), "question");
  });

  it("detects a pending question permission gate", () => {
    const gate = [{ action: "question", sessionID: "s1" }] as never;
    const other = [{ action: "edit", sessionID: "s1" }] as never;
    const foreign = [{ action: "question", sessionID: "s2" }] as never;
    assert.equal(hasPendingQuestionGate(gate, "s1"), true);
    assert.equal(hasPendingQuestionGate(other, "s1"), false);
    assert.equal(hasPendingQuestionGate(foreign, "s1"), false);
  });
});

describe("planQuestionHandback", () => {
  it("snapshots and starts the grace clock on first sight, without interrupting", () => {
    const plan = planQuestionHandback(
      handbackInput({ messages: [assistant([parked("t1", QUESTIONS)])] }),
    );
    assert.deepEqual(
      plan.snapshots.map((s) => s.toolId),
      ["t1"],
    );
    assert.deepEqual(plan.starts, [{ toolId: "t1", at: 1000 }]);
    assert.equal(plan.interruptToolId, undefined);
    assert.equal(plan.graceDelayMs, undefined);
  });

  it("does not interrupt while an answer path is pending, but still snapshots", () => {
    const plan = planQuestionHandback(
      handbackInput({ messages: [assistant([parked("t1", QUESTIONS)])], answerPathPending: true }),
    );
    assert.equal(plan.snapshots.length, 1);
    assert.equal(plan.starts.length, 0);
    assert.equal(plan.interruptToolId, undefined);
  });

  it("re-arms the grace timer while the window has not elapsed", () => {
    const plan = planQuestionHandback(
      handbackInput({
        messages: [assistant([parked("t1", QUESTIONS)])],
        firstSeen: new Map([["t1", 1000]]),
        now: 1500,
      }),
    );
    assert.equal(plan.graceDelayMs, 1050);
    assert.equal(plan.interruptToolId, undefined);
  });

  it("interrupts the first eligible question once the grace window passes", () => {
    const plan = planQuestionHandback(
      handbackInput({
        messages: [assistant([parked("t1", QUESTIONS), parked("t2", QUESTIONS)])],
        firstSeen: new Map([
          ["t1", 0],
          ["t2", 0],
        ]),
        now: 2000,
      }),
    );
    assert.equal(plan.interruptToolId, "t1");
    // The plan returns after the first interrupt (one per pass), so t2 is
    // snapshotted on the next pass - same as the effect it replaces.
    assert.equal(plan.snapshots.length, 1);
  });

  it("does not interrupt after the retry cap", () => {
    const plan = planQuestionHandback(
      handbackInput({
        messages: [assistant([parked("t1", QUESTIONS)])],
        firstSeen: new Map([["t1", 0]]),
        attempts: new Map([["t1", 3]]),
        now: 2000,
      }),
    );
    assert.equal(plan.interruptToolId, undefined);
  });

  it("skips a question already handed back entirely", () => {
    const plan = planQuestionHandback(
      handbackInput({
        messages: [assistant([parked("t1", QUESTIONS)])],
        handedBack: new Set(["t1"]),
      }),
    );
    assert.equal(plan.snapshots.length, 0);
    assert.equal(plan.starts.length, 0);
  });

  it("does nothing when the question input has not parsed yet", () => {
    const plan = planQuestionHandback(
      handbackInput({ messages: [assistant([parked("t1", "still stream")])] }),
    );
    assert.equal(plan.snapshots.length, 0);
    assert.equal(plan.interruptToolId, undefined);
  });
});

describe("findStaleQuestionAbort", () => {
  it("returns the terminal question when no user message follows", () => {
    assert.equal(findStaleQuestionAbort([assistant([terminal("t1")])]), "t1");
  });

  it("returns undefined when a later user message makes the turn fresh", () => {
    assert.equal(findStaleQuestionAbort([assistant([terminal("t1")]), user()]), undefined);
  });

  it("returns undefined while a question is still parked", () => {
    assert.equal(findStaleQuestionAbort([assistant([parked("t1", {})])]), undefined);
    assert.equal(
      findStaleQuestionAbort([assistant([terminal("t1"), parked("t2", {})])]),
      undefined,
    );
  });

  it("returns undefined when there is no question tool at all", () => {
    assert.equal(findStaleQuestionAbort([assistant([{ type: "text", text: "hi" }])]), undefined);
  });
});
