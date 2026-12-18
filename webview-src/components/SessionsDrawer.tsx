import { useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { formatCost, formatTokens, relativeTime, totalTokens } from "../lib/format";
import {
  defaultOpenKey,
  groupByActivity,
  groupByProject,
  rootSessions,
  sessionMatches,
  sortByUpdated,
} from "../lib/sessionGroups";
import type { SessionGroup, SessionView } from "../lib/sessionGroups";
import type { SessionSummary } from "../lib/rpc";
import { Drawer } from "./Drawer";
import { Icon } from "./icons";

const VIEW_KEY = "opencode2.sessionView";
const GROUPS_KEY = "opencode2.sessionGroups";
/**
 * Hiding a session used to be a localStorage set. Archive is the same idea with
 * server state behind it, so the stored ids are migrated once and the key is
 * dropped: two overlapping "make it disappear" features with different scopes
 * is exactly what makes the list hard to reason about.
 */
const LEGACY_HIDDEN_KEY = "opencode2.hiddenSessions";
/** Per webview session, so a failed migration is not retried on every open. */
let migrationAttempted = false;

type Scope = "active" | "archived";

function readStored<T>(key: string, fallback: T, parse: (value: unknown) => T | undefined): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = parse(JSON.parse(raw) as unknown);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function readView(): SessionView | undefined {
  return readStored<SessionView | undefined>(VIEW_KEY, undefined, (value) =>
    value === "recent" || value === "projects" || value === "activity" ? value : undefined,
  );
}

function readExpanded(): Record<string, boolean> {
  return readStored<Record<string, boolean>>(GROUPS_KEY, {}, (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  });
}

function readLegacyHidden(): string[] {
  return readStored<string[]>(LEGACY_HIDDEN_KEY, [], (value) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined,
  );
}

function folderName(directory: string | undefined): string | undefined {
  if (!directory) return undefined;
  const parts = directory.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? directory;
}

const VIEWS: Array<{ value: SessionView; label: string; title: string }> = [
  { value: "recent", label: "Recent", title: "Newest first, no grouping" },
  { value: "projects", label: "Projects", title: "One drawer per project folder" },
  { value: "activity", label: "Activity", title: "Today, yesterday, last 7 days, older" },
];

interface Props {
  sessions: SessionSummary[];
  activeId?: string;
  /** Sessions currently running in ANY client window (cross-window pulse). */
  runningIds?: ReadonlySet<string>;
  allProjects: boolean;
  onToggleAll(): void;
  /** The opened workspace folder, pinned to the top of the project view. */
  currentDirectory?: string;
  onSelect(id: string): void;
  onNew(): void;
  /** Start a session in a specific project folder (project view header action). */
  onNewIn(directory: string): void;
  onDelete(id: string): Promise<void>;
  onMove(id: string): Promise<void>;
  /** Archive (true) or restore (false). Resolves false when the daemon refuses. */
  onArchive(id: string, archived: boolean, quiet?: boolean): Promise<boolean>;
  onClose(): void;
}

/** Slides over the feed; Esc closes (handled in App). */
export function SessionsDrawer({
  sessions,
  activeId,
  runningIds,
  allProjects,
  onToggleAll,
  onSelect,
  onNew,
  onNewIn,
  onDelete,
  onMove,
  onArchive,
  onClose,
  currentDirectory,
}: Props) {
  const [query, setQuery] = useState("");
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  /**
   * Which grouping the list is read in; persisted so it survives a reload.
   * With no stored choice, "all projects" opens on project drawers because that
   * is the only scope where a mixed list is ambiguous, and a single folder opens
   * flat because its one project is already implied.
   */
  const [view, setView] = useState<SessionView>(
    () => readView() ?? (allProjects ? "projects" : "recent"),
  );
  /** Active sessions or the archived scope (a destination, not a grouping). */
  const [scope, setScope] = useState<Scope>("active");
  /**
   * An armed delete belongs to the row and to the list it was armed in, so
   * changing scope, grouping or search disarms it. Leaving a primed "Delete"
   * one click from a permanent removal across a view switch is not acceptable.
   */
  useEffect(() => {
    setConfirming(undefined);
  }, [scope, view, query]);
  /** Explicit per-group open/closed state, keyed `<view>:<group>`. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>(readExpanded);
  const [archived, setArchived] = useState<SessionSummary[]>([]);
  const [archivedError, setArchivedError] = useState<string | undefined>(undefined);
  const [archiving, setArchiving] = useState<string | undefined>(undefined);
  /** Group keys whose default open state has been applied for this view. */
  const seededRef = useRef<string>("");
  /**
   * Server-side search results. The local list is scoped to the current
   * directory and filtered client-side, so it cannot find a session that the
   * server would match by title elsewhere; a non-empty query therefore asks the
   * server (`session.search`) instead of filtering what we already hold.
   */
  const [remote, setRemote] = useState<SessionSummary[] | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  /** Monotonic search generation: stale pages from an older query are dropped. */
  const searchSeqRef = useRef(0);

  useEffect(() => {
    const q = query.trim();
    const seq = ++searchSeqRef.current;
    if (q.length === 0) {
      setRemote(undefined);
      setNextCursor(undefined);
      setSearching(false);
      setSearchError(undefined);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(() => {
      void rpc
        .call<{ sessions: SessionSummary[]; next?: string }>("session.search", {
          search: q,
          limit: 30,
          // Archived rows are searchable in their own scope only: an archived
          // session must not turn up while looking through the active list.
          archived: scope === "archived",
        })
        .then((res) => {
          if (cancelled || seq !== searchSeqRef.current) return;
          setRemote(res?.sessions ?? []);
          setNextCursor(res?.next);
          setSearchError(undefined);
        })
        .catch((e: unknown) => {
          if (cancelled || seq !== searchSeqRef.current) return;
          setRemote([]);
          setSearchError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!cancelled && seq === searchSeqRef.current) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query, scope]);

  /** Append the next server page. */
  const loadMore = async (): Promise<void> => {
    if (!nextCursor) return;
    const seq = searchSeqRef.current;
    setSearching(true);
    try {
      const res = await rpc.call<{ sessions: SessionSummary[]; next?: string }>("session.search", {
        search: query.trim(),
        limit: 30,
        cursor: nextCursor,
        archived: scope === "archived",
      });
      if (seq !== searchSeqRef.current) return;
      setRemote((prev) => [...(prev ?? []), ...(res?.sessions ?? [])]);
      setNextCursor(res?.next);
    } catch (e) {
      if (seq !== searchSeqRef.current) return;
      setSearchError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === searchSeqRef.current) setSearching(false);
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(GROUPS_KEY, JSON.stringify(expanded));
    } catch {
      // As above.
    }
  }, [expanded]);

  /** Persist only a deliberate choice, so the derived default is not welded in. */
  const chooseView = (next: SessionView): void => {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(next));
    } catch {
      // Storage can be unavailable in restricted hosts.
    }
  };

  /** Read the archived scope, which is its own server filter. */
  const refreshArchived = async (): Promise<void> => {
    try {
      const rows = await rpc.call<SessionSummary[]>("session.list", {
        allProjects: true,
        archived: true,
      });
      setArchived(rows);
      setArchivedError(undefined);
    } catch (e) {
      setArchived([]);
      setArchivedError(e instanceof Error ? e.message : String(e));
    }
  };

  // Load the archived scope once on open: it backs both the count on the scope
  // chip and the destination itself, so switching scopes costs no request.
  useEffect(() => {
    void refreshArchived();
  }, []);

  /**
   * One-time move of the old local hide set into server archives. Failure keeps
   * the stored ids (so nothing is silently lost) and is not retried until the
   * next webview session.
   */
  useEffect(() => {
    if (migrationAttempted) return;
    const ids = readLegacyHidden();
    if (ids.length === 0) return;
    migrationAttempted = true;
    void (async () => {
      // Quiet: a migration of sessions hidden before the archive existed must not
      // spray a notice per id when the server is too old to archive.
      const results = await Promise.all(
        ids.map((id) => onArchive(id, true, true).catch(() => false)),
      );
      // Keep only the ids the daemon refused (an older daemon, or a transient
      // failure), so one stale id cannot pin the whole migration forever.
      const failed = ids.filter((_, index) => !results[index]);
      try {
        if (failed.length === 0) localStorage.removeItem(LEGACY_HIDDEN_KEY);
        else localStorage.setItem(LEGACY_HIDDEN_KEY, JSON.stringify(failed));
      } catch {
        // Nothing to persist; the next webview session retries.
      }
      await refreshArchived();
    })();
    // Runs once per webview session; onArchive is stable from App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeSessions = useMemo(() => rootSessions(sessions), [sessions]);
  const hasChildSessions = useMemo(() => sessions.some((s) => Boolean(s.parentID)), [sessions]);
  const visibleSessions = scope === "archived" ? rootSessions(archived) : activeSessions;

  /** Search results win over the local list; grouping then applies to either. */
  const filtered = useMemo(() => {
    const q = query.trim();
    if (q && remote) return rootSessions(remote);
    if (q) return sortByUpdated(visibleSessions.filter((s) => sessionMatches(s, q)));
    return sortByUpdated(visibleSessions);
  }, [query, remote, visibleSessions]);

  /** Groups per view; the recent view is one unlabelled group of rows. */
  const groups: SessionGroup[] = useMemo(() => {
    if (view === "projects") return groupByProject(filtered, currentDirectory);
    if (view === "activity") return groupByActivity(filtered);
    return filtered.length > 0 ? [{ key: "recent", label: "", sessions: filtered }] : [];
  }, [view, filtered, currentDirectory]);

  // Open exactly one group on first sight of a view, so the list reads as a
  // table of contents rather than a wall. Later toggles win.
  useEffect(() => {
    const keys = groups.map((g) => g.key);
    const signature = `${view}:${keys.join("|")}`;
    if (seededRef.current === signature) return;
    seededRef.current = signature;
    const fallback = defaultOpenKey(groups, activeId);
    setExpanded((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const key of keys) {
        const stateKey = `${view}:${key}`;
        if (!(stateKey in next)) {
          next[stateKey] = key === fallback;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [groups, view, activeId]);

  const toggleGroup = (key: string): void => {
    const stateKey = `${view}:${key}`;
    setExpanded((previous) => ({
      ...previous,
      [stateKey]: previous[stateKey] === false,
    }));
  };

  const setArchivedState = async (id: string, next: boolean): Promise<void> => {
    setArchiving(id);
    const ok = await onArchive(id, next);
    setArchiving(undefined);
    if (ok) await refreshArchived();
  };

  return (
    <Drawer
      title="Sessions"
      onClose={onClose}
      toolbar={
        <div className="session-drawer-toolbar">
          <div className="search-wrap">
            <input
              className="search"
              placeholder="Search sessions…"
              aria-label="Search sessions"
              data-autofocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="search-clear"
                title="Clear search"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
          <div className="session-view-switch" role="group" aria-label="Read sessions as">
            {VIEWS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`chip${view === option.value ? " on" : ""}`}
                title={option.title}
                aria-pressed={view === option.value}
                onClick={() => chooseView(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      }
      actions={
        <>
          <button
            type="button"
            className={`chip${allProjects ? " on" : ""}`}
            title={allProjects ? "Showing every project" : "Scoped to the opened folder"}
            onClick={onToggleAll}
          >
            {allProjects ? "all projects" : "this folder"}
          </button>
          <button
            type="button"
            className={`chip${scope === "archived" ? " on" : ""}`}
            title={
              scope === "archived"
                ? "Back to the active sessions"
                : "Sessions archived on the server (visible to every client)"
            }
            aria-pressed={scope === "archived"}
            onClick={() => setScope((value) => (value === "archived" ? "active" : "archived"))}
          >
            {scope === "archived" ? "archived" : `archived (${archived.length})`}
          </button>
          <button type="button" className="primary" onClick={onNew}>
            New
          </button>
        </>
      }
      footer={
        filtered.length > 0 ? (
          <div className="drawer-legend">
            <span className="legend-item">
              <span className="session-dot running" /> running in another window
            </span>
            <span className="legend-item">
              <span className="session-dot unread" /> unread
            </span>
          </div>
        ) : undefined
      }
    >
      {filtered.length === 0 && (
        <div className="drawer-empty">
          {query.trim() && searching ? (
            "Searching…"
          ) : query.trim() ? (
            <>
              No matching sessions.
              {searchError ? (
                <>
                  <br />
                  <span className="composer-error">Search failed: {searchError}</span>
                </>
              ) : null}
            </>
          ) : scope === "archived" ? (
            archivedError ? (
              <>
                Couldn't read the archive.
                <br />
                <span className="composer-error">{archivedError}</span>
              </>
            ) : (
              "Nothing is archived. Archived sessions leave this list on every client and can be restored at any time."
            )
          ) : activeSessions.length === 0 && hasChildSessions ? (
            "Only subagent sessions exist here. Start a parent session to begin a conversation."
          ) : activeSessions.length === 0 && !allProjects ? (
            <>
              No sessions in this folder.
              <br />
              <button
                type="button"
                className="menu-item manage"
                onClick={onToggleAll}
                style={{ marginTop: "8px" }}
              >
                Show all projects
              </button>
            </>
          ) : (
            "No sessions yet. Start a new one."
          )}
        </div>
      )}
      <div
        className="session-list"
        role="list"
        aria-label={scope === "archived" ? "Archived sessions" : "Sessions"}
      >
        {groups.map((group) => {
          const grouped = view !== "recent";
          const stateKey = `${view}:${group.key}`;
          const open = !grouped || expanded[stateKey] !== false;
          return (
            <div className="session-group" key={group.key}>
              {grouped && (
                <div className="session-group-head">
                  <button
                    type="button"
                    className="session-group-toggle"
                    aria-expanded={open}
                    onClick={() => toggleGroup(group.key)}
                    title={group.detail ?? group.label}
                  >
                    <span className={`chev${open ? " open" : ""}`}>▸</span>
                    <span className="session-group-label">{group.label}</span>
                    <span className="session-group-count">{group.sessions.length}</span>
                  </button>
                  {group.detail && group.detail !== group.label && (
                    <span className="session-group-detail">{group.detail}</span>
                  )}
                  {view === "projects" && scope === "active" && group.key !== "No folder" && (
                    <button
                      type="button"
                      className="session-action"
                      title={`New session in ${group.label}`}
                      aria-label={`New session in ${group.label}`}
                      onClick={() => onNewIn(group.key)}
                    >
                      <Icon name="plus" size={13} />
                    </button>
                  )}
                </div>
              )}
              {open &&
                group.sessions.map((s) => {
                  const unread = (s.time.idle ?? 0) > (s.time.viewed ?? 0);
                  const running = runningIds?.has(s.id) ?? false;
                  const showFolder = scope === "archived" || view !== "projects";
                  const folder = showFolder ? folderName(s.location.directory) : undefined;
                  return (
                    <div
                      key={s.id}
                      className={`session-row${s.id === activeId ? " active" : ""}${
                        unread ? " unread" : ""
                      }${running ? " running" : ""}`}
                      onClick={() => onSelect(s.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelect(s.id);
                        }
                      }}
                      role="listitem"
                      aria-current={s.id === activeId ? "true" : undefined}
                      tabIndex={0}
                      onMouseLeave={() => {
                        if (confirming === s.id) setConfirming(undefined);
                      }}
                      title={
                        running
                          ? "Running in another window"
                          : unread
                            ? "Finished, not viewed yet"
                            : undefined
                      }
                    >
                      <span className="session-title">
                        {s.title ?? "Untitled"}
                        {running && <span className="session-dot running" title="Running" />}
                        {unread && <span className="session-dot unread" title="Unread" />}
                      </span>
                      {folder && (
                        <span className="session-location" title={s.location.directory}>
                          <Icon name="folder" size={12} />
                          {folder}
                        </span>
                      )}
                      <span className="session-meta">
                        {formatTokens(totalTokens(s.tokens))} tok · {formatCost(s.cost)} ·{" "}
                        {relativeTime(s.time.updated)}
                        {scope === "archived" && s.time.archived !== undefined
                          ? ` · archived ${relativeTime(s.time.archived)}`
                          : ""}
                      </span>
                      <span className="session-actions">
                        {confirming === s.id ? (
                          /*
                           * Labelled, not two icons. The old pair was an X to
                           * delete and a tick to cancel, so the destructive
                           * click looked identical to the one that armed it.
                           */
                          <>
                            <button
                              type="button"
                              className="session-action text danger"
                              title="Delete permanently. This cannot be undone."
                              aria-label={`Delete ${s.title ?? "Untitled"} permanently`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void onDelete(s.id);
                                setConfirming(undefined);
                              }}
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              className="session-action text"
                              title="Keep session"
                              aria-label={`Keep ${s.title ?? "Untitled"}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirming(undefined);
                              }}
                            >
                              Cancel
                            </button>
                          </>
                        ) : scope === "archived" ? (
                          <>
                            <button
                              type="button"
                              className="session-action"
                              title="Restore session"
                              aria-label={`Restore ${s.title ?? "Untitled"}`}
                              disabled={archiving === s.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void setArchivedState(s.id, false);
                              }}
                            >
                              <Icon name="eye" size={13} />
                            </button>
                            <button
                              type="button"
                              className="session-action delete"
                              title="Delete session permanently"
                              aria-label={`Delete ${s.title ?? "Untitled"} permanently`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirming(s.id);
                              }}
                            >
                              <Icon name="trash" size={13} />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="session-action"
                              title="Move to another workspace folder"
                              aria-label={`Move ${s.title ?? "Untitled"} to another workspace folder`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void onMove(s.id);
                              }}
                            >
                              <Icon name="branch" size={13} />
                            </button>
                            <button
                              type="button"
                              className="session-action"
                              title="Archive session (hidden in every client, restorable)"
                              aria-label={`Archive ${s.title ?? "Untitled"}`}
                              disabled={archiving === s.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void setArchivedState(s.id, true);
                              }}
                            >
                              <Icon name="eyeOff" size={13} />
                            </button>
                            <button
                              type="button"
                              className="session-action delete"
                              title="Delete permanently. This cannot be undone."
                              aria-label={`Delete ${s.title ?? "Untitled"} permanently`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirming(s.id);
                              }}
                            >
                              <Icon name="trash" size={13} />
                            </button>
                          </>
                        )}
                      </span>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
      {query.trim().length > 0 && nextCursor && (
        <div className="session-load-more">
          <button
            type="button"
            className="chip"
            disabled={searching}
            onClick={() => void loadMore()}
          >
            {searching ? "loading…" : "Load more results"}
          </button>
        </div>
      )}
    </Drawer>
  );
}
