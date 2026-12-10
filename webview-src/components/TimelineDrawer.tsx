import { useMemo, useState } from "react";
import { isAssistant, isUser, type AnyMessage } from "../lib/rpc";
import { relativeTime, truncate } from "../lib/format";
import { Drawer } from "./Drawer";

/**
 * Plain text of a turn: user messages carry `text`, assistant messages carry
 * `content` parts, so both are flattened to one searchable string.
 */
function messageText(m: AnyMessage): string {
  const loose = m as { text?: unknown; content?: unknown };
  if (typeof loose.text === "string") return loose.text;
  const content = Array.isArray(loose.content) ? loose.content : [];
  return content
    .map((p) => {
      const t = (p as { text?: unknown } | null)?.text;
      return typeof t === "string" ? t : "";
    })
    .join(" ")
    .trim();
}

/**
 * Conversation timeline: every user and assistant turn in order, with a jump
 * back to it and a fork at it.
 *
 * Jumping is a DOM lookup on `[data-message-id]`, which the feed stamps on each
 * rendered turn — the transcript is virtualised by turn grouping, so there is no
 * message-id-to-index map to consult instead.
 */
export function TimelineDrawer({
  messages,
  onJump,
  onForkAt,
  onClose,
}: {
  messages: AnyMessage[];
  onJump(messageID: string): void;
  onForkAt(messageID: string): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState("");

  const rows = useMemo(() => {
    const turns = messages.filter((m) => isUser(m) || isAssistant(m));
    const q = query.trim().toLowerCase();
    const filtered = q ? turns.filter((m) => messageText(m).toLowerCase().includes(q)) : turns;
    // Newest first: the common reason to open this is "where did we get to".
    return [...filtered].reverse();
  }, [messages, query]);

  return (
    <Drawer
      title="Timeline"
      onClose={onClose}
      toolbar={
        <input
          className="search"
          placeholder="Filter turns…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      }
    >
      {rows.length === 0 && (
        <div className="drawer-empty">
          {query.trim() ? "No turns match." : "Nothing in this conversation yet."}
        </div>
      )}
      <div className="timeline-list" role="listbox" aria-label="Conversation turns">
        {rows.map((m) => {
          const user = isUser(m);
          const text = messageText(m);
          return (
            <div key={m.id} className={`timeline-row${user ? " user" : ""}`}>
              <span className="timeline-role">{user ? "you" : "opencode"}</span>
              <span className="timeline-copy">
                <span className="timeline-text" title={text}>
                  {truncate(text.replace(/\s+/g, " ").trim() || "(no text)", 90)}
                </span>
                <span className="timeline-meta">{relativeTime(m.time.created)}</span>
              </span>
              <button
                type="button"
                className="rowicon"
                title="Jump to this turn"
                aria-label="Jump to this turn"
                onClick={() => onJump(m.id)}
              >
                ↓
              </button>
              <button
                type="button"
                className="rowicon"
                title="Fork the session so this turn is the last one carried over"
                aria-label="Fork from here"
                onClick={() => onForkAt(m.id)}
              >
                ⑂
              </button>
            </div>
          );
        })}
      </div>
    </Drawer>
  );
}
