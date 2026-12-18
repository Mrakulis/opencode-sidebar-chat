import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";

interface Props {
  directory?: string;
  onClose(): void;
}

interface SecretRow {
  id?: string;
  name: string;
  scope: string;
  projectID?: string;
  timeCreated?: number;
  timeUpdated?: number;
}

/**
 * Daemon environment secrets (2.5.1, behind `experimental.env_secrets`):
 * named values injected into tool environments, by global/project scope.
 *
 * This surface lists names and scopes only. A value is typed here, sent to
 * the host in the set call, and never rendered, logged or read back: the
 * host answers summaries through `secretRows`, which cannot carry a value
 * (measured on 2.5.1 by `scripts/context-routes-probe.mjs`). With the flag
 * off the daemon answers 403, which renders as unavailable below rather
 * than as an empty list.
 */
export function SecretsDrawer({ directory, onClose }: Props) {
  const [rows, setRows] = useState<SecretRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [scope, setScope] = useState<"global" | "project">("global");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);
  /** Row key awaiting a second click: secrets cannot be read back or undone. */
  const [armedRemove, setArmedRemove] = useState<string | undefined>(undefined);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await rpc.call<{ available?: boolean; rows?: SecretRow[] }>("secrets.list", {});
      setAvailable(res?.available !== false);
      setRows(Array.isArray(res?.rows) ? res.rows : []);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (): Promise<void> => {
    const cleanName = name.trim();
    if (!cleanName || !value) return;
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean }>("secrets.set", {
        name: cleanName,
        value,
        scope,
        ...(directory ? { directory } : {}),
      });
      if (res?.ok === false) {
        setError("The daemon refused that secret; it may be unavailable on this build.");
        return;
      }
      setValue("");
      setName("");
      setNote(`Saved ${cleanName} (${scope}). Its value is not shown here.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (row: SecretRow): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean }>("secrets.remove", {
        name: row.name,
        scope: row.scope,
        ...(row.projectID ? { projectID: row.projectID } : {}),
        ...(directory ? { directory } : {}),
      });
      if (res?.ok === false) {
        setError("The daemon refused to remove that secret.");
        return;
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer title="Environment secrets" onClose={onClose}>
      <div className="usage-hint">
        Named values the daemon injects into tool environments. This panel shows names and scopes
        only; a value is never read back or displayed.
      </div>
      {!available && (
        <div className="usage-hint">
          Environment secrets are off on this daemon. Turn on <code>experimental.env_secrets</code>{" "}
          in your OpenCode config to use them.
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}
      {note && <div className="usage-hint">{note}</div>}
      {available && rows.length === 0 && <div className="usage-hint">No secrets stored.</div>}
      {rows.map((row) => {
        const rowKey = `${row.scope}:${row.projectID ?? ""}:${row.name}`;
        return (
          <div key={rowKey} className="shell-row">
            <div>
              <span className="chip">{row.scope}</span>{" "}
              <span className="shell-cmd">{row.name}</span>
              {row.projectID && <span className="micro"> · project {row.projectID}</span>}
            </div>
            <div className="settings-actions">
              {armedRemove === rowKey ? (
                <>
                  <button
                    type="button"
                    className="chip danger"
                    disabled={busy}
                    title={`Permanently delete ${row.name}`}
                    onClick={() => {
                      setArmedRemove(undefined);
                      void remove(row);
                    }}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    className="chip"
                    disabled={busy}
                    onClick={() => setArmedRemove(undefined)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="chip"
                  disabled={busy}
                  title={`Remove ${row.name}`}
                  onClick={() => setArmedRemove(rowKey)}
                >
                  remove
                </button>
              )}
            </div>
          </div>
        );
      })}
      {available && (
        <div className="shell-row">
          <div className="shell-run">
            <input
              className="search shell-input"
              placeholder="NAME"
              value={name}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setName(e.target.value)}
            />
            <input
              className="search shell-input"
              type="password"
              placeholder="value (never shown again)"
              value={value}
              autoComplete="off"
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
              }}
            />
            <select
              className="search"
              aria-label="Secret scope"
              value={scope}
              onChange={(e) => setScope(e.target.value === "project" ? "project" : "global")}
            >
              <option value="global">global</option>
              <option value="project">this project</option>
            </select>
            <button
              type="button"
              className="chip primary"
              disabled={busy || !name.trim() || !value}
              onClick={() => void save()}
            >
              {busy ? "saving…" : "save secret"}
            </button>
          </div>
          <div className="shell-meta">
            Project scope resolves through the current workspace folder; with no folder open there
            is nothing to scope it to.
          </div>
        </div>
      )}
    </Drawer>
  );
}
