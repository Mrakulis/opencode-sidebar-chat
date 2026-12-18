import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { formatCost, formatTokens, relativeTime, toolTitle, truncate } from "../lib/format";
import { isSubagentActive } from "../lib/subagents";
import { Drawer } from "./Drawer";
import { Icon } from "./icons";

/** Minimal shape the inspector needs (mirrors SessionSummary). */
export interface SubagentInfo {
  id: string;
  title?: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  time: { created: number; updated: number; idle?: number; archived?: number };
}

type ReasoningMode = "hide" | "collapsed" | "expanded";

interface Props {
  subagents: SubagentInfo[];
  initialId?: string;
  showReasoning: ReasoningMode;
  onClose(): void;
  /** Launchable agents (primary + all modes), for the launch bar. */
  agents?: Array<{ id: string; name: string }>;
  /** The parent conversation a launched subagent hangs off. */
  parentID?: string;
  onLaunched?(sessionID: string): void;
}

interface TailPart {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
  };
}

interface TailTool {
  id: string;
  name: string;
  status: string;
  input: Record<string, unknown>;
  output?: string;
}

interface TailMessage {
  id?: string;
  type: string;
  finish?: string;
  time?: { created?: number };
  parts: TailPart[];
}

function toolFromPart(part: TailPart, index: number): TailTool | undefined {
  if (part.type !== "tool" || typeof part.name !== "string") return undefined;
  const output = (part.state?.content ?? [])
    .filter((content) => content.type === "text")
    .map((content) => content.text ?? "")
    .join("\n")
    .trim();
  return {
    id: part.id ?? `${part.name}-${index}`,
    name: part.name,
    status: part.state?.status ?? "unknown",
    input: part.state?.input ?? {},
    output: output || undefined,
  };
}

/** Keep the visible tail chronological, with unknown-time messages at the end. */
function chronologicalTail(messages: TailMessage[]): TailMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const at = a.message.time?.created;
      const bt = b.message.time?.created;
      if (at === undefined && bt === undefined) return a.index - b.index;
      if (at === undefined) return 1;
      if (bt === undefined) return -1;
      return at - bt || a.index - b.index;
    })
    .map(({ message }) => message)
    .slice(-40);
}

/** Match the main feed's user-start/assistant-follow conversation turns. */
function groupTail(messages: TailMessage[]): TailMessage[][] {
  const turns: TailMessage[][] = [];
  for (const message of messages) {
    if (message.type === "user" || turns.length === 0) turns.push([message]);
    else turns[turns.length - 1]!.push(message);
  }
  return turns;
}

function SubagentReasoning({
  text,
  mode,
  busy,
}: {
  text: string;
  mode: ReasoningMode;
  busy: boolean;
}) {
  const [open, setOpen] = useState(mode === "expanded");
  // Same rule as the feed: the setting alone decides, so `collapsed` stays shut
  // while the subagent streams and after it ends. `busy` only labels the block.
  useEffect(() => {
    setOpen(mode === "expanded");
  }, [mode]);
  if (mode === "hide" || !text.trim()) return null;
  return (
    <details
      className="subagent-reasoning"
      open={open}
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary>
        thinking{busy ? " · streaming" : ""}
        {busy && <span className="reasoning-caret" aria-hidden />}
      </summary>
      <div className="subagent-reasoning-body">{text}</div>
    </details>
  );
}

function SubagentToolCard({ tool }: { tool: TailTool }) {
  const [open, setOpen] = useState(false);
  const detail = tool.output ?? JSON.stringify(tool.input, null, 2) ?? "";
  const hasDetail = detail.length > 0 && detail !== "{}";
  const status = tool.status === "streaming" ? "running" : tool.status;
  const icon = status === "error" ? "close" : status === "completed" ? "check" : "refresh";
  return (
    <details
      className={`subagent-tool-card ${status}`}
      open={open}
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary>
        <span className="subagent-tool-title">
          <Icon name={icon} size={12} />
          <span>{toolTitle(tool.name, tool.input)}</span>
        </span>
        <span className="subagent-tool-status">{status}</span>
      </summary>
      {hasDetail && <pre className="subagent-tool-detail">{truncate(detail, 1200)}</pre>}
    </details>
  );
}

