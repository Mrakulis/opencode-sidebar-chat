import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { describeTrigger, whenTime } from "../lib/automations";
import { Drawer } from "./Drawer";

interface Props {
  /** Active session, so the list can be scoped to it. */
  sessionID?: string;
  onClose(): void;
}

/**
 * One row as the daemon reports it: an automation (2.3.1+) or a schedule
 * (2.2.1-2.3.0). `src/automationRows.ts` normalises both server shapes into this
 * one, which is why the trigger is deliberately `unknown`: 2.3.1's is a union of
 * at/every/cron/event and an older schedule's is in/at/every/cron. This surface
 * does not author one - it only describes what the daemon already holds - so a
 * shape it has not seen is shown as-is rather than guessed at.
 */
interface AutomationRow {
  id: string;
  name?: string;
  status?: string;
  tz?: string;
  nextDueAt?: number;
  lastRunAt?: number;
  lastOutcome?: string;
  trigger?: unknown;
  timeout?: string;
  actionKind?: "prompt" | "code" | "shell";
  running?: boolean;
  kind?: "automation" | "schedule";
}

/**
 * Scheduled work: what the daemon will run on a timer, and whether it can.
 *
 * The daemon owns the timer, so an automation fires whether or not this window
 * is open; this panel exists so the primary desktop client is not blind to work
 * it cannot see. **It reads automations first and falls back to schedules**,
 * because 2.3.1 removed the schedule routes; `kind` says which answered, so the
 * hint names the command that actually creates one. Creation is not here: the
 * trigger vocabulary (at/every/cron/event plus a timezone) is what the daemon's
 * own command is for.
 */
export function SchedulesDrawer({ sessionID, onClose }: Props) {
  const [rows, setRows] = useState<AutomationRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [kind, setKind] = useState<"automation" | "schedule" | undefined>(undefined);
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<
    { id: string; name: string; timeout: string; supportsTimeout: boolean } | null
  >(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await rpc.call<{
        available?: boolean;
        kind?: "automation" | "schedule";
        rows?: AutomationRow[];
      }>("schedules.list", {
        ...(sessionID ? { sessionID } : {}),
      });
      setAvailable(res?.available !== false);
      setKind(res?.kind);
      setRows(Array.isArray(res?.rows) ? res.rows : []);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sessionID]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (id: string, action: "pause" | "resume" | "remove" | "run"): Promise<void> => {
    setBusyId(id);
    setError(undefined);
    try {
      const res =
        action === "remove"
          ? await rpc.call<{ ok?: boolean }>("schedules.remove", { id })
          : action === "run"
            ? await rpc.call<{ ok?: boolean }>("schedules.run", { id })
            : await rpc.call<{ ok?: boolean }>("schedules.set", { id, action });
      if (res?.ok === false) {
        setError("the daemon refused that change; it may already be gone");
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  const saveEdit = async (row: AutomationRow): Promise<void> => {
    if (!editing || editing.id !== row.id) return;
    const params: Record<string, unknown> = { id: row.id };
    const name = editing.name.trim();
    const originalName = row.name ?? "";
    if (name !== originalName) {
      if (!name) {
        setError("an automation name cannot be empty");
        return;
      }
      params.name = name;
    }
    if (editing.supportsTimeout) {
      const timeout = editing.timeout.trim();
      const originalTimeout = row.timeout ?? "";
      if (timeout !== originalTimeout) params.timeout = timeout === "" ? false : timeout;
    }
    if (Object.keys(params).length === 1) {
      setEditing(null);
      return;
    }
    setBusyId(row.id);
    setError(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean; message?: string }>("schedules.update", params);
      if (res?.ok === false) {
        setError(res.message ?? "the daemon refused that change; it may already be gone");
        return;
      }
      setEditing(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  const createCommand = kind === "schedule" ? "/schedule" : "/automation";

  return (
    <Drawer title="Automations" onClose={onClose}>
      <div className="usage-hint">
        These run on the daemon's own timer, so they fire whether or not this window is open.
        Creating one still happens through <code>{createCommand}</code>; this panel lists, edits,
        pauses, runs and removes them.
      </div>
      {!available && (
        <div className="usage-hint">
          This daemon serves neither automations nor schedules. Automations need OpenCode 2.3.1 or
          newer and schedules 2.2.1 or newer; both are opt-in through the <code>automations</code>{" "}
          (or <code>experimental.schedules</code>) config key.
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}
      {rows.length === 0 ? (
        <div className="usage-hint">{available ? "Nothing is scheduled." : "Nothing to show."}</div>
      ) : (
        rows.map((row) => (
          <div key={row.id} className="shell-row">
            <div>
              <span className={`chip ${row.status === "active" ? "on" : ""}`}>
                {row.status ?? "unknown"}
              </span>{" "}
              <span className="shell-cmd">{row.name ?? row.id}</span>
            </div>
            <div className="shell-meta">
              {describeTrigger(row.trigger, row.tz)}
              {row.nextDueAt ? ` · next ${whenTime(row.nextDueAt)}` : ""}
              {row.lastRunAt ? ` · last ${whenTime(row.lastRunAt)}` : ""}
              {row.lastOutcome ? ` · ${row.lastOutcome}` : ""}
              {row.timeout ? ` · timeout ${row.timeout}` : ""}
              {row.running ? " · running now" : ""}
            </div>
            {editing?.id === row.id ? (
              <div className="settings-actions">
                <input
                  className="search"
                  aria-label="Automation name"
                  placeholder="name"
                  value={editing.name}
                  onChange={(e) =>
                    setEditing((current) =>
                      current ? { ...current, name: e.target.value } : current,
                    )
                  }
                />
                {editing.supportsTimeout && (
                  <input
                    className="search"
                    aria-label="Automation timeout"
                    placeholder="no limit; e.g. 10 minutes"
                    value={editing.timeout}
                    onChange={(e) =>
                      setEditing((current) =>
                        current ? { ...current, timeout: e.target.value } : current,
                      )
                    }
                  />
                )}
                <button
                  type="button"
                  className="chip primary"
                  disabled={busyId === row.id}
                  onClick={() => void saveEdit(row)}
                >
                  save
                </button>
                <button type="button" className="chip" onClick={() => setEditing(null)}>
                  cancel
                </button>
              </div>
            ) : (
              <div className="settings-actions">
                {kind === "automation" && (
                  <button
                    type="button"
                    className="chip"
                    disabled={busyId === row.id}
                    onClick={() =>
                      setEditing({
                        id: row.id,
                        name: row.name ?? "",
                        timeout: row.timeout ?? "",
                        supportsTimeout: row.actionKind === "code" || row.actionKind === "shell",
                      })
                    }
                  >
                    edit
                  </button>
                )}
                {kind === "automation" && (
                  <button
                    type="button"
                    className="chip"
                    disabled={busyId === row.id || row.running === true}
                    title="Run this automation now; its schedule does not move"
                    onClick={() => void act(row.id, "run")}
                  >
                    {row.running ? "running" : "run now"}
                  </button>
                )}
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id}
                  onClick={() => void act(row.id, "pause")}
                >
                  pause
                </button>
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id}
                  onClick={() => void act(row.id, "resume")}
                >
                  resume
                </button>
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id}
                  onClick={() => void act(row.id, "remove")}
                >
                  remove
                </button>
              </div>
            )}
          </div>
        ))
      )}
    </Drawer>
  );
}
