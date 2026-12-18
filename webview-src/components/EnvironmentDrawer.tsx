import { useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";

interface Props {
  sessionID: string;
  onClose(): void;
}

interface Row {
  key: string;
  value: string;
}

/**
 * Session environment variables.
 *
 * `PUT /api/session/{id}/environment` replaces the session's variable set and
 * there is no route that reads it back (verified: the API reference lists only
 * the PUT, and `SessionInfo` carries no environment field), so this drawer can
 * not show what it is about to overwrite. It says so instead of implying a
 * state it cannot resolve, and it sends nothing until the user saves.
 */
export function EnvironmentDrawer({ sessionID, onClose }: Props) {
  const [rows, setRows] = useState<Row[]>([{ key: "", value: "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  /** Two-step save: the write replaces the whole set and cannot be read back. */
  const [confirming, setConfirming] = useState(false);

  const setRow = (index: number, patch: Partial<Row>): void => {
    setSaved(false);
    setConfirming(false);
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const save = async (): Promise<void> => {
    const variables: Record<string, string> = {};
    for (const row of rows) {
      const key = row.key.trim();
      if (key.length === 0) continue; // an empty row is not a variable
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        setError(`"${key}" is not a valid environment variable name`);
        return;
      }
      variables[key] = row.value;
    }
    setBusy(true);
    setError(undefined);
    try {
      await rpc.call("session.environment", { sessionID, variables });
      setSaved(true);
      setConfirming(false);
      // Keep the drawer open briefly so the confirmation is actually visible.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      title="session environment"
      onClose={onClose}
      footer={
        <div className="env-actions">
          <button
            type="button"
            className={confirming ? "chip danger" : "chip primary"}
            disabled={busy}
            title={
              confirming
                ? "Confirm: this replaces every variable the session already has"
                : "Send these variables to the server for this session"
            }
            onClick={() => {
              if (!confirming) {
                setConfirming(true);
                return;
              }
              void save();
            }}
          >
            {busy ? "saving…" : confirming ? "confirm replace" : "save"}
          </button>
          {confirming && (
            <button
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              cancel
            </button>
          )}
          <button
            type="button"
            className="chip"
            onClick={() => {
              setSaved(false);
              setConfirming(false);
              setRows((r) => [...r, { key: "", value: "" }]);
            }}
          >
            add row
          </button>
        </div>
      }
    >
      {error && <div className="shell-error">{error}</div>}
      {saved && <div className="usage-hint">Saved.</div>}
      <div className="usage-hint">
        These variables apply to this session's tools. Saving <strong>replaces</strong> whatever set
        the session already carries: the API can write this but cannot read it back, so this drawer
        cannot show the current values first. Values from your OpenCode config still apply
        underneath.
      </div>
      {rows.map((row, index) => (
        <div key={index} className="model-row env-row">
          <input
            className="search env-key"
            placeholder="NAME"
            value={row.key}
            spellCheck={false}
            onChange={(e) => setRow(index, { key: e.target.value })}
          />
          <input
            className="search env-value"
            placeholder="value"
            value={row.value}
            spellCheck={false}
            onChange={(e) => setRow(index, { value: e.target.value })}
          />
          <button
            type="button"
            className="chip"
            title="Remove this row"
            onClick={() => {
              setSaved(false);
              setRows((prev) => prev.filter((_, i) => i !== index));
            }}
          >
            remove
          </button>
        </div>
      ))}
    </Drawer>
  );
}
