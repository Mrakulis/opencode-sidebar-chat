import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import {
  anyRunning,
  isShellRunning,
  mergeShellRows,
  outputTail,
  shellMeta,
  shellStatus,
  type BackgroundJob,
  type ShellRow,
} from "../lib/shells";
import { Drawer } from "./Drawer";

interface Props {
  onClose(): void;
  /** Command palette / event-router tick: reload the list. */
  refreshTick?: number;
  /** Active session, so "session" mode can be offered. */
  sessionID?: string;
  /** Directory the commands run in (workspace or active session folder). */
  directory?: string;
  /** Reports how many commands are still running, for the menu label. */
  onRunningCount?(count: number): void;
}

type Mode = "session" | "project";

const POLL_MS = 1000;

/**
 * Shell commands owned by the server.
 *
 * Two modes, because they are genuinely different things:
 *  - **session**: the command is injected into the conversation (session.shell)
 *    and the agent sees it, like the agent's own shell tool.
 *  - **project**: it runs against a folder with nobody watching (`shell.*`),
 *    with server-side durable output and a truncation flag.
 */
export function ShellDrawer({
  onClose,
  refreshTick = 0,
  sessionID,
  directory,
  onRunningCount,
}: Props) {
  const [rows, setRows] = useState<ShellRow[]>([]);
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<string | undefined>(undefined);
  const [command, setCommand] = useState("");
  const [mode, setMode] = useState<Mode>(sessionID ? "session" : "project");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [truncated, setTruncated] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());
  /**
   * Background jobs the daemon reports for this location (2.2.6's
   * `/api/experimental/job`). These are exactly the ones `shell.list` cannot
   * see: a command moved to the background answers "not found" on every shell
   * route. An older daemon has no route, so an empty list is normal, not an
   * error.
   */
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);

  const loadJobs = useCallback(async (): Promise<void> => {
    try {
      const list = await rpc.call<BackgroundJob[]>("jobs.list", {
        ...(directory ? { directory } : {}),
        ...(sessionID ? { sessionID } : {}),
      });
      setJobs(Array.isArray(list) ? list : []);
    } catch {
      setJobs([]);
    }
  }, [directory, sessionID]);
  const commandRef = useRef<HTMLInputElement | null>(null);
  /** Current rows, readable from the poll loop without a stale closure. */
  const rowsRef = useRef<ShellRow[]>([]);

  /**
   * Refresh the list, keeping commands the server has stopped listing.
   *
   * `shell.list` only returns *running* shells, so an exited command vanishes
   * from it at the exact moment its output becomes interesting. The merge keeps
   * the row, and anything that just disappeared gets its final status and
   * output read once (`shell.get` still answers per id after exit).
   */
  const refreshRows = useCallback(
    async (live: ShellRow[]): Promise<void> => {
      const { rows: merged, vanished } = mergeShellRows(rowsRef.current, live);
      rowsRef.current = merged;
      setRows(merged);
      onRunningCount?.(merged.filter((r) => r.status === "running").length);
      for (const id of vanished) {
        try {
          const final = await rpc.call<ShellRow>("shell.get", {
            id,
            ...(directory ? { directory } : {}),
          });
          if (final && typeof final.status === "string") {
            const withFinal = rowsRef.current.map((r) =>
              r.id === id ? { ...r, ...final, gone: true } : r,
            );
            rowsRef.current = withFinal;
            setRows(withFinal);
          }
        } catch {
          /* keep the row as it was; "finished" is still honest */
        }
        void loadOutputRef.current(id);
      }
    },
    [directory, onRunningCount],
  );

  const loadList = useCallback(async (): Promise<ShellRow[]> => {
    try {
      const list = await rpc.call<ShellRow[]>("shell.list", {
        ...(directory ? { directory } : {}),
      });
      const live = Array.isArray(list) ? list : [];
      await refreshRows(live);
      return rowsRef.current;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return rowsRef.current;
    }
  }, [directory, refreshRows]);

  /** Read one shell's output. The server bounds it and flags truncation. */
  const loadOutput = useCallback(
    async (id: string): Promise<void> => {
      try {
        const res = await rpc.call<{ output?: string; truncated?: boolean }>("shell.output", {
          id,
          ...(directory ? { directory } : {}),
        });
        setOutputs((prev) => ({ ...prev, [id]: outputTail(res?.output ?? "") }));
        setTruncated((prev) => ({ ...prev, [id]: res?.truncated === true }));
      } catch {
        /* a shell that vanished between polls is not an error worth shouting */
      }
    },
    [directory],
  );
  /** Same function for the merge callback, which is defined before it. */
  const loadOutputRef = useRef(loadOutput);
  loadOutputRef.current = loadOutput;

  // Initial load, plus every router tick (shell.created / .exited / .deleted).
  useEffect(() => {
    void (async () => {
      void loadJobs();
      const list = await loadList();
      const running = list.filter((r) => isShellRunning(r)).map((r) => r.id);
      const newest = running[running.length - 1] ?? list[list.length - 1]?.id;
      if (newest) {
        setExpanded((cur) => cur ?? newest);
        void loadOutput(newest);
      }
    })();
  }, [refreshTick, loadList, loadOutput, loadJobs]);

  // Poll while anything runs. The dependency is the *boolean* (not the row
  // array, which is replaced on every poll) so the interval is not torn down
  // and rebuilt on each tick, which is what stalled the output updates.
  const anyLive = anyRunning(rows);
  useEffect(() => {
    if (!anyLive && !expanded) return;
    const timer = setInterval(() => {
      void (async () => {
        setNow(Date.now());
        await loadList();
        void loadJobs();
        if (expanded) await loadOutput(expanded);
      })();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [anyLive, expanded, loadList, loadOutput, loadJobs]);

  const run = async (): Promise<void> => {
    const text = command.trim();
    if (text.length === 0 || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (mode === "session" && sessionID) {
        await rpc.call("session.shell", { sessionID, command: text });
        setCommand("");
        // It lands in the transcript as a shell message; the chat shows it.
        onClose();
        return;
      }
      const created = await rpc.call<ShellRow>("shell.create", {
        command: text,
        ...(directory ? { directory } : {}),
      });
      setCommand("");
      if (created?.id) {
        setExpanded(created.id);
        void loadOutput(created.id);
      }
      await loadList();
      commandRef.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Hide a finished command. It is local only: the server already forgot it. */
  const clearRow = (id: string): void => {
    const next = rowsRef.current.filter((r) => r.id !== id);
    rowsRef.current = next;
    setRows(next);
    setOutputs((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    if (expanded === id) setExpanded(undefined);
  };

  const stop = async (id: string): Promise<void> => {
    try {
      await rpc.call("shell.remove", { id, ...(directory ? { directory } : {}) });
      await loadList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const [jobBusyId, setJobBusyId] = useState<string | undefined>(undefined);
  /** Cancel one background job (2.4.0). The daemon answers 204 even for a job
   * that already finished, so a refusal here is a transport failure, not a race. */
  const cancelJob = async (id: string): Promise<void> => {
    setJobBusyId(id);
    setError(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean }>("jobs.cancel", { id });
      if (res?.ok === false) setError("The daemon refused to cancel that job.");
      await loadJobs();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setJobBusyId(undefined);
    }
  };

  const runningCount = useMemo(() => rows.filter((r) => r.status === "running").length, [rows]);

  return (
    <Drawer
      title={runningCount > 0 ? `shell · ${runningCount} running` : "shell"}
      onClose={onClose}
      toolbar={
        <div className="shell-run">
          <div className="shell-modes" role="group" aria-label="Where to run the command">
            <button
              type="button"
              className={`chip${mode === "session" ? " on" : ""}`}
              disabled={!sessionID}
              title={
                sessionID
                  ? "Run in this session: the command and its output join the conversation"
                  : "Open a session first"
              }
              onClick={() => setMode("session")}
            >
              session
            </button>
            <button
              type="button"
              className={`chip${mode === "project" ? " on" : ""}`}
              title="Run on the host for this folder, with nobody watching"
              onClick={() => setMode("project")}
            >
              project
            </button>
          </div>
          <input
            ref={commandRef}
            className="search shell-input"
            placeholder={mode === "session" ? "command in this session…" : "command on the host…"}
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void run();
            }}
          />
          <button
            type="button"
            className="chip primary"
            disabled={busy || command.trim().length === 0}
            title="Run it"
            onClick={() => void run()}
          >
            {busy ? "…" : "run"}
          </button>
        </div>
      }
    >
      {error && <div className="shell-error">{error}</div>}
      {mode === "session" && (
        <div className="usage-hint">
          Session mode runs the command as part of the conversation, so the agent sees the result.
          Project mode runs it on the host with durable output the agent never sees.
        </div>
      )}
      <div className="usage-hint">
        Output refreshes about once a second until the command exits, and the row stays afterwards
        so you can read it. Commands that buffer their output when they are not attached to a
        terminal (npm, python without <code>-u</code>, many linters) may show nothing until they
        finish.
      </div>
      {jobs.length > 0 && (
        <div className="shell-jobs">
          <div className="usage-hint">
            Moved to the background: these are jobs the daemon runs outside this session's shells,
            so <code>shell.list</code> cannot see them. This list comes from the daemon itself.
          </div>
          {jobs.map((job) => (
            <div key={job.id} className="shell-row">
              <div>
                <span className={`chip ${job.status === "running" ? "on" : ""}`}>{job.kind}</span>{" "}
                <span className="shell-cmd">{job.title ?? job.label ?? job.id}</span>
              </div>
              <div className="shell-meta">
                {job.status}
                {job.detail ? ` · ${job.detail}` : ""}
              </div>
              {job.status === "running" && (
                <div className="settings-actions">
                  <button
                    type="button"
                    className="chip"
                    disabled={jobBusyId === job.id}
                    title="Cancel this background job"
                    onClick={() => void cancelJob(job.id)}
                  >
                    {jobBusyId === job.id ? "cancelling…" : "cancel"}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="usage-hint">Nothing has run in this folder yet.</div>
      ) : (
        rows.map((row) => {
          const status = shellStatus(row);
          const id = row.id ?? "";
          const open = expanded === id;
          return (
            <div key={id} className="shell-row">
              <div className="model-row">
                <span
                  className={`dot ${status.tone === "ok" ? "ok" : status.tone === "err" ? "err" : "off"}`}
                />
                <button
                  type="button"
                  className="shell-cmd"
                  title={open ? "Hide output" : "Show output"}
                  onClick={() => {
                    setExpanded(open ? undefined : id);
                    if (!open) void loadOutput(id);
                  }}
                >
                  {row.command ?? "(no command)"}
                </button>
                <span className={`model-meta act ${status.tone}`}>{status.label}</span>
                {row.status === "running" && row.gone !== true && (
                  <button
                    type="button"
                    className="chip"
                    title="Stop this command"
                    onClick={() => void stop(id)}
                  >
                    stop
                  </button>
                )}
                {row.gone === true && (
                  <button
                    type="button"
                    className="chip"
                    title="Hide this finished command"
                    onClick={() => clearRow(id)}
                  >
                    clear
                  </button>
                )}
              </div>
              <div className="shell-meta">{shellMeta(row, now)}</div>
              {open && (
                <>
                  {truncated[id] && (
                    <div className="usage-hint">
                      Output was trimmed by the server; older lines are gone.
                    </div>
                  )}
                  <pre className="shell-output">
                    {outputs[id]?.length ? outputs[id] : "(no output yet)"}
                  </pre>
                </>
              )}
            </div>
          );
        })
      )}
    </Drawer>
  );
}