function SubagentMessageParts({
  message,
  reasoningMode,
  busy,
}: {
  message: TailMessage;
  reasoningMode: ReasoningMode;
  busy: boolean;
}) {
  return (
    <div className="subagent-message-parts">
      {message.parts.map((part, index) => {
        if (part.type === "text" && part.text?.trim()) {
          return (
            <div key={`text-${index}`} className="subagent-chat-text">
              {part.text}
            </div>
          );
        }
        if (part.type === "reasoning" && part.text) {
          return (
            <SubagentReasoning
              key={`reasoning-${index}`}
              text={part.text}
              mode={reasoningMode}
              busy={busy}
            />
          );
        }
        if (part.type === "tool") {
          const tool = toolFromPart(part, index);
          return tool ? <SubagentToolCard key={`tool-${tool.id}`} tool={tool} /> : null;
        }
        return null;
      })}
      {message.parts.length === 0 && message.finish && (
        <div className="subagent-chat-text">{message.finish}</div>
      )}
    </div>
  );
}

/**
 * Subagent Execution Inspector: live tail of a child session's messages,
 * its bound model/agent, token usage, and a Terminate (interrupt) control.
 * Polls messages.list while open — child-session events are not routed to
 * the main feed, and polling matches the main feed's fallback behavior.
 */
