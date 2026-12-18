/**
 * Pure session grouping for the sessions drawer.
 *
 * The drawer offers three ways to read the same list: flat by recency, folded
 * into project drawers, or in coarse time buckets. Keeping the arithmetic here
 * (and free of React) means the ordering rules are unit-tested once instead of
 * being re-derived inside a render.
 *
 * A note on the shape: `time.updated` is the sort key everywhere, matching the
 * server's own order. Archiving rewrites it upstream, so archived rows are
 * filtered out by the caller before they get here rather than sorted away.
 */
import type { SessionSummary } from "./rpc";

export type SessionView = "recent" | "projects" | "activity";

export interface SessionGroup {
  /** Stable identity for expansion state: the raw folder path or bucket name. */
  key: string;
  /** What the header reads. */
  label: string;
  /** Optional second line on the header (full path, or the day span). */
  detail?: string;
  sessions: SessionSummary[];
}

/** Sessions are conversations only; subagent runs hang off their parent. */
export function rootSessions(sessions: SessionSummary[]): SessionSummary[] {
  return sessions.filter((s) => !s.parentID);
}

export function updatedAt(session: SessionSummary): number {
  return session.time.updated;
}

export function sortByUpdated(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => updatedAt(b) - updatedAt(a));
}

/** Matches title, id or folder path, case-insensitively. */
export function sessionMatches(session: SessionSummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return (
    (session.title ?? "").toLowerCase().includes(needle) ||
    session.id.toLowerCase().includes(needle) ||
    session.location.directory.toLowerCase().includes(needle)
  );
}

/**
 * Folder key for a session. Random probe directories (`oc2-probe-XXXXXX` under a
 * temp root) fold into their parent so a verification run does not leave a fresh
 * drawer behind every time; everything else keeps its real path.
 */
export function folderKey(directory: string): string {
  const raw = directory.trim();
  if (raw.length === 0) return "No folder";
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const leaf = parts[parts.length - 1] ?? raw;
  const isProbe = /^oc2-probe-/i.test(leaf);
  if (isProbe && parts.length > 1) return parts.slice(0, -1).join("/");
  return parts.join("/");
}

/** Last path segment, for the group header. */
export function folderLabel(key: string): string {
  if (key === "No folder") return key;
  const parts = key.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? key;
}

/** True when the two folder keys are the same path or one contains the other. */
function foldersOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * Project drawers: newest-used folder first, except the folder the workspace is
 * open in, which is pinned to the top so "this project" never drifts down the
 * list. Sessions inside a drawer are newest first.
 */
export function groupByProject(
  sessions: SessionSummary[],
  currentDirectory?: string,
): SessionGroup[] {
  // On Windows the same folder can arrive with a different drive-letter case;
  // bucket and compare folded, but keep the first raw key for display.
  const platform =
    typeof navigator === "undefined"
      ? ""
      : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  const windowsPaths = /\bwin/i.test(platform);
  const normalizeKey = (key: string): string => (windowsPaths ? key.toLowerCase() : key);
  const groups = new Map<string, { key: string; items: SessionSummary[] }>();
  for (const session of rootSessions(sessions)) {
    const key = folderKey(session.location.directory);
    const bucketKey = normalizeKey(key);
    const bucket = groups.get(bucketKey);
    if (bucket) bucket.items.push(session);
    else groups.set(bucketKey, { key, items: [session] });
  }
  const workspace = currentDirectory ? normalizeKey(folderKey(currentDirectory)) : undefined;
  const rows = [...groups.entries()].map(([bucketKey, { key, items }]) => ({
    key,
    label: folderLabel(key),
    detail: key,
    sessions: sortByUpdated(items),
    newest: Math.max(...items.map(updatedAt)),
    pinned: workspace !== undefined && foldersOverlap(workspace, bucketKey),
  }));
  rows.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.newest - a.newest;
  });
  return rows.map(({ key, label, detail, sessions: items }) => ({
    key,
    label,
    detail,
    sessions: items,
  }));
}

const DAY_MS = 86_400_000;

/** Whole calendar days between two instants in local time (0 = today). */
function dayDelta(then: number, now: number): number {
  const a = new Date(then);
  const b = new Date(now);
  const startA = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const startB = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((startB - startA) / DAY_MS);
}

/**
 * Coarse time buckets, deliberately not one heading per calendar day: a drawer
 * that grows a new header every day it is used stops being readable. Order is
 * newest bucket first and empty buckets are dropped.
 */
export function groupByActivity(sessions: SessionSummary[], now = Date.now()): SessionGroup[] {
  const buckets: SessionGroup[] = [
    { key: "today", label: "Today", sessions: [] },
    { key: "yesterday", label: "Yesterday", sessions: [] },
    { key: "week", label: "Last 7 days", sessions: [] },
    { key: "month", label: "Last 30 days", sessions: [] },
    { key: "older", label: "Older", sessions: [] },
  ];
  const byKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));
  for (const session of rootSessions(sessions)) {
    const days = dayDelta(updatedAt(session), now);
    const key =
      days <= 0
        ? "today"
        : days === 1
          ? "yesterday"
          : days <= 7
            ? "week"
            : days <= 30
              ? "month"
              : "older";
    byKey.get(key)?.sessions.push(session);
  }
  return buckets
    .filter((bucket) => bucket.sessions.length > 0)
    .map((bucket) => ({ ...bucket, sessions: sortByUpdated(bucket.sessions) }));
}

/**
 * The one group opened by default, so the list reads as a table of contents
 * rather than a wall: the project holding the last-opened session, or the
 * newest group when that session is not in this list. Null means all collapsed.
 */
export function defaultOpenKey(groups: SessionGroup[], lastSessionId?: string): string | undefined {
  if (groups.length === 0) return undefined;
  if (lastSessionId) {
    const hit = groups.find((group) => group.sessions.some((s) => s.id === lastSessionId));
    if (hit) return hit.key;
  }
  return groups[0]?.key;
}
