/**
 * Subagent tracking helpers — pure and unit-testable.
 *
 * V2 has no `subagent.*` events: a subagent run is a child session carrying
 * `parentID` (verified against the pinned SDK's session.created payload).
 * Activity is derived from Session.Info.time.idle (set when the run settles).
 */

export interface SubagentSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  cost?: number;
  time: { created: number; updated: number; idle?: number; archived?: number };
}

/** Child sessions of `parentID`, newest activity first. */
export function childrenOf<T extends SubagentSession>(
  sessions: T[],
  parentID: string | undefined,
): T[] {
  if (!parentID) return [];
  return sessions
    .filter((s) => s.parentID === parentID)
    .sort((a, b) => b.time.updated - a.time.updated);
}

/** True when the subagent run has not settled yet (no idle timestamp). */
export function isSubagentActive(s: SubagentSession): boolean {
  if (s.time.archived !== undefined) return false;
  return s.time.idle === undefined;
}

/**
 * Tool names that dispatch a subagent run. The released V2 daemon names it
 * `subagent` (verified live 2026-10-21: input `{agent, description, prompt}`,
 * child id in `state.metadata.sessionID`); `task` is the name older transcripts
 * carry and `agent` is the alias the feed already knew about.
 */
const SUBAGENT_TOOLS = new Set(["subagent", "task", "agent"]);

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOLS.has(name.trim().toLowerCase());
}

/**
 * The child session a dispatched subagent runs in, when the part carries it.
 * `state.metadata` is tool-specific (untyped on the wire), so this narrows
 * instead of asserting: an older or synthetic part simply has no link, and the
 * inspector then opens at its own default run.
 */
export function subagentSessionIdOf(part: { state?: unknown }): string | undefined {
  const state = part.state;
  if (typeof state !== "object" || state === null) return undefined;
  const metadata = (state as { metadata?: unknown }).metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const id = (metadata as { sessionID?: unknown }).sessionID;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}
