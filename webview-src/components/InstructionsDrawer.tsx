import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";
import { SkeletonRows } from "./Loading";

interface Entry {
  key: string;
  value: unknown;
}

/**
 * Project instructions (rules) editor backed by the V2
 * session.instructions.entry endpoints — the GUI home of `/init`.
 */
export function InstructionsDrawer({
  sessionId,
  onClose,
  refreshTick = 0,
}: {
  sessionId: string;
  onClose(): void;
  refreshTick?: number;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef<Record<string, string>>({});
  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);
  const [focusKey, setFocusKey] = useState<string | undefined>(undefined);
  const [newKey, setNewKey] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [dirtyKeys, setDirtyKeys] = useState<Set<string>>(new Set());
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const updateDirty = useCallback((updater: (previous: Set<string>) => Set<string>) => {
    setDirtyKeys((previous) => {
      const next = updater(previous);
      dirtyKeysRef.current = next;
      return next;
    });
  }, []);
  const [savingKeys, setSavingKeys] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await rpc.call<Array<Record<string, unknown>>>("instructions.list", {
        sessionID: sessionId,
      });
      const list = rows
        .map((r) => ({
          key: typeof r.key === "string" ? r.key : "",
          value: r.value,
        }))
        .filter((r) => r.key.length > 0);
      const serverKeys = new Set(list.map((e) => e.key));
      // Keep a locally added rule whose save has not landed on the server yet
      // instead of replacing the list with the older server view.
      setEntries((previous) => [
        ...list,
        ...previous.filter((e) => !serverKeys.has(e.key) && dirtyKeysRef.current.has(e.key)),
      ]);
      const serverDrafts = Object.fromEntries(
        list.map((e) => [e.key, typeof e.value === "string" ? e.value : JSON.stringify(e.value)]),
      );
      setDrafts((previous) => {
        const next: Record<string, string> = { ...serverDrafts };
        for (const key of dirtyKeysRef.current) {
          const kept = previous[key];
          if (kept !== undefined) next[key] = kept;
        }
        return next;
      });
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [sessionId, updateDirty]);

  useEffect(() => {
    void load();
  }, [load]);

  // Auto-refresh on session.instructions.updated (event router bump).
  useEffect(() => {
    if (refreshTick > 0) void load();
  }, [refreshTick, load]);

  const save = async (key: string, rawOverride?: string): Promise<void> => {
    const raw = rawOverride ?? drafts[key] ?? "";
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      /* keep as string */
    }
    setSavingKeys((previous) => new Set(previous).add(key));
    setError(undefined);
    try {
      await rpc.call("instructions.put", { sessionID: sessionId, key, value });
      // Clear dirty only when the draft still equals what was saved: typing
      // while the save was in flight keeps the newer text marked unsaved.
      if ((draftsRef.current[key] ?? "") === raw) {
        updateDirty((previous) => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  };

  const remove = async (key: string): Promise<void> => {
    try {
      await rpc.call("instructions.remove", { sessionID: sessionId, key });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Drawer title="Instructions" onClose={onClose}>
      {error && <div className="composer-error">{error}</div>}
      {loading && entries.length === 0 && !error && (
        <SkeletonRows rows={4} label="Loading instructions" />
      )}
      {!loading && entries.length === 0 && !error && (
        <div className="drawer-empty">No custom instructions yet. Add a rule below.</div>
      )}
      {entries.map((e) => (
        <div className="instruction-entry" key={e.key}>
          <div className="instruction-entry-head">
            <code className="perm-res instruction-key">{e.key}</code>
            <span className="instruction-state" aria-live="polite">
              {savingKeys.has(e.key) ? "Saving…" : dirtyKeys.has(e.key) ? "Unsaved" : "Saved"}
            </span>
            <button
              type="button"
              className="iconbtn instruction-delete"
              title={`Delete ${e.key}`}
              aria-label={`Delete ${e.key}`}
              onClick={() => void remove(e.key)}
            >
              ×
            </button>
          </div>
          <textarea
            className="search instruction-value"
            rows={3}
            value={drafts[e.key] ?? ""}
            autoFocus={focusKey === e.key}
            onChange={(ev) => {
              setDrafts((d) => ({ ...d, [e.key]: ev.target.value }));
              updateDirty((previous) => new Set(previous).add(e.key));
            }}
            onBlur={() => {
              if (dirtyKeys.has(e.key)) void save(e.key);
            }}
          />
        </div>
      ))}
      <div className="instruction-new-row">
        <input
          className="search"
          placeholder="new-rule-key"
          value={newKey}
          onChange={(ev) => setNewKey(ev.target.value)}
        />
        <button
          type="button"
          className="primary"
          disabled={!newKey.trim()}
          onClick={() => {
            const key = newKey.trim();
            if (!key) return;
            setDrafts((d) => ({ ...d, [key]: "" }));
            updateDirty((previous) => new Set(previous).add(key));
            setEntries((list) => [...list.filter((x) => x.key !== key), { key, value: "" }]);
            // Persist the entry immediately. Passing the raw value avoids
            // losing the new empty rule while React state updates.
            void save(key, "");
            setFocusKey(key);
            setNewKey("");
          }}
        >
          Add
        </button>
      </div>
    </Drawer>
  );
}
