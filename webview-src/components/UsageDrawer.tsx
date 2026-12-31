import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatCost, formatTokens } from "../lib/format";
import { Drawer } from "./Drawer";
import { SkeletonRows } from "./Loading";
import { rpc, type SessionStats, type SessionSummary } from "../lib/rpc";
import type { GoUsageState, GoUsageWindowID } from "../../src/protocol";
import type { ContextUsage } from "../../src/contextUsage";
import { formatLatency, formatThroughput, modelTimings } from "../lib/modelTimings";
import {
  type Range,
  type UsagePeriod,
  dateInputValue,
  formatRange,
  getLocalTimezone,
  inRange,
  parseDateInput,
  periodToRange,
} from "../lib/usageRange";

export type UsageScope = "total" | "project" | "session";

/**
 * Every session, archived included. Archiving hides a conversation from the
 * list, it does not refund its tokens, so a usage total that drops when a
 * session is archived would be wrong. The archived scope is its own server
 * filter, hence two reads.
 */
async function everySession(): Promise<SessionSummary[]> {
  const [active, archived] = await Promise.all([
    rpc
      .call<SessionSummary[]>("session.list", { allProjects: true })
      .catch(() => [] as SessionSummary[]),
    rpc
      .call<SessionSummary[]>("session.list", { allProjects: true, archived: true })
      .catch(() => [] as SessionSummary[]),
  ]);
  return [...active, ...archived];
}

/**
 * Aggregate per-project model rows into one row per model — the server emits
 * duplicates when the same model was used across directories (verified live
 * via scripts/stats-probe.mjs).
 */
function aggregateModels(rows: SessionStats["models"]): SessionStats["models"] {
  const byKey = new Map<string, SessionStats["models"][number]>();
  for (const r of rows) {
    const cur = byKey.get(r.model);
    if (!cur) {
      byKey.set(r.model, { ...r, tokens: { ...r.tokens } });
      continue;
    }
    cur.steps += r.steps;
    cur.cost += r.cost;
    cur.tokens.input += r.tokens.input;
    cur.tokens.output += r.tokens.output;
    cur.tokens.reasoning += r.tokens.reasoning;
    cur.tokens.cacheRead += r.tokens.cacheRead;
    cur.tokens.cacheWrite += r.tokens.cacheWrite;
  }
  return [...byKey.values()].sort((a, b) => b.cost - a.cost);
}

/** Last ~6 weeks of activity, rendered as pure-CSS bars (no chart lib). */
function ActivityBars({ activity }: { activity: SessionStats["activity"] }) {
  const recent = useMemo(() => activity.slice(-42), [activity]);
  if (recent.length === 0) return null;
  const max = Math.max(1, ...recent.map((a) => a.steps));
  return (
    <div className="usage-bars" role="img" aria-label="Daily activity">
      {recent.map((a) => (
        <span
          key={a.date}
          className="usage-bar"
          style={{ height: `${Math.max((a.steps / max) * 100, 4)}%` }}
          title={`${a.date}: ${a.steps.toLocaleString()} steps`}
        />
      ))}
    </div>
  );
}

function normalizeDir(p: string): string {
  return p
    .replace(/[\\/]+$/, "")
    .toLowerCase()
    .replace(/\\/g, "/");
}

function isInProject(sessionDir: string, workspaceDir: string): boolean {
  const a = normalizeDir(sessionDir);
  const b = normalizeDir(workspaceDir);
  return a === b || a.startsWith(b + "/");
}

function statsFromSessions(
  sessions: SessionSummary[],
  workspaceDir?: string,
  range?: Range,
): SessionStats {
  let filtered = workspaceDir
    ? sessions.filter((s) => isInProject(s.location.directory, workspaceDir))
    : sessions;
  if (range && (range.from !== undefined || range.to !== undefined)) {
    filtered = filtered.filter((s) => {
      const t = s.time.updated ?? s.time.created;
      return inRange(t, range);
    });
  }
  let cost = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  const byModel = new Map<string, SessionStats["models"][number]>();
  let subagents = 0;
  for (const s of filtered) {
    cost += s.cost ?? 0;
    input += s.tokens.input ?? 0;
    output += s.tokens.output ?? 0;
    reasoning += s.tokens.reasoning ?? 0;
    cacheRead += s.tokens.cache.read ?? 0;
    cacheWrite += s.tokens.cache.write ?? 0;
    if (s.parentID) subagents += 1;
    if (s.model) {
      const key = `${s.model.providerID}/${s.model.id}`;
      const cur = byModel.get(key);
      const tok = {
        input: s.tokens.input ?? 0,
        output: s.tokens.output ?? 0,
        reasoning: s.tokens.reasoning ?? 0,
        cacheRead: s.tokens.cache.read ?? 0,
        cacheWrite: s.tokens.cache.write ?? 0,
      };
      if (!cur) {
        byModel.set(key, {
          model: key,
          steps: 1,
          cost: s.cost ?? 0,
          tokens: tok,
        });
      } else {
        cur.steps += 1;
        cur.cost += s.cost ?? 0;
        cur.tokens.input += tok.input;
        cur.tokens.output += tok.output;
        cur.tokens.reasoning += tok.reasoning;
        cur.tokens.cacheRead += tok.cacheRead;
        cur.tokens.cacheWrite += tok.cacheWrite;
      }
    }
  }
  return {
    sessions: filtered.length,
    subagents,
    prompts: filtered.length,
    steps: filtered.length,
    cost,
    activeDays: 0,
    streak: 0,
    tokens: { input, output, reasoning, cacheRead, cacheWrite },
    tools: { mode: "none" },
    activity: [],
    models: [...byModel.values()].sort((a, b) => b.cost - a.cost),
    ...(range && (range.from !== undefined || range.to !== undefined) ? { range } : {}),
  };
}

