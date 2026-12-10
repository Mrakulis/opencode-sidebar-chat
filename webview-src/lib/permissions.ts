/**
 * Permission auto-respond — mirrors the TUI's prompt vs auto-accept switch
 * plus an explicit per-session allow (the "Allow for session" button).
 *
 * - Global `autoAllow` replies `"once"` (approve this request only) like
 *   `opencode --auto` — it never auto-persists `"always"` rules, because tools
 *   may propose `*` patterns (the spec warns to review those carefully).
 * - `askFirst` prompts unless this session was explicitly allowed.
 * - A dedupe tracker (1h TTL, capped) stops us replying twice when the volatile
 *   event stream re-fires the same permission.asked.
 * - `question` is a GATE, not the question itself ("may the agent ask me
 *   something?"). Verified live 2026-09-15: the gate fires as an ask and the
 *   interactive form is only created AFTER it is answered, so leaving it
 *   unanswered wedges the run forever. We always grant it and let the form
 *   collect the real answer — never answer the question for the user.
 * - Server allow/deny rules always win: we only ever see `ask` results.
 */

export type PermissionMode = "askFirst" | "autoAllow";

/** Proposed file change shipped by the server for edit permissions. */
export interface WirePermissionFileDiff {
  file: string;
  patch: string;
  additions?: number;
  deletions?: number;
  status?: string;
}

/** A pending permission request as the UI needs it. */
export interface PermissionCardData {
  sessionID: string;
  requestID: string;
  action: string;
  resources: string[];
  /**
   * Patterns the server proposed persisting for "Allow always" (`request.save`).
   * Absent or empty means the request has nothing durable to save, so the button
   * is not offered. Carried verbatim so the card can show what a blanket `*`
   * would do before the user commits to it.
   */
  save?: string[];
  /** Proposed file changes shipped by the server for edit permissions. */
  files?: WirePermissionFileDiff[];
}

/** What to reply automatically, or undefined when the user should decide. */
export function autoReplyFor(
  mode: PermissionMode,
  action: string,
  sessionAutoAccepting = false,
): "once" | undefined {
  // Normalize: servers have sent padded / hyphenated variants; compare the
  // canonical snake_case form so guards can't be bypassed by spelling.
  const act = action.trim().toLowerCase().replace(/-/g, "_");
  // The `question` action is the permission GATE for the question tool, not the
  // question itself. Live-verified 2026-09-15: `permission.asked(action:"question")`
  // fires and `form.created` only lands AFTER a reply — so an unanswered gate
  // hangs the run and the FormCard never appears. Grant it in every mode; the
  // form is what actually answers the question, and the user can still dismiss
  // it (`form.cancel`). This never picks an option on the user's behalf.
  if (act === "question") return "once";
  if (mode === "autoAllow") return "once";
  if (mode === "askFirst" && sessionAutoAccepting) return "once";
  return undefined;
}

/**
 * Decide which pending permissions the auto-reply effect should answer this
 * pass: the mode (or an auto-accepting session) says yes, it has not already
 * been answered, and it is under the retry cap. Pure, so the loop's guards can
 * be unit tested without the effect.
 */
export interface AutoReplyInput {
  permissions: readonly PermissionCardData[];
  mode: PermissionMode;
  /** True when this request's session is in the per-session auto-accept set. */
  sessionAutoAccepting(sessionID: string): boolean;
  /** True when this request was already answered (see RespondedTracker). */
  alreadyResponded(requestID: string): boolean;
  /** Current reply-attempt count per request. */
  attempts: ReadonlyMap<string, number>;
  maxAttempts: number;
}

export interface AutoReply {
  requestID: string;
  reply: "once";
  /** The attempt number to record before sending (current + 1). */
  attempt: number;
}

export function planAutoReplies(input: AutoReplyInput): AutoReply[] {
  const plan: AutoReply[] = [];
  for (const p of input.permissions) {
    const reply = autoReplyFor(input.mode, p.action, input.sessionAutoAccepting(p.sessionID));
    if (!reply) continue;
    if (input.alreadyResponded(p.requestID)) continue;
    const attempts = input.attempts.get(p.requestID) ?? 0;
    if (attempts >= input.maxAttempts) continue;
    plan.push({ requestID: p.requestID, reply, attempt: attempts + 1 });
  }
  return plan;
}

/** Patterns "Allow always" would persist, or undefined when there is nothing to save. */
export function alwaysSaveLines(save: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(save) || save.length === 0) return undefined;
  return [...save];
}

/** A single blanket `*` is the save users should look twice at. */
export function isBroadSave(save: readonly string[] | undefined): boolean {
  return Array.isArray(save) && save.length === 1 && save[0] === "*";
}

/**
 * "Allow always" is offered only when the server proposed something to persist.
 * A request with no `save` patterns would write nothing, so a button that
 * implies otherwise is a lie.
 */
export function canAlwaysAllow(save: readonly string[] | undefined): boolean {
  return Array.isArray(save) && save.length > 0;
}

