/**
 * Shell panel logic: status wording, ageing, output bounds.
 *
 * The server's shell rows are loose JSON (the adapter normalizes them), so the
 * pure decisions live here and stay unit-testable.
 */

/**
 * One background job as `GET /api/experimental/job` (2.2.6+) reports it, reduced
 * to what a list needs. `kind` is shell, subagent or image; `status` is running,
 * completed, error or cancelled. `label` is the kind's own handle (the command,
 * the subagent description or the image title).
 */
export interface BackgroundJob {
  id: string;
  kind: string;
  status: string;
  title?: string;
  label?: string;
  detail?: string;
}

export interface ShellRow {
  id?: string;
  status?: string;
  command?: string;
  cwd?: string;
  shell?: string;
  pid?: number;
  exit?: number;
  time?: { started?: number; ended?: number };
  /** Set locally: the server no longer lists it, so it has finished. */
  gone?: boolean;
}

/**
 * The command a shell tool call is running.
 *
 * The feed's shell cards read it from the tool part's `input`, which the two
 * server generations spell `command` or `cmd`.
 */
export function shellCommandOf(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  if (typeof input.command === "string") return input.command;
  if (typeof input.cmd === "string") return input.cmd;
  return undefined;
}

/**
 * Merge the server's list into what we already show.
 *
 * `shell.list` returns only *running* commands: an exited shell vanishes from
 * it immediately, which would unmount the row and throw away the output the
 * user is waiting to read. Keep what we have seen, and report which ids just
 * disappeared so the caller can fetch their final state and output once.
 */
export function mergeShellRows(
  known: ShellRow[],
  live: ShellRow[],
): { rows: ShellRow[]; vanished: string[] } {
  const liveIDs = new Set(
    live.map((r) => r.id).filter((id): id is string => typeof id === "string"),
  );
  const vanished: string[] = [];
  const kept: ShellRow[] = [];
  for (const row of known) {
    if (typeof row.id !== "string" || liveIDs.has(row.id)) continue;
    if (!row.gone && isShellRunning(row)) vanished.push(row.id);
    kept.push({ ...row, gone: true });
  }
  // Live rows keep the server's order; finished ones sit after them, which is
  // also where the newest command was.
  return { rows: [...live, ...kept], vanished };
}

export type ShellTone = "ok" | "warn" | "err" | "dim";

const STATUS_LABEL: Record<string, { label: string; tone: ShellTone }> = {
  running: { label: "running", tone: "ok" },
  exited: { label: "exited", tone: "dim" },
  timeout: { label: "timed out", tone: "warn" },
  killed: { label: "stopped", tone: "warn" },
};

export function isShellRunning(row: ShellRow): boolean {
  return row.status === "running";
}

/** Wording and tone for one row. Unknown statuses read as-is, never guessed. */
export function shellStatus(row: ShellRow): { label: string; tone: ShellTone } {
  const key = typeof row.status === "string" ? row.status : "";
  const known = STATUS_LABEL[key];
  if (known) {
    if (key === "exited" && typeof row.exit === "number" && row.exit !== 0) {
      return { label: `exited ${row.exit}`, tone: "err" };
    }
    return known;
  }
  // A row the server stopped listing without a final status we could read.
  if (row.gone === true) return { label: "finished", tone: "dim" };
  return { label: key.length > 0 ? key : "unknown", tone: "dim" };
}

/** Compact age: 12s / 4m / 3h / 2d. Empty when the server gave no time. */
export function shellAge(started: number | undefined, now: number): string {
  if (typeof started !== "number" || !Number.isFinite(started)) return "";
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** True while any row is still running, which is when polling is worth it. */
export function anyRunning(rows: ShellRow[]): boolean {
  return rows.some((row) => row.gone !== true && isShellRunning(row));
}

/**
 * Render bound: keep the newest lines. A build log can be enormous, and the
 * interesting part of a running command is always the tail.
 */
export function outputTail(text: string, maxLines = 400): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  return `… ${lines.length - maxLines} earlier lines omitted …\n${lines.slice(-maxLines).join("\n")}`;
}

/** One-line summary for a row's meta area. */
export function shellMeta(row: ShellRow, now: number): string {
  const parts: string[] = [];
  if (typeof row.cwd === "string" && row.cwd.length > 0) parts.push(row.cwd);
  if (typeof row.pid === "number") parts.push(`pid ${row.pid}`);
  const age = shellAge(row.time?.started, now);
  if (age) parts.push(age);
  return parts.join(" · ");
}
