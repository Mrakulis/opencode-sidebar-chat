import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";
import { AttachmentChip } from "./AttachmentPreview";
import { inboxActionLabels } from "../lib/inboxEdit";
import { toFollowUpItems, type FollowUpItem } from "../lib/inbox";

type InboxItem = FollowUpItem;

/**
 * Follow-up drawer: lists pending inbox items for a session and lets you steer
 * them into the current run, keep them queued, or cancel them.
 * Backed by V2 session.inbox.* (the delivery chip sets the default; this
 * drawer manages individual items).
 */
export function InboxDrawer({
  sessionId,
  busy,
  refreshTick,
  onClose,
  onEdit,
}: {
  sessionId: string;
  busy: boolean;
  /** Bumped by inbox.* events so the drawer live-refreshes while open. */
  refreshTick?: number;
  onClose(): void;
  onEdit?(item: InboxItem): void;
}) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  /** Only the newest load may apply, so a slow poll cannot resurrect a cancelled row. */
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const rows = await rpc.call<unknown>("inbox.list", { sessionID: sessionId });
      if (seq !== loadSeqRef.current) return;
      // Only genuine user follow-ups (the inbox also carries server-internal
      // synthetic/compaction/move items). Normalization lives in lib/inbox so
      // the drawer, feed ghosts, and edit transaction cannot drift.
      setItems(toFollowUpItems(rows));
      setError(undefined);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  // Fallback poll while drawer open (SSE may stall)
  useEffect(() => {
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
  }, [load]);

  const act = async (
    id: string,
    fn: "inbox.steer" | "inbox.queue" | "inbox.cancel",
  ): Promise<void> => {
    setBusyId(id);
    setError(undefined);
    try {
      await rpc.call(fn, { sessionID: sessionId, inboxID: id });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  const edit = (it: InboxItem): void => {
    if (!onEdit || it.delivery !== "queue") return;
    onEdit(it);
    onClose();
  };

  return (
    <Drawer
      title="Follow-ups"
      onClose={onClose}
      actions={
        <span className="micro" title="Steer enters the current run; Queue waits for the next turn">
          steer · queue
        </span>
      }
    >
      {error && <div className="composer-error">{error}</div>}
      {items.length === 0 && !error && <div className="drawer-empty">No waiting follow-ups.</div>}
      {items.map((it, index) => {
        const steering = it.delivery === "steer";
        const firstQueued =
          it.delivery === "queue" && !items.slice(0, index).some((row) => row.delivery === "queue");
        const labels = inboxActionLabels(it, busy, firstQueued);
        return (
          <div key={it.id} className="session-row">
            <div style={{ flex: 1, overflow: "hidden" }}>
              <div className="session-title">{it.text ?? `${it.type ?? "item"} (${it.id})`}</div>
              {it.files && it.files.length > 0 && (
                <div className="user-files">
                  {it.files.map((f, i) => (
                    <AttachmentChip
                      key={i}
                      file={{
                        uri: f.uri,
                        name: f.name,
                        mime: f.mime,
                        preview:
                          f.mime?.startsWith("image/") && f.uri.startsWith("data:image/")
                            ? f.uri
                            : undefined,
                      }}
                    />
                  ))}
                </div>
              )}
              <div className="session-meta follow-up-meta">
                <span>{it.type ?? "user"}</span>
                <span className={`delivery-state ${it.delivery}`}>
                  <span aria-hidden>{steering ? "↪" : "⏳"}</span>{" "}
                  {steering ? "Steering" : "Queued"}
                </span>
                <span className="delivery-explanation">
                  {steering
                    ? "enters the current run"
                    : busy
                      ? "waits until the current run ends"
                      : "starts when sent"}
                </span>
              </div>
            </div>
            <span className="inbox-actions">
              {onEdit && it.delivery === "queue" && (
                <button
                  type="button"
                  className="chip"
                  title="Edit this queued follow-up"
                  disabled={busyId === it.id}
                  onClick={() => edit(it)}
                >
                  ✎ edit
                </button>
              )}
              <button
                type="button"
                className={steering ? "chip danger" : "chip"}
                title={
                  steering
                    ? "Keep this follow-up queued until the current run ends"
                    : busy
                      ? "Steer this follow-up into the current run"
                      : firstQueued
                        ? "Send the next queued follow-up now"
                        : "Send this queued follow-up now"
                }
                disabled={busyId === it.id}
                onClick={() => void act(it.id, steering ? "inbox.queue" : "inbox.steer")}
              >
                {labels.primary}
              </button>
              <button
                type="button"
                className="chip danger"
                title="Remove this follow-up"
                disabled={busyId === it.id}
                onClick={() => void act(it.id, "inbox.cancel")}
              >
                {labels.secondary}
              </button>
            </span>
          </div>
        );
      })}
    </Drawer>
  );
}
