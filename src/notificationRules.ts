/**
 * Pure decision helpers for the desktop toasts in `notifications.ts`.
 *
 * The sidebar already shows live state, so a toast is only worth interrupting
 * for two things: a run that COMPLETED, and a permission that genuinely NEEDS a
 * decision. Everything here is vscode-free so node tests can import it (same
 * pattern as sessionLabel.ts / listenConfig.ts).
 */

/** Permission handling modes that mirror `opencode2.permissions.mode`. */
export type NotificationPermissionMode = "askFirst" | "autoAllow";

/** Dedupe window for permission ids — mirrors the webview's RespondedTracker. */
export const PERMISSION_SEEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const PERMISSION_SEEN_MAX = 1000;

/** Window that near-simultaneous completions are merged into one toast. */
export const COMPLETION_COALESCE_MS = 1200;

/**
 * Normalize a server action string (mirrors webview-src/lib/permissions.ts) so
 * guards can't be bypassed by padded / hyphenated variants.
 */
export function normalizeAction(action: unknown): string {
  return typeof action === "string" ? action.trim().toLowerCase().replace(/-/g, "_") : "";
}

/**
 * True when a `permission.asked` request still needs the user's attention.
 *
 * `question` is the auto-granted gate for the question tool (the interactive
 * form is what actually asks), and `autoAllow` mode approves everything by
 * design — neither leaves anything for the user to review.
 */
export function permissionNeedsAttention(
  action: unknown,
  mode: NotificationPermissionMode,
): boolean {
  const act = normalizeAction(action);
  if (act === "question") return false;
  if (mode === "autoAllow") return false;
  return true;
}

/** Readable action text for the toast body (server sends bare enums). */
export function actionLabel(action: unknown): string {
  const act = normalizeAction(action);
  switch (act) {
    case "edit":
    case "write":
      return "edit a file";
    case "bash":
    case "shell":
      return "run a command";
    case "read":
      return "read a file";
    case "glob":
      return "glob files";
    case "grep":
      return "search files";
    case "subagent":
    case "task":
      return "launch a subagent";
    case "webfetch":
      return "fetch a URL";
    case "websearch":
      return "search the web";
    case "skill":
      return "use a skill";
    case "execute":
      return "run code";
    case "external_directory":
      return "access a folder outside the workspace";
    default:
      return act ? act.replace(/_/g, " ") : "an action";
  }
}

/**
 * Fixed-TTL, capped id set. The event stream is volatile/lossy by contract, so
 * a reconnect can re-deliver the same `permission.asked` — this keeps the host
 * from popping a duplicate toast (the webview dedupes its own replies).
 */
export class SeenIdTracker {
  private readonly map = new Map<string, number>();

  constructor(
    private readonly ttlMs: number = PERMISSION_SEEN_TTL_MS,
    private readonly max: number = PERMISSION_SEEN_MAX,
  ) {}

  /** Records `id`; returns false when it was already seen inside the TTL. */
  markSeen(id: string | undefined, now: number = Date.now()): boolean {
    if (!id) return true; // nothing to dedupe on — never suppress
    this.prune(now);
    const seen = this.map.has(id);
    this.map.delete(id);
    this.map.set(id, now);
    return !seen;
  }

  private prune(now: number): void {
    for (const [id, at] of this.map) {
      if (now - at >= this.ttlMs) this.map.delete(id);
    }
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

/**
 * Batches near-simultaneous completions so several sessions finishing together
 * pop one toast instead of a stack. `add` returns true when a new batch opened
 * (the caller schedules the flush); `due` yields the batch once its window has
 * elapsed, or undefined while it is still collecting.
 */
export class CompletionCoalescer {
  private pending: string[] = [];
  private flushAt: number | undefined;

  constructor(private readonly windowMs: number = COMPLETION_COALESCE_MS) {}

  add(sessionID: string | undefined, now: number = Date.now()): boolean {
    if (!sessionID) return false;
    const opened = this.flushAt === undefined;
    if (opened) this.flushAt = now + this.windowMs;
    if (!this.pending.includes(sessionID)) this.pending.push(sessionID);
    return opened;
  }

  /** IDs whose batch window elapsed; undefined when nothing is due. */
  due(now: number = Date.now()): string[] | undefined {
    if (this.flushAt === undefined || now < this.flushAt) return undefined;
    const ids = this.pending;
    this.pending = [];
    this.flushAt = undefined;
    return ids;
  }
}
