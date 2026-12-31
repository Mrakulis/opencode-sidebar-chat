/**
 * One automation (2.3.1+) or one schedule (2.2.1-2.3.0), normalised for the panel.
 *
 * 2.3.1 renamed the schedules surface to automations and changed the shape with
 * the name: `when` became a discriminated `trigger`, `lastFiredAt` became
 * `lastRunAt`, `name` became required, and `projectID`/`directory`/`runCount`/
 * `running` arrived. The panel does not care which family answered - it lists
 * and manages both - so both shapes are mapped to one row here and the route
 * fallback lives in `schedules.list` (`src/rpc.ts`).
 *
 * Pure and separate from the handler so the two shapes are pinned by tests: they
 * are read from the generated types at 2.3.1/2.5.1 rather than measured on a
 * live daemon (2026-12-09 had none listening).
 */

export type AutomationKind = "automation" | "schedule";

/** The editable parts of a 2.3.1+ action, kept for the edit form. */
export interface AutomationActionInfo {
  type: "prompt" | "code" | "shell";
  prompt?: string;
  command?: string;
  code?: string;
  to?: unknown;
  args?: unknown;
}

export interface AutomationRow {
  id: string;
  name?: string;
  status?: string;
  tz?: string;
  sessionID?: string;
  nextDueAt?: number;
  /** `lastRunAt` on an automation, `lastFiredAt` on a schedule. */
  lastRunAt?: number;
  lastOutcome?: string;
  /** `trigger` on an automation, `when` on a schedule. The panel describes either. */
  trigger?: unknown;
  /** Optional per-automation timeout (2.6.0); absent means no limit. */
  timeout?: string;
  /** Discriminant of `action` when it is one of the 2.3.1+ actions. */
  actionKind?: "prompt" | "code" | "shell";
  /** The action's editable payload (2.6.0 edit form). */
  action?: AutomationActionInfo;
  /** Expiry timestamp (epoch ms) when the automation has one. */
  expires?: number;
  running?: boolean;
  /** Which route family the daemon answered on, so copy can name its command. */
  kind: AutomationKind;
}

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

/**
 * The rows of a list answer, which is a bare array at 2.3.1+ and can also arrive
 * as `{data: [...]}`. Non-array rows are dropped rather than guessed at.
 */
function listRows(raw: unknown): Row[] {
  const list = Array.isArray(raw) ? raw : asRow(raw)?.data;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const row = asRow(entry);
    return row ? [row] : [];
  });
}

function text(row: Row, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function count(row: Row, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function mapRows(raw: unknown, kind: AutomationKind): AutomationRow[] {
  return listRows(raw).flatMap((row) => {
    const id = text(row, "id");
    if (!id) return [];
    const mapped: AutomationRow = { id, kind };
    const name = text(row, "name");
    if (name) mapped.name = name;
    const status = text(row, "status");
    if (status) mapped.status = status;
    const tz = text(row, "tz");
    if (tz) mapped.tz = tz;
    const sessionID = text(row, "sessionID");
    if (sessionID) mapped.sessionID = sessionID;
    const nextDueAt = count(row, "nextDueAt");
    if (nextDueAt !== undefined) mapped.nextDueAt = nextDueAt;
    // The one renamed field: a schedule stamped `lastFiredAt`, an automation `lastRunAt`.
    const lastRunAt = kind === "automation" ? count(row, "lastRunAt") : count(row, "lastFiredAt");
    if (lastRunAt !== undefined) mapped.lastRunAt = lastRunAt;
    const lastOutcome = text(row, "lastOutcome");
    if (lastOutcome) mapped.lastOutcome = lastOutcome;
    // Kept as-is: the shapes differ (and 2.3.1's trigger is a union with an
    // `event` arm), so describing them belongs to the panel, not to this mapper.
    const trigger = kind === "automation" ? row.trigger : row.when;
    if (trigger !== undefined) mapped.trigger = trigger;
    if (kind === "automation") {
      const timeout = text(row, "timeout");
      if (timeout) mapped.timeout = timeout;
      const expires = count(row, "expires");
      if (expires !== undefined) mapped.expires = expires;
      const action = asRow(row.action);
      if (action?.type === "prompt" || action?.type === "code" || action?.type === "shell") {
        mapped.actionKind = action.type;
        const info: AutomationActionInfo = { type: action.type };
        if (typeof action.prompt === "string") info.prompt = action.prompt;
        if (typeof action.command === "string") info.command = action.command;
        if (typeof action.code === "string") info.code = action.code;
        if (action.to !== undefined) info.to = action.to;
        if (action.args !== undefined) info.args = action.args;
        mapped.action = info;
      }
    }
    if (row.running === true) mapped.running = true;
    return [mapped];
  });
}

/** Rows from `GET /api/experimental/automation` (2.3.1+). */
export function automationRows(raw: unknown): AutomationRow[] {
  return mapRows(raw, "automation");
}

/** Rows from `GET /api/experimental/schedule` (2.2.1-2.3.0, removed at 2.3.1). */
export function scheduleRows(raw: unknown): AutomationRow[] {
  return mapRows(raw, "schedule");
}