export function SubagentsDrawer({
  subagents,
  initialId,
  showReasoning,
  onClose,
  agents = [],
  parentID,
  onLaunched,
}: Props) {
  const [selected, setSelected] = useState<string | undefined>(() => initialId ?? subagents[0]?.id);
  const [tail, setTail] = useState<TailMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [terminating, setTerminating] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [showTailJump, setShowTailJump] = useState(false);
  const [launchAgent, setLaunchAgent] = useState("");
  const [launchText, setLaunchText] = useState("");
  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | undefined>(undefined);
  const tailRef = useRef<HTMLDivElement>(null);
  const tailPinnedRef = useRef(true);
  const tailLastTopRef = useRef(0);

  const current = subagents.find((s) => s.id === selected) ?? subagents[0];
  const currentIDRef = useRef<string | undefined>(current?.id);
  currentIDRef.current = current?.id;
  const activeCount = subagents.filter(isSubagentActive).length;
  const currentActive = current ? isSubagentActive(current) : false;

  /**
   * Launch a child session under the parent and start it with the task. This is
   * the same two calls the TUI makes, so the child shows up in the list above
   * once the server reports it.
   */
  const launch = async (): Promise<void> => {
    if (!parentID || launchText.trim().length === 0) return;
    setLaunchBusy(true);
    setLaunchError(undefined);
    try {
      const child = await rpc.call<{ id?: string }>("subagent.launch", {
        parentID,
        text: launchText.trim(),
        ...(launchAgent ? { agent: launchAgent } : {}),
      });
      setLaunchText("");
      if (child?.id) {
        setSelected(child.id);
        onLaunched?.(child.id);
      }
    } catch (e) {
      setLaunchError(e instanceof Error ? e.message : String(e));
    } finally {
      setLaunchBusy(false);
    }
  };

  const refreshTail = useCallback(async (sessionID: string | undefined) => {
    if (!sessionID) return;
    try {
      const rows = await rpc.call<
        Array<{
          id?: string;
          type?: string;
          text?: string;
          finish?: string;
          content?: TailPart[];
          time?: { created?: number };
        }>
      >("messages.list", { sessionID });
      // Drop a late answer for a subagent that is no longer selected: it would
      // otherwise render (and drive Terminate) under the new selection's header.
      if (currentIDRef.current !== sessionID) return;
      const shaped = chronologicalTail(
        rows.map((m) => {
          const content = Array.isArray(m.content)
            ? m.content
            : typeof m.text === "string"
              ? [{ type: "text", text: m.text }]
              : [];
          return {
            id: m.id,
            type: m.type ?? "?",
            finish: m.finish,
            time: m.time,
            parts: content.filter(
              (part): part is TailPart =>
                part.type === "text" || part.type === "reasoning" || part.type === "tool",
            ),
          };
        }),
      );
      setTail(shaped);
      const assistants = shaped.filter((m) => m.type === "assistant");
      const last = assistants[assistants.length - 1];
      // Busy only when an assistant turn is actually open. An empty tail
      // (or text-only steps with no assistant message yet) is NOT busy —
      // otherwise ■ Terminate shows with nothing to interrupt.
      setBusy(last != null && last.finish === undefined);
    } catch {
      /* transient */
    }
  }, []);

  useEffect(() => {
    tailPinnedRef.current = true;
    tailLastTopRef.current = 0;
    setTail([]);
    setBusy(false);
    setError(undefined);
    setShowTailJump(false);
  }, [current?.id]);

  useEffect(() => {
    void refreshTail(current?.id);
    if (!current || !currentActive) return;
    const id = setInterval(() => void refreshTail(current.id), 1500);
    return () => clearInterval(id);
  }, [current?.id, currentActive, refreshTail]);

  // Poll updates should follow the live tail only while the reader is already
  // at the bottom. Scrolling up detaches the tail so old output can be read
  // without the next 1.5s poll yanking it away. Re-attach whenever the selected
  // subagent changes, because the scroll node may mount after the first render.
  useEffect(() => {
    const el = tailRef.current;
    if (!el) return;
    const onScroll = (): void => {
      const topChanged = el.scrollTop !== tailLastTopRef.current;
      tailLastTopRef.current = el.scrollTop;
      if (!topChanged) return;
      const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
      const pinned = distance <= 48;
      tailPinnedRef.current = pinned;
      setShowTailJump(!pinned);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [current?.id]);

  useEffect(() => {
    const el = tailRef.current;
    if (!el || !tailPinnedRef.current) {
      if (el && !tailPinnedRef.current) setShowTailJump(true);
      return;
    }
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
      tailLastTopRef.current = el.scrollTop;
      setShowTailJump(false);
    });
  }, [tail]);

  const terminate = async (): Promise<void> => {
    if (!current || terminating) return;
    setTerminating(true);
    setError(undefined);
    try {
      await rpc.call("prompt.interrupt", { sessionID: current.id });
      await refreshTail(current.id);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTerminating(false);
    }
  };

  const tailTurns = groupTail(tail);
  const latestMessageId = tail[tail.length - 1]?.id;

  return (
    <Drawer
      title="Subagents"
      className="subagents-drawer"
      onClose={onClose}
      actions={
        <span className="subagent-count">
          <span className={`subagent-status-dot${activeCount > 0 ? " active" : ""}`} />
          {activeCount} active
        </span>
      }
      footer={
        <div className="subagent-footer">
          <Icon name="cpu" size={13} />
          <span>Child sessions stay attached to this parent conversation.</span>
        </div>
      }
    >
      <div className="subagent-inspector">
        {parentID && (
          <div className="subagent-launch">
            <select
              className="search"
              aria-label="Subagent"
              value={launchAgent}
              onChange={(e) => setLaunchAgent(e.target.value)}
            >
              <option value="">default agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <input
              className="search"
              placeholder="task for the subagent…"
              value={launchText}
              onChange={(e) => setLaunchText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void launch();
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={launchBusy || launchText.trim().length === 0}
              onClick={() => void launch()}
            >
              {launchBusy ? "launching…" : "Launch"}
            </button>
          </div>
        )}
        {launchError && <div className="composer-error">{launchError}</div>}
        {subagents.length === 0 ? (
          <div className="subagent-empty">
            <span className="subagent-empty-icon">
              <Icon name="cpu" size={22} />
            </span>
            <strong>No subagent runs yet</strong>
            <span>Agent and task subagents will appear here while they work.</span>
          </div>
        ) : (
          <>
            <div className="subagent-list" role="listbox" aria-label="Subagent runs">
              {subagents.map((s) => {
                const active = isSubagentActive(s);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`subagent-row${current?.id === s.id ? " selected" : ""}`}
                    role="option"
                    aria-selected={current?.id === s.id}
                    onClick={() => setSelected(s.id)}
                  >
                    <span className={`subagent-status-dot${active ? " active" : ""}`} />
                    <span className="subagent-row-copy">
                      <strong>{s.title || s.agent || "subagent"}</strong>
                      <small>
                        {s.agent ?? "agent"}
                        {s.model ? ` · ${s.model.providerID}/${s.model.id}` : ""}
                      </small>
                    </span>
                    <span className={`subagent-row-state${active ? " active" : ""}`}>
                      {active ? "Running" : "Finished"}
                    </span>
                  </button>
                );
              })}
            </div>

            {current && (
              <section className="subagent-detail" aria-label="Selected subagent">
                <header className="subagent-detail-head">
                  <div className="subagent-detail-title">
                    <span className="subagent-eyebrow">Selected run</span>
                    <h2>{current.title || current.agent || "Subagent"}</h2>
                    <span>
                      {current.agent ?? "agent"}
                      {current.model ? ` · ${current.model.providerID}/${current.model.id}` : ""}
                    </span>
                  </div>
                  <span className={`subagent-status-badge${currentActive ? " active" : ""}`}>
                    {currentActive ? "Active" : "Finished"}
                  </span>
                </header>

                <div className="subagent-stats">
                  <div>
                    <span>Tokens</span>
                    <strong>
                      {formatTokens(
                        (current.tokens?.input ?? 0) +
                          (current.tokens?.output ?? 0) +
                          (current.tokens?.reasoning ?? 0),
                      )}
                    </strong>
                  </div>
                  <div>
                    <span>Cost</span>
                    <strong>{formatCost(current.cost ?? 0)}</strong>
                  </div>
                  <div>
                    <span>Started</span>
                    <strong>{relativeTime(current.time.created)}</strong>
                  </div>
                </div>

                <div className="subagent-output-head">
                  <div>
                    <span className="subagent-eyebrow">Output</span>
                    <strong>Live tail</strong>
                  </div>
                  {currentActive && busy && (
                    <button
                      type="button"
                      className="danger subagent-terminate"
                      disabled={terminating}
                      title="Interrupt this subagent run"
                      onClick={() => void terminate()}
                    >
                      {terminating ? "Stopping…" : "Terminate"}
                    </button>
                  )}
                </div>
                {error && <div className="composer-error subagent-error">{error}</div>}
                <div className="subagent-tail">
                  <div ref={tailRef} className="subagent-tail-scroll">
                    {tailTurns.length === 0 ? (
                      <div className="subagent-tail-empty">Waiting for output…</div>
                    ) : (
                      tailTurns.map((turn, turnIndex) => (
                        <section
                          key={turn[0]?.id ?? `turn-${turnIndex}`}
                          className={`subagent-chat-turn${turnIndex > 0 ? " separated" : ""}`}
                        >
                          {turn.map((m, messageIndex) => (
                            <div
                              key={m.id ?? `${turnIndex}-${messageIndex}`}
                              className={`subagent-tail-message ${m.type}`}
                            >
                              <span className="subagent-tail-label">
                                {m.type === "user" ? "You" : "Agent"}
                              </span>
                              <SubagentMessageParts
                                message={m}
                                reasoningMode={showReasoning}
                                busy={busy && m.id === latestMessageId}
                              />
                            </div>
                          ))}
                        </section>
                      ))
                    )}
                  </div>
                  {showTailJump && (
                    <button
                      type="button"
                      className="jump subagent-tail-jump"
                      onClick={() => {
                        const el = tailRef.current;
                        if (!el) return;
                        tailPinnedRef.current = true;
                        setShowTailJump(false);
                        el.scrollTop = el.scrollHeight;
                        tailLastTopRef.current = el.scrollTop;
                      }}
                    >
                      ↓ Latest output
                    </button>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