/**
 * Built-in V2 actions (plus legacy names) that are NOT MCP `<server>_<tool>`
 * pairs, so an unknown action carrying an underscore can be told apart from an
 * MCP tool. `doom_loop` and `lsp` are kept defensively: the V2 docs no longer
 * list them as current Core actions, but the reference TUI still labels both.
 */
const NON_MCP_ACTIONS = new Set([
  "read",
  "edit",
  "write",
  "patch",
  "list",
  "glob",
  "grep",
  "shell",
  "bash",
  "subagent",
  "task",
  "skill",
  "todowrite",
  "todoread",
  "webfetch",
  "websearch",
  "lsp",
  "external_directory",
  "doom_loop",
  "question",
  "execute",
]);

/**
 * Human title for a permission action: the V2 built-in action names, plus a
 * heuristic for MCP tools, which arrive as `<server>_<tool>` (V2 docs:
 * Permissions -> Actions; unsupported characters in either name become `_`).
 */
export function permissionTitle(action: string): string {
  const act = action.trim().toLowerCase().replace(/-/g, "_");
  switch (act) {
    case "edit":
    case "write":
    case "patch":
      return "Edit file";
    case "read":
      return "Read file";
    case "list":
      return "List directory";
    case "glob":
      return "Glob files";
    case "grep":
      return "Search files";
    case "shell":
    case "bash":
      return "Shell command";
    case "subagent":
    case "task":
      return "Subagent";
    case "skill":
      return "Use skill";
    case "todowrite":
    case "todoread":
      return "Update the todo list";
    case "webfetch":
      return "Web fetch";
    case "websearch":
      return "Web search";
    case "lsp":
      return "Language server";
    case "external_directory":
      return "Access external directory";
    case "doom_loop":
      return "Continue after repeated failures";
    case "execute":
      return "Run code";
    case "question":
      return "Question";
    default: {
      if (!action.trim()) return "Permission required";
      // MCP tool: `<server>_<tool>`. The split is a best effort (a server name
      // with unsupported characters also becomes `_`); the card badge still
      // shows the exact action string.
      if (act.includes("_") && !NON_MCP_ACTIONS.has(act)) {
        const server = act.slice(0, act.indexOf("_"));
        if (server) return `Use ${server} tool`;
      }
      return `Use ${action.trim()}`;
    }
  }
}

/**
 * Extra line for actions whose meaning is not obvious from the resources alone.
 * Without it, an `external_directory` or `doom_loop` ask reads as a generic
 * "Permission required" with a bare path.
 */
export function permissionNote(action: string): string | undefined {
  const act = action.trim().toLowerCase().replace(/-/g, "_");
  if (act === "doom_loop") return "This keeps the session running despite repeated failures.";
  if (act === "external_directory") return "This path is outside the workspace.";
  return undefined;
}

export const PERMISSION_RESPONDED_TTL_MS = 60 * 60 * 1000; // 1 hour
export const PERMISSION_RESPONDED_MAX = 1000;

/** Dedupe tracker mirroring the upstream `responded` map (TTL + cap). */
export class RespondedTracker {
  private readonly map = new Map<string, number>();

  private prune(now: number): void {
    for (const [id, ts] of this.map) {
      if (now - ts >= PERMISSION_RESPONDED_TTL_MS) this.map.delete(id);
      else break; // insertion order = time order
    }
  }

  had(requestID: string, now: number = Date.now()): boolean {
    // Prune here too: on an idle webview no mark() fires, so expired entries
    // would otherwise survive forever and block auto-reply for retried asks.
    this.prune(now);
    return this.map.has(requestID);
  }

  mark(requestID: string, now: number = Date.now()): void {
    this.prune(now);
    this.map.delete(requestID);
    this.map.set(requestID, now);
    for (const id of this.map.keys()) {
      if (this.map.size <= PERMISSION_RESPONDED_MAX) break;
      this.map.delete(id);
    }
  }

  clear(requestID: string): void {
    this.map.delete(requestID);
  }

  /** Ordered keys (insertion order) — exposed for unit tests. */
  order(): string[] {
    return [...this.map.keys()];
  }
}

/**
 * Request IDs (excluding `excludeRequestID`) that are still pending in the same
 * session. Used to honour OpenCode's "rejecting one request rejects all pending
 * in the session" contract when the user rejects a permission.
 */
export function sameSessionPending(
  list: { sessionID: string; requestID: string }[],
  sessionID: string,
  excludeRequestID: string,
): string[] {
  return list
    .filter((p) => p.sessionID === sessionID && p.requestID !== excludeRequestID)
    .map((p) => p.requestID);
}

/**
 * On an authoritative re-sync the server's pending list is ground truth. Any
 * request we previously marked "responded" that the server STILL lists as
 * pending had its reply lost (SSE drop / in-flight race). This returns the
 * still-pending ids whose stale mark should be cleared so the auto-reply
 * effect re-sends them instead of wedging the command forever.
 */
export function lostReplyIds(tracker: RespondedTracker, pendingIds: Iterable<string>): string[] {
  const lost: string[] = [];
  for (const id of pendingIds) {
    if (tracker.had(id)) lost.push(id);
  }
  return lost;
}
