/**
 * The decisions behind auto-title, kept pure so they are testable.
 *
 * `autoTitle.ts` subscribes to controller events (and therefore imports
 * `vscode`); the rules it applies are here. Both exist to bound a real cost:
 * `session.generate` is a paid provider request, once per completed turn when
 * the rules say a session still needs a title.
 */

/** Titles considered "unset" — replaced by auto-title on the first completed turn. */
const DEFAULT_TITLES = new Set(["", "new session", "untitled", "untitled session"]);

/** Longest accepted generated title. */
export const MAX_TITLE_LEN = 80;

/** Cap on remembered attempts, like the webview's other trackers. */
export const TITLE_ATTEMPTS_MAX = 500;

/** The session fields the rules look at (`SessionInfo` satisfies this). */
export interface TitleSession {
  title?: string;
  /** Set on a subagent session; those are never titled. */
  parentID?: string;
}

/** True when a session's title still counts as unset. */
export function isDefaultTitle(title: string | undefined): boolean {
  if (!title) return true;
  return DEFAULT_TITLES.has(title.trim().toLowerCase());
}

/**
 * Whether this session may be auto-titled right now.
 *
 * Never a child session: the user did not open it in the list, and titling it
 * spends the same provider tokens for nothing.
 */
export function canAutoTitle(session: TitleSession): boolean {
  if (session.parentID) return false;
  return isDefaultTitle(session.title);
}

/**
 * The title to apply from a generated answer, or undefined when it is unusable.
 *
 * Only the first line is taken: a model that answers with a sentence plus an
 * explanation still yields a usable title instead of being thrown away (the
 * discarded answer used to be requested again on every following turn).
 */
export function usableTitle(raw: string): string | undefined {
  const first = (raw ?? "").split(/\r?\n/, 1)[0] ?? "";
  const title = first
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
  if (!title || title.length > MAX_TITLE_LEN) return undefined;
  return title;
}

/**
 * Remember that a session was already asked for a title, so an unusable answer
 * is not paid for again on the next turn. Bounded FIFO, oldest dropped first.
 */
export function recordTitleAttempt(attempted: Set<string>, sessionID: string): void {
  attempted.delete(sessionID);
  attempted.add(sessionID);
  while (attempted.size > TITLE_ATTEMPTS_MAX) {
    const oldest = attempted.keys().next();
    if (oldest.done) break;
    attempted.delete(oldest.value);
  }
}
