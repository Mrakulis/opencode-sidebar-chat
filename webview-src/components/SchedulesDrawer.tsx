import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { describeTrigger, whenTime } from "../lib/automations";
import { Drawer } from "./Drawer";

interface Props {
  /** Active session, so the list can be scoped to it. */
  sessionID?: string;
  onClose(): void;
}

interface ActionInfo {
  type: "prompt" | "code" | "shell";
  prompt?: string;
  command?: string;
  code?: string;
  to?: unknown;
  args?: unknown;
}

/**
 * One row as the daemon reports it: an automation (2.3.1+) or a schedule
 * (2.2.1-2.3.0). `src/automationRows.ts` normalises both server shapes into this
 * one, which is why the trigger is deliberately `unknown`: 2.3.1's is a union of
 * at/every/cron/event and an older schedule's is in/at/every/cron.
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
  action?: ActionInfo;
  expires?: number;
  running?: boolean;
  kind?: "automation" | "schedule";
}

type TriggerType = "every" | "cron" | "at" | "event";
type ActionType = "prompt" | "shell" | "code";

/** What the create/edit form holds. For an existing row, `id` is set. */
interface Draft {
  id?: string;
  name: string;
  triggerType: TriggerType;
  every: string;
  cron: string;
  at: string;
  tz: string;
  eventServer: string;
  eventName: string;
  eventArgs: string;
  actionType: ActionType;
  prompt: string;
  command: string;
  code: string;
  timeout: string;
  expires: string;
  clearExpires: boolean;
  hasExpires: boolean;
  to?: unknown;
  actionArgs?: unknown;
}

function blankDraft(): Draft {
  return {
    name: "",
    triggerType: "every",
    every: "",
    cron: "",
    at: "",
    tz: "",
    eventServer: "",
    eventName: "",
    eventArgs: "",
    actionType: "prompt",
    prompt: "",
    command: "",
    code: "",
    timeout: "",
    expires: "",
    clearExpires: false,
    hasExpires: false,
  };
}

function draftFromRow(row: AutomationRow): Draft {
  const draft = blankDraft();
  draft.id = row.id;
  draft.name = row.name ?? "";
  const trigger = row.trigger as Record<string, unknown> | undefined;
  const type = trigger?.type;
  if (type === "event") {
    draft.triggerType = "event";
    if (typeof trigger?.server === "string") draft.eventServer = trigger.server;
    if (typeof trigger?.event === "string") draft.eventName = trigger.event;
    if (trigger?.args !== undefined) {
      try {
        draft.eventArgs = JSON.stringify(trigger.args);
      } catch {
        /* keep blank */
      }
    }
  } else if (type === "every" || type === "cron" || type === "at") {
    draft.triggerType = type;
    if (typeof trigger?.[type] === "string") draft[type] = trigger[type];
    if (typeof trigger?.tz === "string") draft.tz = trigger.tz;
  }
  const action = row.action;
  if (action) {
    draft.actionType = action.type;
    if (action.prompt !== undefined) draft.prompt = action.prompt;
    if (action.command !== undefined) draft.command = action.command;
    if (action.code !== undefined) draft.code = action.code;
    if (action.to !== undefined) draft.to = action.to;
    if (action.args !== undefined) draft.actionArgs = action.args;
  }
  draft.timeout = row.timeout ?? "";
  draft.hasExpires = typeof row.expires === "number" && Number.isFinite(row.expires);
  return draft;
}

function supportsTimeout(action: ActionType): boolean {
  return action === "code" || action === "shell";
}