function statsForSession(s: SessionSummary): SessionStats {
  const tokens = {
    input: s.tokens.input ?? 0,
    output: s.tokens.output ?? 0,
    reasoning: s.tokens.reasoning ?? 0,
    cacheRead: s.tokens.cache.read ?? 0,
    cacheWrite: s.tokens.cache.write ?? 0,
  };
  const modelKey = s.model ? `${s.model.providerID}/${s.model.id}` : undefined;
  return {
    sessions: 1,
    subagents: 0,
    prompts: 1,
    steps: 1,
    cost: s.cost ?? 0,
    activeDays: 0,
    streak: 0,
    tokens,
    tools: { mode: "none" },
    activity: [],
    models: modelKey ? [{ model: modelKey, steps: 1, cost: s.cost ?? 0, tokens }] : [],
  };
}

interface Props {
  onClose(): void;
  /** Active session messages, for the transcript-derived model timing rows. */
  messages?: readonly unknown[];
  workspaceDir?: string;
  activeId?: string;
}

const PERIOD_STORAGE_KEY = "oc2.usagePeriod";
const CUSTOM_FROM_KEY = "oc2.usageCustomFrom";
const CUSTOM_TO_KEY = "oc2.usageCustomTo";

function loadInitialPeriod(): UsagePeriod {
  try {
    const v = localStorage.getItem(PERIOD_STORAGE_KEY);
    if (v === "7d" || v === "30d" || v === "mtd" || v === "all" || v === "custom") return v;
  } catch {
    /* ignore */
  }
  return "mtd";
}

