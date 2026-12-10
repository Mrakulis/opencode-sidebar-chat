import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseTodos,
  sessionTodos,
  todoMarker,
  todoProgress,
  type Todo,
} from "../webview-src/lib/todos";

type Status = "streaming" | "running" | "completed" | "error";

function todoWrite(
  todos: unknown,
  status: Status = "completed",
): { type: string; name: string; state: { status: Status; input: unknown } } {
  return { type: "tool", name: "todowrite", state: { status, input: { todos } } };
}

function assistant(id: string, ...content: unknown[]) {
  return { type: "assistant", id, content };
}

const user = { type: "user", id: "u1", text: "build it", time: { created: 1 } };

const list = [
  { content: "read the code", status: "completed" },
  { content: "write the panel", status: "in_progress" },
  { content: "gate it", status: "pending" },
];

describe("parseTodos", () => {
  it("keeps content and status", () => {
    assert.deepEqual(parseTodos(list), [
      { content: "read the code", status: "completed" },
      { content: "write the panel", status: "in_progress" },
      { content: "gate it", status: "pending" },
    ]);
  });

  it("defaults an unknown or missing status to pending", () => {
    assert.deepEqual(parseTodos([{ content: "a", status: "blocked" }, { content: "b" }]), [
      { content: "a", status: "pending" },
      { content: "b", status: "pending" },
    ]);
  });

  it("drops items without usable content", () => {
    assert.deepEqual(
      parseTodos([{ status: "pending" }, { content: "", status: "pending" }, "nope", null]),
      [],
    );
  });

  it("answers an empty list for a non-array payload", () => {
    assert.deepEqual(parseTodos(undefined), []);
    assert.deepEqual(parseTodos({ todos: [] }), []);
  });
});

describe("sessionTodos", () => {
  it("reads the newest completed todowrite input", () => {
    const messages = [
      user,
      assistant("a1", todoWrite(list.slice(0, 1))),
      assistant("a2", todoWrite(list)),
    ];
    assert.deepEqual(sessionTodos(messages), [
      { content: "read the code", status: "completed" },
      { content: "write the panel", status: "in_progress" },
      { content: "gate it", status: "pending" },
    ]);
  });

  it("reads nothing before the first todowrite", () => {
    assert.deepEqual(sessionTodos([user, assistant("a1", { type: "text", text: "hi" })]), []);
    assert.deepEqual(sessionTodos([]), []);
  });

  it("ignores streamed, running and failed calls", () => {
    const messages = [
      user,
      assistant("a1", todoWrite(list)),
      assistant("a2", todoWrite([{ content: "half typed", status: "pending" }], "streaming")),
      assistant("a3", todoWrite([{ content: "still running", status: "pending" }], "running")),
      assistant("a4", todoWrite([{ content: "broke", status: "pending" }], "error")),
    ];
    assert.equal(sessionTodos(messages)[1]?.content, "write the panel");
  });

  it("stops at the revert boundary", () => {
    const messages = [
      user,
      assistant("a1", todoWrite(list)),
      assistant("a2", todoWrite([{ content: "later plan", status: "pending" }])),
      assistant("a3", { type: "text", text: "reverted" }),
    ];
    assert.deepEqual(sessionTodos(messages, "a3"), [{ content: "later plan", status: "pending" }]);
  });

  it("treats a boundary with no todowrite before it as an empty list", () => {
    const messages = [user, assistant("a1", todoWrite(list))];
    assert.deepEqual(sessionTodos(messages, "a1"), []);
  });

  it("reads an explicitly cleared list as empty rather than missing", () => {
    const messages = [user, assistant("a1", todoWrite(list)), assistant("a2", todoWrite([]))];
    assert.deepEqual(sessionTodos(messages), []);
  });
});

describe("todoProgress", () => {
  const todos: Todo[] = [
    { content: "a", status: "completed" },
    { content: "b", status: "completed" },
    { content: "c", status: "in_progress" },
    { content: "d", status: "pending" },
    { content: "e", status: "cancelled" },
  ];

  it("counts completed, remaining and cancelled separately", () => {
    assert.deepEqual(todoProgress(todos), {
      total: 5,
      completed: 2,
      cancelled: 1,
      remaining: 2,
      active: { content: "c", status: "in_progress" },
    });
  });

  it("has no active task when only pending work is left", () => {
    const progress = todoProgress([{ content: "a", status: "pending" }]);
    assert.equal(progress.active, undefined);
    assert.equal(progress.remaining, 1);
  });

  it("has nothing remaining once every task is completed or cancelled", () => {
    const progress = todoProgress([
      { content: "a", status: "completed" },
      { content: "b", status: "cancelled" },
    ]);
    assert.equal(progress.remaining, 0);
  });

  it("reports an empty list as zeroes", () => {
    assert.deepEqual(todoProgress([]), {
      total: 0,
      completed: 0,
      cancelled: 0,
      remaining: 0,
      active: undefined,
    });
  });
});

describe("todoMarker", () => {
  it("matches the upstream markers", () => {
    assert.equal(todoMarker("completed"), "[✓]");
    assert.equal(todoMarker("in_progress"), "[•]");
    assert.equal(todoMarker("pending"), "[ ]");
    assert.equal(todoMarker("cancelled"), "[-]");
  });
});
