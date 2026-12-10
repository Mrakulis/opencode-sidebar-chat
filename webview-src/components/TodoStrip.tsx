import { useState } from "react";
import { todoMarker, todoProgress, type Todo } from "../lib/todos";

interface Props {
  /** The session's current list, already cut at the revert boundary. */
  todos: readonly Todo[];
}

/**
 * The session's own todo list, as the agent wrote it with `todowrite`.
 *
 * Collapsed by default and one line tall: a count plus the task that is
 * running, so a long plan costs no feed space. Expanding shows the checklist.
 * Renders nothing when the session has no list, which is the normal case while
 * the daemon's `experimental.todo` is off.
 */
export function TodoStrip({ todos }: Props) {
  const [open, setOpen] = useState(false);
  const progress = todoProgress(todos);
  if (todos.length === 0) return null;
  const active = progress.active?.content;
  return (
    <div className="todo-strip">
      <button
        type="button"
        className="todo-head"
        aria-expanded={open}
        title={open ? "Collapse the todo list" : "Expand the todo list"}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="todo-caret" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
        <span className="todo-head-label">Todo</span>
        <span className="todo-count">
          {progress.completed}/{progress.total}
        </span>
        {!open && active !== undefined && (
          <span className="todo-next" title={active}>
            {active}
          </span>
        )}
        {!open && active === undefined && progress.remaining > 0 && (
          <span className="todo-rest">{progress.remaining} remaining</span>
        )}
      </button>
      {open && (
        <ul className="todo-list">
          {todos.map((todo, index) => (
            <li key={`${index}:${todo.content}`} className="todo-item" data-status={todo.status}>
              <span className="todo-marker" aria-hidden>
                {todoMarker(todo.status)}
              </span>
              <span className="todo-content">{todo.content}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
