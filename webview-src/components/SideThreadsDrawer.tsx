import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";

interface Props {
  /** The active session. Used for the list when this is a main session. */
  sessionID?: string;
  /** Set when the active session is itself a side thread; lists its main's threads. */
  mainSessionID?: string;
  onOpen(id: string, title?: string): void;
  onBackToMain(): void;
  onClose(): void;
}

interface SideThreadRow {
  id: string;
  title?: string;
  directory?: string;
  created?: number;
  updated?: number;
}

interface ListAnswer {
  available?: boolean;
  threads?: SideThreadRow[];
  message?: string;
}

function when(at: number | undefined): string {
  return typeof at === "number" && Number.isFinite(at) ? new Date(at).toLocaleString() : "";
}

/**
 * Persistent side threads (OpenCode 2.7.0, `side_threads` flag): follow-up
 * conversations forked from a session's context, kept separate from the main
 * transcript. `/side <question>` creates one and opens it; this drawer lists
 * the active session's threads (or its main session's, when inside one) and
 * offers the way back to the main chat.
 */
export function SideThreadsDrawer({
  sessionID,
  mainSessionID,
  onOpen,
  onBackToMain,
  onClose,
}: Props) {
  const listID = mainSessionID ?? sessionID;
  const [rows, setRows] = useState<SideThreadRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [hint, setHint] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const seqRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    if (!listID) {
      setRows([]);
      setAvailable(true);
      setHint(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await rpc.call<ListAnswer>("side.list", { sessionID: listID });
      if (seq !== seqRef.current) return;
      setAvailable(res?.available !== false);
      setHint(res?.available === false ? res.message : undefined);
      setRows(Array.isArray(res?.threads) ? res.threads : []);
      setError(undefined);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setRows([]);
      setAvailable(true);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [listID]);

  useEffect(() => {
    void load();
    return () => {
      seqRef.current += 1;
    };
  }, [load]);

  return (
    <Drawer
      title="Side threads"
      onClose={onClose}
      actions={
        <button
          type="button"
          className="chip"
          disabled={!listID || loading}
          title="Reload side threads"
          onClick={() => void load()}
        >
          refresh
        </button>
      }
    >
      <div className="usage-hint">
        Follow-up questions forked from this conversation's context, kept apart from the main chat.
        Type <code>/side &lt;question&gt;</code> in the composer to start one; <code>/btw</code>{" "}
        stays the one-shot question that leaves no transcript.
      </div>
      {mainSessionID && (
        <div className="settings-actions">
          <button type="button" className="chip primary" onClick={onBackToMain}>
            back to main session
          </button>
        </div>
      )}
      {!listID && (
        <div className="drawer-empty">
          No session selected. Open a conversation and type <code>/side &lt;question&gt;</code> to
          start a side thread from it.
        </div>
      )}
      {listID && !available && (
        <div className="usage-hint">
          {hint ?? "Side threads need OpenCode 2.7.0 or newer with the side_threads flag enabled."}
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}
      {listID && available && !error && rows.length === 0 && !loading && (
        <div className="drawer-empty">
          No side threads yet. Type <code>/side &lt;question&gt;</code> in this session to start one
          from its context.
        </div>
      )}
      {rows.map((row) => (
        <div key={row.id} className="shell-row">
          <div>
            <span className="shell-cmd">{row.title?.trim() || "Side thread"}</span>
          </div>
          <div className="shell-meta">
            {row.id}
            {when(row.updated ?? row.created) ? ` · ${when(row.updated ?? row.created)}` : ""}
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="chip"
              title="Open this side thread in its own editor tab"
              onClick={() => onOpen(row.id, row.title)}
            >
              open
            </button>
          </div>
        </div>
      ))}
    </Drawer>
  );
}
