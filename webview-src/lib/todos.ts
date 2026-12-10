/**
 * Session todo list, read exactly the way the TUI reads it.
 *
 * The daemon has no todo route: `todowrite` is a tool that only exists when the
 * daemon's config sets `experimental.todo`, and it answers with the full list in
 * its input. So the current list is the input of the newest completed
 * `todowrite` call, cut at the session's revert boundary. Upstream keeps the
 * same rule in `packages/tui/src/util/todo.ts` (`sessionTodos`).
 *
 * Pure (no DOM, no RPC) so plain node tests can load it.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  content: string;
  status: TodoStatus;
}

/** What the collapsed header shows: counts, plus the task currently running. */
export interface TodoProgress {
  total: number;
  completed: number;
  cancelled: number;
  /** Pending + in progress, the same "remaining" count upstream reports. */
  remaining: number;
  active?: Todo;
}

/** Structural minimum of a tool part, so this module stays independent. */
interface ToolPartLike {
  type?: string;
  name?: string;
  state?: { status?: string; input?: unknown };
}

/** Structural minimum of a message. */
export interface TodoMessageLike {
  type?: string;
  id?: string;
  content?: unknown;
}

const TODO_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a `todos` payload, dropping anything that is not a usable item. */
export function parseTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];
  const todos: Todo[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const content = item.content;
    if (typeof content !== "string" || content.trim() === "") continue;
    const status =
      typeof item.status === "string" && TODO_STATUSES.has(item.status)
        ? (item.status as TodoStatus)
        : "pending";
    todos.push({ content, status });
  }
  return todos;
}

/** The marker upstream prints for each status (`todoMarker`). */
export function todoMarker(status: TodoStatus): string {
  if (status === "completed") return "[✓]";
  if (status === "in_progress") return "[•]";
  if (status === "cancelled") return "[-]";
  return "[ ]";
}

/**
 * The current list: the newest completed `todowrite` input before `boundary`,
 * the message a staged or committed revert rewinds to. An empty list is a real
 * answer - `todowrite` clears itself by sending no items - so only a session
 * that never called it reads as "no list". Streamed, running and failed calls
 * are ignored because their input is not the settled list yet.
 */
export function sessionTodos(messages: readonly TodoMessageLike[], boundary?: string): Todo[] {
  const stop = boundary ? messages.findIndex((message) => message.id === boundary) : -1;
  const end = stop === -1 ? messages.length : stop;
  for (let i = end - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue;
    for (let j = message.content.length - 1; j >= 0; j -= 1) {
      const part = message.content[j] as ToolPartLike | undefined;
      if (part?.type !== "tool" || part.name !== "todowrite") continue;
      if (part.state?.status !== "completed") continue;
      const input = part.state.input;
      return parseTodos(isRecord(input) ? input.todos : undefined);
    }
  }
  return [];
}

/** Counts for the compact header, keeping the first in-progress task. */
export function todoProgress(todos: readonly Todo[]): TodoProgress {
  let completed = 0;
  let cancelled = 0;
  let remaining = 0;
  let active: Todo | undefined;
  for (const todo of todos) {
    if (todo.status === "completed") {
      completed += 1;
    } else if (todo.status === "cancelled") {
      cancelled += 1;
    } else {
      remaining += 1;
      if (!active && todo.status === "in_progress") active = todo;
    }
  }
  return { total: todos.length, completed, cancelled, remaining, active };
}