function loadInitialCustom(): Range | undefined {
  try {
    const f = localStorage.getItem(CUSTOM_FROM_KEY);
    const t = localStorage.getItem(CUSTOM_TO_KEY);
    const from = f ? Number(f) : undefined;
    const to = t ? Number(t) : undefined;
    if (from !== undefined || to !== undefined) {
      return {
        ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
        ...(to !== undefined && Number.isFinite(to) ? { to } : {}),
      };
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export function UsageDrawer({ onClose, workspaceDir, activeId, messages }: Props) {
  const [scope, setScope] = useState<UsageScope>("total");
  const [period, setPeriod] = useState<UsagePeriod>(() => loadInitialPeriod());
  const [customRange, setCustomRange] = useState<Range | undefined>(() => loadInitialCustom());
  const [stats, setStats] = useState<SessionStats | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [estimated, setEstimated] = useState(false);
  // cache per scope+period so switching is instant after first load
  const [cache, setCache] = useState<Map<string, SessionStats>>(new Map());
  /** Monotonic load sequence — a slow response must never win over a newer scope switch. */
  const loadSeqRef = useRef(0);

  const range = useMemo(() => periodToRange(period, customRange), [period, customRange]);
  const timezone = useMemo(() => getLocalTimezone(), []);
  const rangeLabel = useMemo(() => {
    if (period === "all") return "All time";
    if (period === "custom") return formatRange(customRange, "Custom range");
    if (period === "7d") return "Last 7 days";
    if (period === "30d") return "Last 30 days";
    if (period === "mtd") return formatRange(range);
    return formatRange(range);
  }, [period, customRange, range]);

  const cacheKey = useMemo(() => {
    const r =
      range.from !== undefined || range.to !== undefined
        ? `${range.from ?? ""}-${range.to ?? ""}`
        : "all";
    return `${scope}:${period}:${r}:${workspaceDir ?? ""}:${activeId ?? ""}`;
  }, [scope, period, range.from, range.to, workspaceDir, activeId]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setError(undefined);
    setEstimated(false);
    // serve from cache if present
    const cached = cache.get(cacheKey);
    if (cached) {
      setStats(cached);
      return;
    }
    setLoading(true);
    try {
      let next: SessionStats | undefined;
      let usedFallback = false;
      const hasRange = range.from !== undefined || range.to !== undefined;
      const rangeParams = hasRange
        ? {
            ...(range.from !== undefined ? { from: range.from } : {}),
            ...(range.to !== undefined ? { to: range.to } : {}),
            timezone,
          }
        : {};

      if (scope === "total") {
        try {
          next = await rpc.call<SessionStats>("session.stats", hasRange ? rangeParams : {});
          // if server ignored range (returned more than expected), we can't detect, but keep as is
        } catch {
          // fallback to client aggregation for date-bounded total
          const all = await everySession();
          next = statsFromSessions(all, undefined, hasRange ? range : undefined);
          usedFallback = true;
        }
        // if we have a fallback need when hasRange but stats were large, optionally refine via client
        // we keep server result as source of truth
      } else if (scope === "project") {
        // Try server-scoped stats via Project.ID first for richer data (tools/activity)
        let projectId: string | undefined;
        try {
          const cur = await rpc.call<Record<string, unknown>>(
            "project.current",
            workspaceDir ? { directory: workspaceDir } : {},
          );
          const id = cur?.id;
          if (typeof id === "string" && id.length > 0) projectId = id;
          // some servers return { data: { id } } wrapper
          if (!projectId && typeof (cur as { data?: unknown })?.data === "object") {
            const inner = (cur as { data: Record<string, unknown> }).data;
            if (typeof inner.id === "string") projectId = inner.id;
          }
        } catch {
          // ignore — fallback to client aggregation
        }
        if (projectId) {
          try {
            next = await rpc.call<SessionStats>("session.stats", {
              project: projectId,
              ...rangeParams,
            });
          } catch {
            // fallback below
          }
        }
        if (!next) {
          // Client-side fallback: aggregate sessions filtered to workspaceDir + range
          const all = await everySession();
          next = statsFromSessions(all, workspaceDir, hasRange ? range : undefined);
          usedFallback = true;
        } else if (hasRange && !next.range) {
          // server didn't echo range, inject for subtitle
          next = { ...next, range };
        }
      } else if (scope === "session") {
        if (!activeId) {
          if (loadSeqRef.current !== seq) return;
          setError("No active session. Select a session first.");
          setStats(undefined);
          setLoading(false);
          return;
        }
        // Find active session from list
        const all = await everySession();
        if (loadSeqRef.current !== seq) return;
        const found = all.find((s) => s.id === activeId);
        if (!found) {
          setError("Active session not found.");
          setStats(undefined);
          setLoading(false);
          return;
        }
        if (hasRange) {
          const t = found.time.updated ?? found.time.created;
          if (!inRange(t, range)) {
            next = {
              sessions: 0,
              subagents: 0,
              prompts: 0,
              steps: 0,
              cost: 0,
              activeDays: 0,
              streak: 0,
              tokens: {
                input: 0,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              tools: { mode: "none" },
              activity: [],
              models: [],
              range,
            };
          } else {
            next = statsForSession(found);
            // attach range for subtitle
            (next as SessionStats).range = range;
          }
          // if session is out of range, tools/models still empty
        } else {
          next = statsForSession(found);
        }
      }
      if (next) {
        if (loadSeqRef.current !== seq) return;
        // Hoisted narrowed copy: `next` is a `let`, so TS cannot narrow it
        // inside the setCache closure below (non-null assertions are banned).
        const result: SessionStats = hasRange && !next.range ? { ...next, range } : next;
        setStats(result);
        setEstimated(usedFallback);
        setCache((prev) => {
          const m = new Map(prev);
          m.set(cacheKey, result);
          return m;
        });
      }
    } catch (e) {
      if (loadSeqRef.current !== seq) return;
      setError(e instanceof Error ? e.message : String(e));
      setStats(undefined);
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [scope, workspaceDir, activeId, cache, cacheKey, range, timezone]);

  useEffect(() => {
    void load();
  }, [load]);

  // reset cache when workspace/session changes invalidate project/session scopes
  useEffect(() => {
    setCache((prev) => {
      const m = new Map(prev);
      for (const k of [...m.keys()]) {
        if (k.startsWith("project:") || k.startsWith("session:")) m.delete(k);
      }
      return m;
    });
  }, [workspaceDir, activeId]);

  // persist period + custom range
  useEffect(() => {
    try {
      localStorage.setItem(PERIOD_STORAGE_KEY, period);
    } catch {
      /* ignore */
    }
  }, [period]);
  useEffect(() => {
    try {
      if (customRange === undefined) {
        localStorage.removeItem(CUSTOM_FROM_KEY);
        localStorage.removeItem(CUSTOM_TO_KEY);
        return;
      }
      if (period === "custom") {
        if (customRange.from !== undefined)
          localStorage.setItem(CUSTOM_FROM_KEY, String(customRange.from));
        else localStorage.removeItem(CUSTOM_FROM_KEY);
        if (customRange.to !== undefined)
          localStorage.setItem(CUSTOM_TO_KEY, String(customRange.to));
        else localStorage.removeItem(CUSTOM_TO_KEY);
      }
    } catch {
      /* ignore */
    }
  }, [period, customRange]);

  const models = useMemo(() => {
    if (!stats) return [];
    const agg = aggregateModels(stats.models);
    // Only show models that actually consumed tokens (drawer was showing every catalog entry)
    return agg.filter((m) => {
      const total =
        m.tokens.input +
        m.tokens.output +
        m.tokens.reasoning +
        m.tokens.cacheRead +
        m.tokens.cacheWrite;
      return total > 0;
    });
  }, [stats]);
  const tokenTotal = stats
    ? stats.tokens.input +
      stats.tokens.output +
      stats.tokens.reasoning +
      stats.tokens.cacheRead +
      stats.tokens.cacheWrite
    : 0;

  const projectLabel = workspaceDir
    ? (workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? workspaceDir)
    : "Project";

  return (
    <Drawer
      title="Usage & stats"
      onClose={onClose}
      toolbar={
        <div className="usage-controls">
          <div className="usage-scope">
            <span className="oc2-pop-filters" role="group" aria-label="Usage scope">
              {(["total", "project", "session"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`oc2-pop-fchip${scope === k ? " on" : ""}`}
                  aria-pressed={scope === k}
                  onClick={() => setScope(k)}
                  disabled={k === "session" && !activeId}
                  title={
                    k === "session" && !activeId
                      ? "No active session"
                      : k === "project" && !workspaceDir
                        ? "No workspace folder"
                        : undefined
                  }
                >
                  {k === "total" ? "Total" : k === "project" ? projectLabel : "Session"}
                </button>
              ))}
            </span>
            {scope === "project" && workspaceDir && (
              <span className="usage-scope-hint" title={workspaceDir}>
                {workspaceDir}
              </span>
            )}
            {scope === "session" && activeId && (
              <span className="usage-scope-hint" title={activeId}>
                {activeId.slice(0, 8)}…
              </span>
            )}
          </div>
          <div className="usage-period">
            <span className="oc2-pop-filters" role="group" aria-label="Usage period">
              {(["7d", "30d", "mtd", "all", "custom"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`oc2-pop-fchip${period === k ? " on" : ""}`}
                  aria-pressed={period === k}
                  onClick={() => setPeriod(k)}
                  title={
                    k === "7d"
                      ? "Last 7 days"
                      : k === "30d"
                        ? "Last 30 days"
                        : k === "mtd"
                          ? "Month to date"
                          : k === "all"
                            ? "All time"
                            : "Custom date range"
                  }
                >
                  {k === "7d"
                    ? "7d"
                    : k === "30d"
                      ? "30d"
                      : k === "mtd"
                        ? "MTD"
                        : k === "all"
                          ? "All"
                          : "Custom"}
                </button>
              ))}
            </span>
            <span className="usage-range-label" title={timezone}>
              {rangeLabel} · {timezone}
            </span>
          </div>
          {period === "custom" && (
            <div className="usage-custom-dates">
              <label className="usage-date-field">
                <span>From</span>
                <input
                  type="date"
                  value={dateInputValue(customRange?.from)}
                  onChange={(e) => {
                    const v = parseDateInput(e.target.value);
                    setCustomRange((prev) => ({ ...prev, from: v }));
                  }}
                />
              </label>
              <label className="usage-date-field">
                <span>To</span>
                <input
                  type="date"
                  value={dateInputValue(customRange?.to)}
                  onChange={(e) => {
                    const v = parseDateInput(e.target.value);
                    // include end-of-day
                    const end = v !== undefined ? v + 24 * 3600 * 1000 - 1 : undefined;
                    setCustomRange((prev) => ({ ...prev, to: end }));
                  }}
                />
              </label>
              {customRange?.from !== undefined || customRange?.to !== undefined ? (
                <button
                  type="button"
                  className="usage-clear"
                  onClick={() => setCustomRange(undefined)}
                  title="Clear custom range"
                >
                  Clear
                </button>
              ) : null}
            </div>
          )}
        </div>
      }
    >
      <GoUsageSection />
      <CompactionSection />
      {error && <div className="composer-error">{error}</div>}
      {loading && !stats && !error && <SkeletonRows rows={4} label="Loading usage" />}
      {!loading && !stats && !error && <div className="drawer-empty">No data</div>}
      {stats && (
        <>
          {period !== "all" && stats.sessions === 0 && (
            <div className="usage-hint">No activity in this period.</div>
          )}
          {estimated && (
            <div className="usage-hint">
              Estimated from local session data; server statistics were unavailable.
            </div>
          )}
          <div className="usage-grid">
            <div className="usage-cell">
              <span className="usage-num">{stats.sessions.toLocaleString()}</span>
              <span className="usage-label">sessions</span>
            </div>
            <div className="usage-cell">
              <span
                className="usage-num"
                title={estimated ? "Estimated from local session data" : undefined}
              >
                {estimated ? "—" : stats.prompts.toLocaleString()}
              </span>
              <span className="usage-label">prompts{estimated ? " (est.)" : ""}</span>
            </div>
            <div className="usage-cell">
              <span
                className="usage-num"
                title={estimated ? "Estimated from local session data" : undefined}
              >
                {estimated ? "—" : stats.steps.toLocaleString()}
              </span>
              <span className="usage-label">steps{estimated ? " (est.)" : ""}</span>
            </div>
            <div className="usage-cell">
              <span className="usage-num">{formatCost(stats.cost)}</span>
              <span className="usage-label">total cost</span>
            </div>
            {scope === "total" ? (
              <>
                <div className="usage-cell">
                  <span className="usage-num">{stats.streak.toLocaleString()}</span>
                  <span className="usage-label">day streak</span>
                </div>
                <div className="usage-cell">
                  <span className="usage-num">{stats.activeDays.toLocaleString()}</span>
                  <span className="usage-label">active days</span>
                </div>
              </>
            ) : (
              <div className="usage-cell">
                <span className="usage-num">—</span>
                <span className="usage-label" title="Global only">
                  {scope === "project" ? "project" : "session"} scope
                </span>
              </div>
            )}
          </div>

          {scope === "total" && <ActivityBars activity={stats.activity} />}
          {scope !== "total" && stats.activity.length === 0 && (
            <div className="usage-hint">Activity &amp; streak are global totals only.</div>
          )}

          <div className="usage-section">tokens</div>
          <div className="usage-row">
            <span>input</span>
            <span>{formatTokens(stats.tokens.input)}</span>
          </div>
          <div className="usage-row">
            <span>output</span>
            <span>{formatTokens(stats.tokens.output)}</span>
          </div>
          {stats.tokens.reasoning > 0 && (
            <div className="usage-row">
              <span>reasoning</span>
              <span>{formatTokens(stats.tokens.reasoning)}</span>
            </div>
          )}
          {(stats.tokens.cacheRead > 0 || stats.tokens.cacheWrite > 0) && (
            <div className="usage-row">
              <span>cache (read + write)</span>
              <span>{formatTokens(stats.tokens.cacheRead + stats.tokens.cacheWrite)}</span>
            </div>
          )}
          <div className="usage-row strong">
            <span>total</span>
            <span>{formatTokens(tokenTotal)}</span>
          </div>
          {scope === "session" && activeId && <SessionContextSection sessionID={activeId} />}
          {scope === "session" && activeId && <ModelTimingSection messages={messages ?? []} />}
          {stats.tools.mode !== "none" ? (
            <>
              <div className="usage-section">tool calls</div>
              <div className="usage-row">
                <span>total</span>
                <span>{stats.tools.totals.calls.toLocaleString()}</span>
              </div>
              <div className="usage-row">
                <span>reliability</span>
                <span>
                  {stats.tools.totals.calls > 0
                    ? `${Math.round(
                        (stats.tools.totals.succeeded / stats.tools.totals.calls) * 100,
                      )}% succeeded`
                    : "—"}
                </span>
              </div>
              {(stats.tools.totals.failed > 0 || stats.tools.totals.unfinished > 0) && (
                <div className="usage-row">
                  <span>failed / unfinished</span>
                  <span>
                    {stats.tools.totals.failed.toLocaleString()} /{" "}
                    {stats.tools.totals.unfinished.toLocaleString()}
                  </span>
                </div>
              )}
              {stats.tools.mode === "detail" &&
                [...stats.tools.usage]
                  .sort((a, b) => b.calls - a.calls)
                  .slice(0, 8)
                  .map((t) => (
                    <div key={t.name} className="usage-row">
                      <span>{t.name}</span>
                      <span>
                        {t.calls.toLocaleString()}
                        {t.calls > 0 ? ` · ${Math.round((t.succeeded / t.calls) * 100)}%` : ""}
                      </span>
                    </div>
                  ))}
            </>
          ) : scope !== "total" ? (
            <div className="usage-hint">Tool calls are global totals only.</div>
          ) : null}

          {models.length > 0 && (
            <>
              <div className="usage-section">by model</div>
              {models.map((m) => (
                <div key={m.model} className="usage-row">
                  <span className="usage-model" title={m.model}>
                    {m.model}
                  </span>
                  <span>
                    {formatCost(m.cost)} ·{" "}
                    {formatTokens(
                      m.tokens.input +
                        m.tokens.output +
                        m.tokens.reasoning +
                        m.tokens.cacheRead +
                        m.tokens.cacheWrite,
                    )}
                  </span>
                </div>
              ))}
            </>
          )}

          <ServiceSection />
        </>
      )}
    </Drawer>
  );
}

/**
 * Closed-by-default diagnostics: how many locations the server holds in memory,
 * and whether a V1 migration still needs attention. Nothing here is needed for
 * normal use, so it stays collapsed and out of the way.
 */
function ServiceSection() {
  const [locations, setLocations] = useState<Array<Record<string, unknown>>>([]);
  const [migration, setMigration] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const load = useCallback(async (): Promise<void> => {
    const [locs, mig] = await Promise.all([
      rpc.call<Array<Record<string, unknown>>>("debug.locations").catch(() => []),
      rpc.call<{ status?: string }>("migration.status").catch(() => undefined),
    ]);
    setLocations(Array.isArray(locs) ? locs : []);
    setMigration(mig?.status);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const evict = async (directory: string): Promise<void> => {
    setBusy(directory);
    setError(undefined);
    try {
      await rpc.call("debug.evictLocation", { directory });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <details className="usage-service">
      <summary>
        service
        {migration && migration !== "completed" ? (
          <span className="usage-warn"> · migration {migration}</span>
        ) : null}
      </summary>
      <div className="usage-hint">
        Folders the server is holding in memory. Dropping one stops it watching that folder; it
        comes back the next time you use it.
      </div>
      {locations.length === 0 ? (
        <div className="usage-hint">No loaded folders reported.</div>
      ) : (
        locations.map((row, i) => {
          const directory = typeof row.directory === "string" ? row.directory : "";
          return (
            <div key={i} className="usage-row">
              <span className="usage-model" title={directory}>
                {directory}
              </span>
              <button
                type="button"
                className="chip"
                disabled={!directory || busy === directory}
                title="Drop this folder from the server's memory"
                onClick={() => void evict(directory)}
              >
                {busy === directory ? "dropping…" : "drop"}
              </button>
            </div>
          );
        })
      )}
      {error && <div className="usage-hint">{error}</div>}
      {migration && migration !== "completed" ? (
        <div className="usage-hint">
          V1 migration is {migration}. Finish it in an OpenCode terminal.
        </div>
      ) : null}
    </details>
  );
}

/** How often the open drawer re-reads the Go limits (the host memoizes too). */
const GO_USAGE_POLL_MS = 60_000;
/** Slower ticker that only refreshes the reset countdowns between reads. */
const GO_USAGE_TICK_MS = 30_000;

const GO_WINDOWS: ReadonlyArray<{ id: GoUsageWindowID; label: string; hint: string }> = [
  { id: "rolling", label: "Session", hint: "5-hour rolling window" },
  { id: "weekly", label: "Weekly", hint: "7-day window" },
  { id: "monthly", label: "Monthly", hint: "Current billing month" },
];

/**
 * Where a rejected credential is fixed: create an API key, or sign in. The Go
 * usage route takes either, and the daemon exposes both through the console.
 */
const GO_CONSOLE_URL = "https://opencode.ai/console";

/** "3h 42m" / "2d 11h" - the reset countdown the bars show. */
function resetInText(ms: number): string {
  if (ms <= 0) return "resetting now";
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  const mins = minutes % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return mins > 0 ? `${mins}m` : "<1m";
}

/** "checked just now" / "checked 4m ago" - how old the numbers on screen are. */
function checkedAgeText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 45) return "checked just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `checked ${minutes}m ago`;
  return `checked ${Math.round(minutes / 60)}h ago`;
}

/**
 * OpenCode Go subscription bars: the rolling (5h), weekly and monthly windows
 * the dashboard shows. This is the ONLY place they appear, and the whole section
 * is invisible unless this machine holds a Go key - the host answers
 * `kind: "none"` without a network call in that case, so a non-Go user sees the
 * drawer exactly as before.
 */
function GoUsageSection() {
  const [state, setState] = useState<GoUsageState | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async (force: boolean): Promise<void> => {
    setBusy(true);
    try {
      const next = await rpc.call<GoUsageState>("usage.go", force ? { force: true } : {});
      setState(next);
    } catch (e) {
      // The host answers with a state; a bridge failure is the only throw.
      setState({
        kind: "error",
        errorKind: "unreachable",
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setNowMs(Date.now());
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const present = state !== undefined && state.kind !== "none";

  // Only a Go plan user polls at all: with no key there is nothing to ask for.
  useEffect(() => {
    if (!present) return;
    const timer = setInterval(() => void load(false), GO_USAGE_POLL_MS);
    return () => clearInterval(timer);
  }, [present, load]);

  // Re-render for the countdowns without asking the host again.
  useEffect(() => {
    if (!present) return;
    const timer = setInterval(() => setNowMs(Date.now()), GO_USAGE_TICK_MS);
    return () => clearInterval(timer);
  }, [present]);

  if (!present || !state) return null;
  const checkedAt =
    state.checkedAt !== undefined ? checkedAgeText(nowMs - state.checkedAt) : undefined;

  return (
    <section className="go-usage" aria-label="OpenCode Go usage">
      <div className="go-usage-head">
        <span
          className="go-usage-title"
          title="Account-wide OpenCode Go limits, read from opencode.ai"
        >
          OpenCode Go
        </span>
        {checkedAt && <span className="go-usage-age">{checkedAt}</span>}
        <button
          type="button"
          className="chip"
          disabled={busy}
          title="Check the OpenCode Go limits now"
          onClick={() => void load(true)}
        >
          {busy ? "checking…" : "refresh"}
        </button>
      </div>
      {state.error && (
        <div className="usage-hint">
          {state.error}
          {state.stale ? " Showing the last values that were read." : ""}
          {state.errorKind === "unauthorized" && (
            <>
              {" "}
              <button
                type="button"
                className="chip"
                title="Open the OpenCode Console to create an API key or sign in"
                onClick={() =>
                  void rpc.call("url.open", { url: GO_CONSOLE_URL }).catch(() => undefined)
                }
              >
                OpenCode Console
              </button>
            </>
          )}
        </div>
      )}
      {GO_WINDOWS.map((w) => {
        const win = state.windows?.[w.id];
        const usable = win !== undefined && (win.status === undefined || win.status === "ok");
        const pct = usable && win ? Math.round(win.percent) : undefined;
        const tone = pct === undefined ? "" : pct >= 90 ? " hot" : pct >= 70 ? " warn" : "";
        const reset = win?.resetsAt !== undefined ? resetInText(win.resetsAt - nowMs) : undefined;
        return (
          <div className="go-usage-row" key={w.id}>
            <span className="go-usage-label" title={w.hint}>
              {w.label}
            </span>
            <span className="go-usage-value">
              {pct === undefined ? (
                <span className="go-usage-unavailable">
                  {win?.status && win.status !== "ok" ? win.status : "unavailable"}
                </span>
              ) : (
                <>
                  <span className="go-usage-pct">{pct}%</span>
                  <span className="go-usage-used"> used</span>
                  {reset && <span className="go-usage-reset"> · resets in {reset}</span>}
                </>
              )}
            </span>
            {/*
              The meter is its own grid row spanning both columns, never a cell
              beside the value text: as a `1fr` cell it sized itself to whatever
              that row's countdown happened to be ("3h 42m" vs "18d 5h"), so the
              three tracks came out different lengths and could not be compared
              at a glance. Same width by construction now (fixed 2026-10-11).
            */}
            <span
              className="go-usage-meter"
              role="img"
              aria-label={
                pct === undefined ? `${w.label}: unavailable` : `${w.label}: ${pct}% used`
              }
            >
              <span
                className={`go-usage-fill${tone}`}
                style={{ width: `${pct === undefined ? 0 : Math.max(pct, 3)}%` }}
              />
            </span>
          </div>
        );
      })}
    </section>
  );
}

/**
 * Where the active session's context went right now (2.4.6 `context/usage`):
 * the measured window, per-bucket composition and the last steps. Shown only
 * in session scope, because the route answers for one session. Prompt text
 * never crosses the bridge (the host normalizer drops it), so the breakdown
 * is accounting only.
 */
function SessionContextSection({ sessionID }: { sessionID: string }) {
  const [usage, setUsage] = useState<ContextUsage | undefined>(undefined);
  const [available, setAvailable] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await rpc.call<{ available?: boolean; usage?: ContextUsage | null }>(
          "session.context",
          { sessionID },
        );
        if (cancelled) return;
        setAvailable(res?.available === true);
        setUsage(res?.usage ?? undefined);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionID]);

  if (error) return <div className="usage-hint">{error}</div>;
  if (!available) {
    return (
      <div className="usage-hint">
        A per-session context breakdown needs OpenCode 2.4.6 or newer.
      </div>
    );
  }
  if (!usage) return null;

  const { window: win, cache } = usage;
  const windowPct =
    win.limit > 0 ? Math.min(100, Math.round((win.measured / win.limit) * 100)) : undefined;
  const tone =
    windowPct === undefined ? "" : windowPct >= 90 ? " hot" : windowPct >= 70 ? " warn" : "";
  const total = win.measured > 0 ? win.measured : usage.estimatedTotal;
  const recentSteps = usage.steps.slice(-6);

  return (
    <>
      <div className="usage-section">this session&apos;s context now</div>
      <div className="usage-row">
        <span>window</span>
        <span>
          {formatTokens(win.measured)}
          {win.limit > 0 ? ` of ${formatTokens(win.limit)}` : " (size not reported)"}
          {windowPct !== undefined ? ` · ${windowPct}%` : ""}
        </span>
      </div>
      {win.limit > 0 && windowPct !== undefined && (
        <span
          className="go-usage-meter"
          role="img"
          aria-label={`Context window: ${windowPct}% used`}
        >
          <span
            className={`go-usage-fill${tone}`}
            style={{ width: `${Math.max(windowPct, 2)}%` }}
          />
        </span>
      )}
      {usage.compactionCount > 0 && (
        <div className="usage-row">
          <span>compacted</span>
          <span>
            {usage.compactionCount} time{usage.compactionCount === 1 ? "" : "s"}
          </span>
        </div>
      )}
      {(cache.last.cacheRead > 0 || cache.last.cacheWrite > 0 || cache.last.input > 0) && (
        <>
          <div className="usage-row">
            <span>cache read (last step)</span>
            <span>{formatTokens(cache.last.cacheRead)}</span>
          </div>
          <div className="usage-row">
            <span>cache write (last step)</span>
            <span>{formatTokens(cache.last.cacheWrite)}</span>
          </div>
          {cache.misses > 0 && (
            <div className="usage-row">
              <span>cache misses (session)</span>
              <span>{cache.misses.toLocaleString()}</span>
            </div>
          )}
        </>
      )}
      {usage.buckets.map((bucket) => (
        <div key={bucket.id}>
          <div className="usage-row">
            <span>{bucket.id}</span>
            <span>
              {formatTokens(bucket.tokens)}
              {total > 0 ? ` · ${Math.round((bucket.tokens / total) * 100)}%` : ""}
            </span>
          </div>
          {bucket.items.slice(0, 3).map((item) => (
            <div className="usage-hint" key={item.id} title={item.id}>
              {item.label} · {formatTokens(item.tokens)}
            </div>
          ))}
        </div>
      ))}
      {recentSteps.length > 0 && (
        <>
          <div className="usage-section">recent steps</div>
          {recentSteps.map((step) => (
            <div className="usage-row" key={step.seq}>
              <span title={step.primary ? `largest growth: ${step.primary}` : undefined}>
                {step.label || `step ${step.seq}`}
              </span>
              <span>
                {formatTokens(step.prompt)}
                {step.delta > 0 ? ` · +${formatTokens(step.delta)}` : ""}
              </span>
            </div>
          ))}
        </>
      )}
      {usage.promptSource === "estimated" && (
        <div className="usage-hint">Token counts are estimated from characters.</div>
      )}
    </>
  );
}

/**
 * Transcript-derived per-model timings for the active session. This is an
 * approximation from assistant message timestamps (no provider telemetry
 * route exists), so it is labelled as such and stays in session scope only.
 */
function ModelTimingSection({ messages }: { messages: readonly unknown[] }) {
  const rows = useMemo(() => modelTimings(messages), [messages]);
  return (
    <>
      <div className="usage-section">model timings (approx.)</div>
      <div className="usage-hint">
        Derived from this session&apos;s message timestamps, not provider telemetry.
      </div>
      {rows.length === 0 && <div className="usage-hint">No completed timed steps yet.</div>}
      {rows.map((row) => (
        <div className="usage-row" key={row.model}>
          <span className="usage-model" title={row.model}>
            {row.model}
          </span>
          <span>
            {row.steps} step{row.steps === 1 ? "" : "s"} · avg {formatLatency(row.avgStepMs)} ·{" "}
            {row.avgFirstTokenMs !== undefined
              ? `${formatLatency(row.avgFirstTokenMs)} first token`
              : "no first-token time"}{" "}
            · {formatThroughput(row.outputTokensPerSec)}
          </span>
        </div>
      ))}
    </>
  );
}

/**
 * Top-level daemon compaction settings, in the global config: the token
 * buffer that triggers compaction and whether summaries run in the
 * background. Empty buffer / "daemon default" clears the key back to the
 * daemon default. Saving writes the global config file and asks the daemon
 * to reload, the same path provider settings take.
 */
function CompactionSection() {
  const [bufferDraft, setBufferDraft] = useState("");
  const [backgroundDraft, setBackgroundDraft] = useState<"default" | "on" | "off">("default");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);

  useEffect(() => {
    void (async () => {
      try {
        const res = await rpc.call<{
          buffer?: string | number | null;
          background?: boolean | null;
        }>("config.compaction", {});
        setBufferDraft(res?.buffer === null || res?.buffer === undefined ? "" : String(res.buffer));
        setBackgroundDraft(
          res?.background === true ? "on" : res?.background === false ? "off" : "default",
        );
        setLoaded(true);
      } catch {
        /* the section simply stays at its empty defaults */
      }
    })();
  }, []);

  const save = async (): Promise<void> => {
    const raw = bufferDraft.trim();
    let buffer: string | number | null;
    if (raw === "") buffer = null;
    else if (/^\d+%$/.test(raw) && Number(raw.slice(0, -1)) <= 100) buffer = raw;
    else if (/^\d+$/.test(raw)) buffer = Number(raw);
    else {
      setError("Buffer must be a token count, a percentage like 20%, or empty for the default.");
      return;
    }
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const res = await rpc.call<{
        reloaded?: boolean;
        buffer?: string | number | null;
        background?: boolean | null;
      }>("config.compaction.set", {
        buffer,
        background: backgroundDraft === "on" ? true : backgroundDraft === "off" ? false : null,
      });
      setBufferDraft(res?.buffer === null || res?.buffer === undefined ? "" : String(res.buffer));
      setBackgroundDraft(
        res?.background === true ? "on" : res?.background === false ? "off" : "default",
      );
      setNote(
        res?.reloaded === false
          ? "Saved to your global config; the daemon did not reload, so restart it to apply."
          : "Saved to your global config; the daemon reloaded it.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="usage-service">
      <summary>compaction (daemon config)</summary>
      <div className="usage-hint">
        The token buffer left free before compaction triggers: a count, or a percentage of the model
        window like <code>20%</code>. Background summaries are on by default; turning them off keeps
        summaries foreground. Empty restores the daemon default.
      </div>
      <label className="usage-date-field">
        <span>buffer</span>
        <input
          type="text"
          value={bufferDraft}
          disabled={!loaded}
          spellCheck={false}
          placeholder="daemon default"
          onChange={(e) => setBufferDraft(e.target.value)}
        />
      </label>
      <label className="usage-date-field">
        <span>background summaries</span>
        <select
          value={backgroundDraft}
          disabled={!loaded}
          onChange={(e) =>
            setBackgroundDraft(
              e.target.value === "on" ? "on" : e.target.value === "off" ? "off" : "default",
            )
          }
        >
          <option value="default">daemon default (on)</option>
          <option value="on">on</option>
          <option value="off">off</option>
        </select>
      </label>
      <button
        type="button"
        className="chip primary"
        disabled={busy || !loaded}
        onClick={() => void save()}
      >
        {busy ? "saving…" : "save compaction settings"}
      </button>
      {note && <div className="usage-hint">{note}</div>}
      {error && <div className="usage-hint">{error}</div>}
    </details>
  );
}