/** Turn the draft into the RPC payload, or a plain sentence for the form. */
function buildTrigger(draft: Draft): { ok: true; trigger: unknown } | { ok: false; error: string } {
  const tz = draft.tz.trim();
  if (draft.triggerType === "event") {
    const server = draft.eventServer.trim();
    const event = draft.eventName.trim();
    if (!server || !event)
      return { ok: false, error: "An event trigger needs a server and an event." };
    let args: unknown;
    if (draft.eventArgs.trim()) {
      try {
        args = JSON.parse(draft.eventArgs);
      } catch {
        return { ok: false, error: "Event args must be valid JSON." };
      }
    }
    return {
      ok: true,
      trigger: { type: "event", server, event, ...(args !== undefined ? { args } : {}) },
    };
  }
  const field = draft.triggerType;
  const value = draft[field].trim();
  if (!value) {
    const labels: Record<TriggerType, string> = {
      every: "an interval such as 30m or 2h",
      cron: "a cron expression",
      at: "a date and time",
      event: "",
    };
    return { ok: false, error: `Add ${labels[field]}.` };
  }
  return { ok: true, trigger: { type: field, [field]: value, ...(tz ? { tz } : {}) } };
}

function buildAction(
  draft: Draft,
  sessionID?: string,
): { ok: true; action: unknown } | { ok: false; error: string } {
  if (draft.actionType === "prompt") {
    const prompt = draft.prompt.trim();
    if (!prompt) return { ok: false, error: "Write the prompt to send." };
    const to = draft.to ?? (sessionID ? { session: sessionID } : undefined);
    return { ok: true, action: { type: "prompt", prompt, ...(to !== undefined ? { to } : {}) } };
  }
  if (draft.actionType === "shell") {
    const command = draft.command.trim();
    if (!command) return { ok: false, error: "Write the shell command to run." };
    return { ok: true, action: { type: "shell", command } };
  }
  const code = draft.code.trim();
  if (!code) return { ok: false, error: "Write the code to run." };
  return {
    ok: true,
    action: {
      type: "code",
      code,
      ...(draft.actionArgs !== undefined ? { args: draft.actionArgs } : {}),
    },
  };
}

/**
 * Scheduled work: what the daemon will run on a timer, whether it can, and a
 * form to create or edit one.
 *
 * The daemon owns the timer, so an automation fires whether or not this window
 * is open; this panel exists so the primary desktop client is not blind to work
 * it cannot see. **It reads automations first and falls back to schedules**,
 * because 2.3.1 removed the schedule routes; `kind` says which answered, so the
 * hint and the create/edit form only appear for the automation family (the
 * schedule family has a different trigger shape and is read-only here).
 */
