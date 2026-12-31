/**
 * Goal plugin state (OpenCode 2.7's built-in `opencode.goal` plugin): the
 * `/goal` command runs the objective loop, while the plugin RPC
 * `opencode.goal/get` exposes the current goal and the `changed` event keeps
 * clients in sync. The generated client has no Goal types, so this module owns
 * the tolerant normaliser shared by the host RPC and the webview event handler.
 */

export type GoalStatus = "active" | "paused" | "complete";

export interface GoalState {
  id: string;
  objective: string;
  status: GoalStatus;
  reason?: string;
  rounds: number;
  maxRounds: number;
  stalls?: number;
  updatedAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeGoalState(raw: unknown): GoalState | undefined {
  const row = asRecord(raw);
  if (!row) return undefined;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  const objective = typeof row.objective === "string" ? row.objective : "";
  if (!id || !objective) return undefined;
  const status = row.status;
  if (status !== "active" && status !== "paused" && status !== "complete") return undefined;
  const goal: GoalState = {
    id,
    objective,
    status,
    rounds: finite(row.rounds) ?? 0,
    maxRounds: finite(row.maxRounds) ?? 0,
    updatedAt: finite(row.updatedAt) ?? 0,
  };
  if (typeof row.reason === "string" && row.reason.trim()) goal.reason = row.reason.trim();
  if (finite(row.stalls) !== undefined) goal.stalls = finite(row.stalls);
  return goal;
}

/**
 * The plugin RPC answers `{output: Goal.State | null}` (or the same under
 * `data`). `null` is a valid "no goal"; an answer without an output key is not.
 */
export function parseGoalRpcOutput(raw: unknown): { goal: GoalState | null } | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  let container: Record<string, unknown> | undefined = outer;
  if (!Object.prototype.hasOwnProperty.call(container, "output")) {
    container = asRecord(outer.data);
    if (!container || !Object.prototype.hasOwnProperty.call(container, "output")) return undefined;
  }
  const output = container.output;
  if (output === null || output === undefined) return { goal: null };
  const goal = normalizeGoalState(output);
  return goal ? { goal } : undefined;
}

/**
 * Parse an SSE `rpc.opencode.goal.changed` event. The payload is usually
 * `{ sessionID, goal }`, occasionally nested under `data`.
 */
export function parseGoalChangedEvent(
  event: unknown,
): { sessionID: string; goal: GoalState | null } | undefined {
  const destination = asRecord(event);
  if (!destination) return undefined;
  let payload = asRecord(destination.data);
  if (!payload) {
    // Some callers pass the data object itself rather than the envelope.
    payload = destination;
  }
  if (payload && payload.sessionID === undefined) {
    const nested = asRecord(payload.data);
    if (nested) payload = nested;
  }
  if (!payload) return undefined;
  const sessionID = typeof payload.sessionID === "string" ? payload.sessionID.trim() : "";
  if (!sessionID) return undefined;
  if (payload.goal === null || payload.goal === undefined) return { sessionID, goal: null };
  const goal = normalizeGoalState(payload.goal);
  return goal ? { sessionID, goal } : undefined;
}