export function SchedulesDrawer({ sessionID, onClose }: Props) {
  const [rows, setRows] = useState<AutomationRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [kind, setKind] = useState<"automation" | "schedule" | undefined>(undefined);
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string | undefined>(undefined);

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

  const openEditor = (row?: AutomationRow): void => {
    setFormError(undefined);
    setDraft(row ? draftFromRow(row) : blankDraft());
  };

  const updateDraft = (patch: Partial<Draft>): void => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const submitDraft = async (): Promise<void> => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      setFormError("Give the automation a name.");
      return;
    }
    const trigger = buildTrigger(draft);
    if (!trigger.ok) {
      setFormError(trigger.error);
      return;
    }
    const action = buildAction(draft, sessionID);
    if (!action.ok) {
      setFormError(action.error);
      return;
    }
    const editing = draft.id !== undefined;
    const params: Record<string, unknown> = {
      ...(editing ? { id: draft.id } : {}),
      name,
      trigger: trigger.trigger,
      action: action.action,
    };
    const timeout = draft.timeout.trim();
    if (supportsTimeout(draft.actionType)) {
      if (editing) params.timeout = timeout === "" ? false : timeout;
      else if (timeout !== "") params.timeout = timeout;
    }
    if (draft.clearExpires && editing) params.expires = false;
    else if (draft.expires.trim() !== "") params.expires = draft.expires.trim();
    if (!editing && sessionID) params.sessionID = sessionID;
    setBusyId(draft.id ?? "new");
    setFormError(undefined);
    try {
      const res = editing
        ? await rpc.call<{ ok?: boolean; message?: string }>("schedules.update", params)
        : await rpc.call<{ ok?: boolean; message?: string }>("schedules.create", params);
      if (res?.ok === false) {
        setFormError(res.message ?? "the daemon refused that automation");
        return;
      }
      setDraft(null);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  const createCommand = kind === "schedule" ? "/schedule" : "/automation";

  return (
    <Drawer
      title="Automations"
      onClose={onClose}
      actions={
        kind === "automation" && !draft ? (
          <button type="button" className="chip primary" onClick={() => openEditor()}>
            new automation
          </button>
        ) : undefined
      }
    >
      <div className="usage-hint">
        These run on the daemon's own timer, so they fire whether or not this window is open. Create
        and edit them here, or with <code>{createCommand}</code>.
      </div>
      {!available && (
        <div className="usage-hint">
          This daemon serves neither automations nor schedules. Automations need OpenCode 2.3.1 or
          newer and schedules 2.2.1 or newer; both are opt-in through the <code>automations</code>{" "}
          (or <code>experimental.schedules</code>) config key.
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}

      {draft && (
        <div className="shell-row automation-form">
          <div className="shell-meta">{draft.id ? "Edit automation" : "New automation"}</div>
          <label className="shell-meta">
            Name
            <input
              className="search"
              aria-label="Automation name"
              placeholder="e.g. nightly review"
              value={draft.name}
              onChange={(e) => updateDraft({ name: e.target.value })}
            />
          </label>
          <label className="shell-meta">
            When
            <select
              className="filter-select"
              aria-label="Trigger type"
              value={draft.triggerType}
              onChange={(e) => updateDraft({ triggerType: e.target.value as TriggerType })}
            >
              <option value="every">every interval (30m, 2h, 1d)</option>
              <option value="cron">cron schedule</option>
              <option value="at">at a time</option>
              <option value="event">on a server event</option>
            </select>
          </label>
          {draft.triggerType === "every" && (
            <label className="shell-meta">
              Interval
              <input
                className="search"
                aria-label="Interval"
                placeholder="e.g. 30m, 2h, 1d"
                value={draft.every}
                onChange={(e) => updateDraft({ every: e.target.value })}
              />
            </label>
          )}
          {draft.triggerType === "cron" && (
            <label className="shell-meta">
              Cron expression
              <input
                className="search"
                aria-label="Cron expression"
                placeholder="e.g. 0 3 * * *"
                value={draft.cron}
                onChange={(e) => updateDraft({ cron: e.target.value })}
              />
            </label>
          )}
          {draft.triggerType === "at" && (
            <label className="shell-meta">
              Time
              <input
                className="search"
                aria-label="Time"
                placeholder="e.g. 2027-01-01T09:00:00Z"
                value={draft.at}
                onChange={(e) => updateDraft({ at: e.target.value })}
              />
            </label>
          )}
          {draft.triggerType === "event" && (
            <>
              <label className="shell-meta">
                Event server
                <input
                  className="search"
                  aria-label="Event server"
                  placeholder="server name"
                  value={draft.eventServer}
                  onChange={(e) => updateDraft({ eventServer: e.target.value })}
                />
              </label>
              <label className="shell-meta">
                Event name
                <input
                  className="search"
                  aria-label="Event name"
                  placeholder="event name"
                  value={draft.eventName}
                  onChange={(e) => updateDraft({ eventName: e.target.value })}
                />
              </label>
              <label className="shell-meta">
                Event args (optional JSON)
                <input
                  className="search"
                  aria-label="Event args"
                  placeholder="{}"
                  value={draft.eventArgs}
                  onChange={(e) => updateDraft({ eventArgs: e.target.value })}
                />
              </label>
            </>
          )}
          {draft.triggerType !== "event" && (
            <label className="shell-meta">
              Timezone (optional)
              <input
                className="search"
                aria-label="Timezone"
                placeholder="e.g. Europe/Berlin; empty uses the daemon default"
                value={draft.tz}
                onChange={(e) => updateDraft({ tz: e.target.value })}
              />
            </label>
          )}
          <label className="shell-meta">
            Action
            <select
              className="filter-select"
              aria-label="Action type"
              value={draft.actionType}
              onChange={(e) => updateDraft({ actionType: e.target.value as ActionType })}
            >
              <option value="prompt">send a prompt</option>
              <option value="shell">run a shell command</option>
              <option value="code">run code</option>
            </select>
          </label>
          {draft.actionType === "prompt" && (
            <label className="shell-meta">
              Prompt
              <textarea
                className="search"
                aria-label="Prompt"
                rows={3}
                placeholder="What should the agent do?"
                value={draft.prompt}
                onChange={(e) => updateDraft({ prompt: e.target.value })}
              />
            </label>
          )}
          {draft.actionType === "shell" && (
            <label className="shell-meta">
              Command
              <input
                className="search"
                aria-label="Shell command"
                placeholder="e.g. npm test"
                value={draft.command}
                onChange={(e) => updateDraft({ command: e.target.value })}
              />
            </label>
          )}
          {draft.actionType === "code" && (
            <label className="shell-meta">
              Code
              <textarea
                className="search"
                aria-label="Code"
                rows={3}
                placeholder="Code the daemon should run"
                value={draft.code}
                onChange={(e) => updateDraft({ code: e.target.value })}
              />
            </label>
          )}
          {supportsTimeout(draft.actionType) && (
            <label className="shell-meta">
              Timeout (optional)
              <input
                className="search"
                aria-label="Automation timeout"
                placeholder={draft.id ? "empty clears the timeout" : "e.g. 10 minutes"}
                value={draft.timeout}
                onChange={(e) => updateDraft({ timeout: e.target.value })}
              />
            </label>
          )}
          <label className="shell-meta">
            Expires (optional)
            {draft.hasExpires && (
              <span className="shell-meta">
                {" "}
                currently {whenTime(draftRowExpires(rows, draft.id))} — leave blank to keep it
              </span>
            )}
            <input
              className="search"
              aria-label="Expires"
              placeholder="e.g. 2027-01-01T00:00:00Z"
              value={draft.expires}
              onChange={(e) => updateDraft({ expires: e.target.value, clearExpires: false })}
            />
          </label>
          {draft.id && draft.hasExpires && (
            <label className="shell-meta">
              <input
                type="checkbox"
                checked={draft.clearExpires}
                onChange={(e) => updateDraft({ clearExpires: e.target.checked, expires: "" })}
              />{" "}
              clear the current expiry
            </label>
          )}
          {formError && <div className="shell-error">{formError}</div>}
          <div className="settings-actions">
            <button
              type="button"
              className="chip primary"
              disabled={busyId !== undefined}
              onClick={() => void submitDraft()}
            >
              {draft.id ? "save" : "create"}
            </button>
            <button type="button" className="chip" onClick={() => setDraft(null)}>
              cancel
            </button>
          </div>
        </div>
      )}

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
              {row.expires ? ` · expires ${whenTime(row.expires)}` : ""}
              {row.timeout ? ` · timeout ${row.timeout}` : ""}
              {row.running ? " · running now" : ""}
            </div>
            <div className="settings-actions">
              {kind === "automation" && (
                <button
                  type="button"
                  className="chip"
                  disabled={busyId === row.id || draft?.id === row.id}
                  onClick={() => openEditor(row)}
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
          </div>
        ))
      )}
    </Drawer>
  );
}

/** The expiry of the row being edited, for the "currently …" hint. */
function draftRowExpires(rows: AutomationRow[], id: string | undefined): number | undefined {
  if (!id) return undefined;
  return rows.find((row) => row.id === id)?.expires;
}
