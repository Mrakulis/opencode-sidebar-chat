import type {
  AgentInfo,
  ModelInfo,
  OpenCodeClient,
  SessionInfo,
  SessionMessageInfo,
  JsonValue,
} from "@opencode/client";
import path from "node:path";
import type {
  InboxReplaceInput,
  InboxReplaceResult,
  SessionStats,
  SessionStatsTokenTotals,
  VcsFileChange,
  VcsStatusSummary,
} from "./protocol";
import { workingChangeTotals } from "./workingDiffPlan";
import { mergeConfigLayers, mcpServerEntries } from "./configLayers";
import { GO_AUTH_ENTRY, GO_CONSOLE_INTEGRATION } from "./goUsage";
import { isChatModel } from "./modelTypes";
import { parseSpeechCatalog } from "./speech";
import { parseVoiceModelsAnswer, type VoiceModelsAnswer } from "./voice";

/**
 * The ONLY module that calls the OpenCode V2 client.
 *
 * OpenCode 2 is out of beta (`@opencode/client@2.x`); every call site in this
 * extension goes through these functions so upstream changes localize here.
 * Keep it free of `vscode` imports so it stays unit-testable under plain node.
 */

export interface ApiAdapterDeps {
  getClient(): OpenCodeClient;
}

/** One authored policy statement plus the config file that authored it.
 *  Structurally identical to `PolicyStatement` in `webview-src/lib/policies.ts`;
 *  the two live in separate bundles, so the wire shape is declared per side. */
export interface PolicyStatementWire {
  action: PolicyActionWire;
  resource: string;
  effect: "allow" | "deny";
  source?: string;
}

/**
 * The policy actions a released daemon accepts, then the legacy spelling.
 *
 * Verified against `@opencode/client@2.5.1` on 2026-12-09, where
 * `ConfigEntry.info.policies[]` declares exactly eleven actions: `provider.use`
 * and `tool.use` (2.0.25), `integration.use` (2.0.25), `integration.connect`,
 * `mcp.use`, `skill.use`, `plugin.use` (2.2.3), `websearch.use` (2.2.6),
 * `experimental.tool.auto` and `experimental.permission.save` (2.4.4) and
 * `experimental.server.pair` (2.4.6). `permission` is the legacy spelling this
 * client was first written against; the released union no longer contains it, but
 * a config written for an older daemon still uses it, so dropping it would make
 * those statements vanish from the explanation instead of being shown.
 *
 * **This list has fallen behind the union twice** (2.2.3/2.2.6, then 2.4.4/
 * 2.4.6), and both times the symptom was silent: a statement the daemon enforces
 * disappears from the screen that explains why a tool call was refused. Re-read
 * the union at each new upstream tag.
 *
 * Keep this list in step with `webview-src/lib/policies.ts`: a statement the
 * daemon enforces must never be filtered out of the reason a tool call failed.
 */
export const POLICY_ACTIONS = [
  "provider.use",
  "tool.use",
  "integration.use",
  "integration.connect",
  "mcp.use",
  "skill.use",
  "plugin.use",
  "websearch.use",
  "experimental.tool.auto",
  "experimental.permission.save",
  "experimental.server.pair",
  "permission",
] as const;

export type PolicyActionWire = (typeof POLICY_ACTIONS)[number];

/** True for an action this client shows. */
export function isPolicyAction(value: unknown): value is PolicyActionWire {
  return typeof value === "string" && (POLICY_ACTIONS as readonly string[]).includes(value);
}

/**
 * One stored provider credential. `active` is authoritative on a daemon that
 * answers `credential.list` (2.0.20+); without it, index 0 of the integration's
 * `connections` is the account in use, because the server orders by
 * `asc(active), asc(time_created)`.
 */
export interface CredentialRef {
  id: string;
  label: string;
  active?: boolean;
  /** True when the integration also reports a matching environment variable. */
  envConflict?: boolean;
}

/**
 * Shape drift: several list endpoints return a BARE array while others wrap
 * `{ data }`. Normalize both so a server-side shape change degrades to an
 * empty list instead of a TypeError that blanks whole pickers.
 */
function asRows<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  const data = (res as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? (data as T[]) : [];
}

/**
 * The GLOBAL pending-list endpoints (`/api/permission/request`,
 * `/api/form/request`) are LOCATION-scoped: with no `location` the server
 * resolves it to its OWN cwd, so requests belonging to sessions in any other
 * directory come back empty. Verified live 2026-09-15 — a session in a temp dir
 * returned 0 rows unscoped and 1 row when scoped to that directory. Fan out
 * across the directories we know about and merge, deduping by row id.
 */
const MAX_LOCATION_FANOUT = 20;

/** Distinct, non-empty directory strings, capped (one request per directory). */
function normalizeDirectories(directories?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const directory of directories ?? []) {
    if (typeof directory !== "string" || directory.trim().length === 0) continue;
    const key = process.platform === "win32" ? directory.toLowerCase() : directory;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(directory);
    if (out.length >= MAX_LOCATION_FANOUT) break;
  }
  return out;
}

/** Merge rows from a location-scoped list across several locations. */
async function listAcrossLocations(
  directories: string[],
  fetchPage: (location: { directory: string }) => Promise<unknown>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const results = await Promise.allSettled(
    directories.map((directory) => fetchPage({ directory })),
  );
  for (const result of results) {
    if (result.status === "rejected") continue; // one bad location must not blank the others
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = asRows<Record<string, unknown>>(result.value);
    } catch {
      continue;
    }
    for (const row of rows) {
      const id = typeof row?.id === "string" ? row.id : undefined;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(row);
    }
  }
  return out;
}

/** Case-insensitive directory filter shared by sessionList and sessionSearch. */
function filterByDirectory(data: SessionInfo[], directory?: string): SessionInfo[] {
  const root = directory ? path.normalize(directory).toLowerCase() : undefined;
  if (!root) return data;
  const sep = path.sep.toLowerCase();
  const base = root.endsWith(sep) ? root : root + sep;
  return data.filter((s) => {
    const dir = s.location?.directory
      ? path.normalize(s.location.directory).toLowerCase()
      : undefined;
    return dir !== undefined && (dir === root || dir.startsWith(base));
  });
}

/** Row shape of model.list entries we rely on (SDK types drift around it). */
type ModelRow = Omit<ModelInfo, "enabled" | "limit"> & {
  enabled?: boolean;
  limit?: { context?: number };
  /**
   * `chat` | `decision` | `image` on a 2.2.0+ daemon.
   *
   * Absent from the locked 2.1.4 `ModelInfo`, which is why it is widened here
   * rather than bumping the client: `model.list` returns the live row and this
   * adapter spreads it, so the value is already in hand at runtime. `ModelType`
   * at 2.2.7 is `"chat" | "decision" | "image" | (string & {})`, so a filter must
   * exclude the known non-chat kinds and never "keep only chat" - a kind added
   * later would silently vanish from the picker.
   */
  type?: string;
};

/** Finite-number coercion: stats must never surface NaN in the UI. */
function finiteNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function statTokens(v: unknown): SessionStatsTokenTotals {
  const t = (v ?? {}) as Record<string, unknown>;
  const cache = (t.cache ?? {}) as Record<string, unknown>;
  return {
    input: finiteNum(t.input),
    output: finiteNum(t.output),
    reasoning: finiteNum(t.reasoning),
    cacheRead: finiteNum(cache.read),
    cacheWrite: finiteNum(cache.write),
  };
}

function statTools(v: unknown): SessionStats["tools"] {
  const t = (v ?? {}) as Record<string, unknown>;
  if (t.mode !== "summary" && t.mode !== "detail") return { mode: "none" };
  const tot = (t.totals ?? {}) as Record<string, unknown>;
  const totals = {
    calls: finiteNum(tot.calls),
    succeeded: finiteNum(tot.succeeded),
    failed: finiteNum(tot.failed),
    unfinished: finiteNum(tot.unfinished),
  };
  if (t.mode === "summary") return { mode: "summary", totals };
  const usage = Array.isArray(t.usage)
    ? (t.usage as Array<Record<string, unknown>>).map((u) => ({
        name: String(u.name ?? "?"),
        calls: finiteNum(u.calls),
        succeeded: finiteNum(u.succeeded),
        failed: finiteNum(u.failed),
        unfinished: finiteNum(u.unfinished),
      }))
    : [];
  return { mode: "detail", totals, usage };
}

/**
 * VCS location input. The pinned beta SDK types vcs inputs with a
 * double-nested location (`{location:{location:{directory}}}`), but the live
 * server reads the query param as a flat LocationRef
 * (`location[directory]=...`) — verified via scripts/vcs-probe.mjs: the
 * SDK-typed shape is silently ignored and the call resolves to the home
 * directory. The cast at the call sites bridges that drift (no `any`).
 */
function vcsLocation(directory?: string): { location: { directory: string } } | undefined {
  return directory ? { location: { directory } } : undefined;
}

/** One row of `vcs.diff`, before it becomes a changes-view entry. */
export interface VcsDiffRow {
  file: string;
  status?: "added" | "deleted" | "modified";
  additions?: number;
  deletions?: number;
}

export function createApi({ getClient }: ApiAdapterDeps) {
  /**
   * Fetch + normalize `vcs.status` rows. Returns undefined (not []) when the
   * location has no VCS — the chip hides its badge, callers treat it as empty.
   */
  const vcsStatusRows = async (directory?: string): Promise<VcsFileChange[] | undefined> => {
    try {
      const loc = vcsLocation(directory);
      const res = loc
        ? ((await getClient().vcs.status(
            loc as unknown as Parameters<OpenCodeClient["vcs"]["status"]>[0],
          )) as unknown)
        : ((await getClient().vcs.status()) as unknown);
      // Verified against SDK types: VcsStatusOutput wraps `data:
      // Array<VcsFileStatus>`; accept a bare array too (house rule).
      const rows: unknown[] = Array.isArray(res)
        ? res
        : (((res as Record<string, unknown>).data as unknown[] | undefined) ?? []);
      const out: VcsFileChange[] = [];
      for (const raw of rows) {
        const row = (raw ?? {}) as Record<string, unknown>;
        const file = typeof row.file === "string" ? row.file : "";
        if (!file) continue;
        out.push({
          file,
          additions: typeof row.additions === "number" ? row.additions : 0,
          deletions: typeof row.deletions === "number" ? row.deletions : 0,
          status: row.status === "added" || row.status === "deleted" ? row.status : "modified",
        });
      }
      return out;
    } catch {
      // No VCS / not a git repo — expected failure, chip just shows no badge.
      return undefined;
    }
  };

  /**
   * Fetch `vcs.diff` as per-file rows plus the joined patch text.
   *
   * The rows exist so a changes view can render from URIs (the server stubs the
   * patch for very large files); `text` is the fallback for a client with no Git
   * provider. `base` selects the ref for `branch` and `committed` and is ignored
   * by `working`, exactly as the route documents.
   */
  const fetchVcsDiff = async (
    mode: "working" | "branch" | "committed",
    directory?: string,
    base?: string,
  ): Promise<{ rows: VcsDiffRow[]; text: string }> => {
    const res = await getClient().vcs.diff({
      mode,
      ...(base ? { base } : {}),
      ...(directory ? { location: { directory } } : {}),
    } as never);
    const out = (res as { data?: unknown }).data ?? (res as unknown);
    if (typeof out === "string") return { rows: [], text: out };
    if (Array.isArray(out)) {
      const rows: VcsDiffRow[] = [];
      const patches: string[] = [];
      for (const raw of out) {
        const r = (raw ?? {}) as Record<string, unknown>;
        const file = typeof r.file === "string" ? r.file : typeof r.path === "string" ? r.path : "";
        if (typeof r.patch === "string" && r.patch) patches.push(r.patch);
        if (!file) continue;
        rows.push({
          file,
          ...(r.status === "added" || r.status === "deleted" || r.status === "modified"
            ? { status: r.status }
            : {}),
          ...(typeof r.additions === "number" ? { additions: r.additions } : {}),
          ...(typeof r.deletions === "number" ? { deletions: r.deletions } : {}),
        });
      }
      return { rows, text: patches.join("\n") };
    }
    const rec = (out ?? {}) as Record<string, unknown>;
    return {
      rows: [],
      text: typeof rec.diff === "string" ? rec.diff : typeof rec.text === "string" ? rec.text : "",
    };
  };

  /**
   * GA 2.0 scopes `worktree.*` by `projectID` again (the beta `location` scope
   * is gone). Resolve it from `/api/location`, which reports the project the
   * server associates with a directory. Returns undefined when the server
   * cannot resolve one, so callers can degrade instead of throwing a shape
   * error.
   */
  const projectIDFor = async (directory?: string): Promise<string | undefined> => {
    try {
      const res = await getClient().location.get(
        directory ? { location: { directory } } : undefined,
      );
      const id = (res as { project?: { id?: unknown } }).project?.id;
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    // 2.0.6 renamed `server.status()` to `server.info()` (GET /api/info).
    health: () => getClient().server.info(),

    // -- sessions ------------------------------------------------------------
    /**
     * `archived` is passed explicitly because the 2.1 list route only filters
     * when the flag is present: an unfiltered call returns archived sessions
     * too, and archiving rewrites `time.updated`, so a stale archived row would
     * reappear at the top of the recency list. `false` therefore always asks for
     * the active set, and the `time.archived` predicate is a second guard for a
     * daemon that ignores the query.
     */
    sessionList: async (
      directory?: string,
      opts?: { archived?: boolean },
    ): Promise<SessionInfo[]> => {
      // Server's `?directory=` filter is case-sensitive (drive letter `D:` vs
      // `d:` on Windows). Fetch all and filter case-insensitively here so
      // `d:\projects\...` matches stored `D:\projects\...`.
      const res = await getClient().session.list(
        opts?.archived === undefined ? undefined : { archived: opts.archived },
      );
      let data = asRows<SessionInfo>(res);
      if (opts?.archived === false) data = data.filter((s) => s.time?.archived === undefined);
      if (opts?.archived === true) data = data.filter((s) => s.time?.archived !== undefined);
      return filterByDirectory(data, directory);
    },
    /**
     * Server-side session search and pagination. `session.list` answers
     * `{data, cursor:{previous,next}}`, so paging is a cursor rather than an
     * offset, and `search` is matched by the server instead of by us. The
     * existing `sessionList` stays for the default view (it still case-folds
     * the directory filter, which the server does not).
     */
    sessionSearch: async (opts: {
      directory?: string;
      search?: string;
      limit?: number;
      cursor?: string;
      order?: "asc" | "desc";
      archived?: boolean;
    }): Promise<{ sessions: SessionInfo[]; next?: string }> => {
      const list = async (directory?: string): Promise<unknown> =>
        (await getClient().session.list({
          ...(directory ? { directory } : {}),
          ...(opts.search ? { search: opts.search } : {}),
          ...(opts.limit ? { limit: opts.limit } : {}),
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
          ...(opts.order ? { order: opts.order } : {}),
          ...(opts.archived === undefined ? {} : { archived: opts.archived }),
        } as never)) as unknown;
      let res = await list(opts.directory);
      let sessions = asRows<SessionInfo>(res);
      // The server's directory filter is case-sensitive; a scoped search that
      // misses because of path spelling retries once without the scope, then
      // applies the same local case-folded filter as sessionList.
      if (opts.directory && sessions.length === 0) {
        res = await list(undefined);
        sessions = asRows<SessionInfo>(res);
      }
      if (opts.directory) sessions = filterByDirectory(sessions, opts.directory);
      const next = (res as { cursor?: { next?: unknown } } | null)?.cursor?.next;
      return {
        sessions,
        ...(typeof next === "string" && next.length > 0 ? { next } : {}),
      };
    },
    sessionCreate: (input: {
      title?: string;
      agent?: string;
      directory?: string;
      model?: { id: string; providerID: string };
      parentID?: string;
    }): Promise<SessionInfo> => {
      const { directory, model, ...rest } = input;
      return getClient().session.create({
        ...rest,
        ...(model ? { model } : {}),
        location: directory ? { directory } : undefined,
      });
    },
    sessionGet: (sessionID: string): Promise<SessionInfo> => getClient().session.get({ sessionID }),
    /**
     * A session's own permission ruleset. `SessionInfo.permissions` is the read
     * side of the same field `session.update` writes, so the editor can round-trip.
     */
    sessionPermissions: async (
      sessionID: string,
    ): Promise<Array<{ action: string; resource: string; effect: string }>> => {
      const info = await getClient().session.get({ sessionID });
      const rules = (info as unknown as { permissions?: unknown }).permissions;
      if (!Array.isArray(rules)) return [];
      return rules.flatMap((r) => {
        const row = r as { action?: unknown; resource?: unknown; effect?: unknown };
        if (typeof row.action !== "string" || typeof row.resource !== "string") return [];
        return [
          {
            action: row.action,
            resource: row.resource,
            effect:
              row.effect === "allow" || row.effect === "deny" || row.effect === "ask"
                ? row.effect
                : "ask",
          },
        ];
      });
    },
    /** Replace a session's permission ruleset (`session.update`). */
    sessionSetPermissions: (
      sessionID: string,
      rules: Array<{ action: string; resource: string; effect: string }>,
    ): Promise<void> =>
      getClient()
        .session.update({ sessionID, permissions: rules as never })
        .then(() => undefined),
    sessionRemove: (sessionID: string): Promise<void> => getClient().session.remove({ sessionID }),
    /**
     * Archive or restore a session (`session.update` with the flag). Archiving is
     * event-sourced upstream: the daemon publishes `session.archived` and the
     * projector stamps `time.archived`, so nothing is destroyed and restoring is
     * the same call with `false`.
     *
     * The read-back is deliberate. A daemon older than 2.1 accepts the unknown
     * `archived` field and silently does nothing (measured against a live 2.0.32:
     * the update answered 204 and the session stayed unarchived), so trusting the
     * status code would report success while the row stayed in the list. The
     * stamp is the only evidence that anything happened.
     */
    sessionArchive: async (sessionID: string, archived: boolean): Promise<void> => {
      await getClient().session.update({ sessionID, archived });
      const info = await getClient().session.get({ sessionID });
      const stamped = (info as { time?: { archived?: number } }).time?.archived !== undefined;
      if (stamped !== archived) {
        throw new Error("the server accepted the request but did not change the session");
      }
    },
    // GA 2.0 folded `session.rename` into `session.update`.
    sessionRename: (sessionID: string, title: string): Promise<void> =>
      getClient().session.update({ sessionID, title }),

    // -- conversation --------------------------------------------------------
    messages: async (sessionID: string): Promise<SessionMessageInfo[]> => {
      const res = await getClient().message.list({ sessionID });
      return asRows<SessionMessageInfo>(res);
    },
    prompt: (input: {
      sessionID: string;
      id?: string;
      text: string;
      files?: Array<{
        uri: string;
        name?: string;
        description?: string;
        mention?: { start: number; end: number; text: string };
      }>;
      agents?: Array<{ name: string; mention?: { start: number; end: number; text: string } }>;
      skills?: Array<{ id: string; mention?: { start: number; end: number; text: string } }>;
      metadata?: Record<string, unknown>;
      delivery?: "steer" | "queue";
      resume?: boolean;
    }): Promise<unknown> =>
      getClient().session.prompt({
        sessionID: input.sessionID,
        ...(input.id ? { id: input.id } : {}),
        text: input.text,
        files: input.files,
        agents: input.agents,
        skills: input.skills,
        metadata: input.metadata as Record<string, JsonValue> | undefined,
        delivery: input.delivery,
        ...(input.resume === undefined ? {} : { resume: input.resume }),
      }),
    interrupt: (sessionID: string): Promise<unknown> =>
      getClient().session.interrupt({ sessionID }),
    /**
     * Move this session's running foreground jobs (shell, subagent) into
     * background observation without aborting them.
     *
     * Session-scoped because that is the server's unit of decision, and a
     * no-op when nothing is blocking: the daemon answers 204 with no body
     * either way, and reports what moved through a synthetic message in the
     * conversation (measured live, scripts/background-probe.mjs).
     */
    background: (sessionID: string): Promise<unknown> =>
      getClient().session.background({ sessionID }),
    /**
     * Block until the session's current execution fully settles. Used after
     * `interrupt` so the turn's teardown completes before a follow-up answer
     * is sent — without it the next prompt inherits the interrupted step and
     * errors "Step interrupted" (verified live 2026-09-04).
     */
    sessionWait: (sessionID: string): Promise<void> => getClient().session.wait({ sessionID }),
    compact: (sessionID: string): Promise<unknown> => getClient().session.compact({ sessionID }),
    // GA 2.0 dropped the `boundary` union; omitting `before` forks through the
    // end of the session, which is what the drawer always asked for.
    fork: (sessionID: string, before?: string): Promise<SessionInfo> =>
      getClient().session.fork({ sessionID, ...(before ? { before } : {}) }),

    // -- session parity (export / move / revert / context / inbox) -------------
    exportSession: async (sessionID: string): Promise<unknown> => {
      const res = await getClient().session.export({ sessionID });
      return res;
    },
    importSession: (payload: unknown): Promise<SessionInfo> =>
      getClient().session.import(payload as never),
    moveSession: (sessionID: string, directory: string): Promise<void> =>
      getClient().session.move({ sessionID, directory }),
    revertStage: (sessionID: string, messageID: string, files?: boolean): Promise<unknown> =>
      getClient().session.revert.stage({
        sessionID,
        messageID,
        ...(files !== undefined ? { files } : {}),
      }),
    revertClear: (sessionID: string): Promise<void> =>
      getClient().session.revert.clear({ sessionID }),
    revertCommit: (sessionID: string): Promise<void> =>
      getClient().session.revert.commit({ sessionID }),
    inboxList: async (sessionID: string): Promise<Array<Record<string, unknown>>> => {
      const res = (await getClient().session.inbox.list({
        sessionID,
      })) as unknown;
      return Array.isArray(res)
        ? (res as Array<Record<string, unknown>>)
        : (((res as { data?: unknown[] }).data ?? []) as Array<Record<string, unknown>>);
    },
    inboxCancel: (sessionID: string, inboxID: string): Promise<void> =>
      getClient().session.inbox.cancel({ sessionID, inboxID }),
    // GA 2.0 replaced `inbox.steer` / `inbox.queue` with `inbox.update`.
    inboxSteer: (sessionID: string, inboxID: string): Promise<void> =>
      getClient().session.inbox.update({ sessionID, inboxID, delivery: "steer" }),
    inboxQueue: (sessionID: string, inboxID: string): Promise<void> =>
      getClient().session.inbox.update({ sessionID, inboxID, delivery: "queue" }),
    /**
     * Safely replace one pending user item with the released list/prompt/cancel
     * primitives. The replacement is admitted parked first, so a failed edit
     * never removes the original. Both IDs are client-owned: a retry with the
     * same replacement ID reconciles an exact admission instead of duplicating.
     *
     * The API has no atomic replace operation, so this deliberately does not
     * promise queue-position preservation. Existing queued inputs move ahead of
     * the newly admitted replacement, which is surfaced in the UI.
     */
    inboxReplace: async (input: InboxReplaceInput): Promise<InboxReplaceResult> => {
      const pending = async () =>
        asRows<Record<string, unknown>>(
          await getClient().session.inbox.list({ sessionID: input.sessionID }),
        );
      const find = (rows: Array<Record<string, unknown>>, id: string) =>
        rows.find(
          (row) =>
            row.id === id && (row.type === undefined || row.type === null || row.type === "user"),
        );
      const replacementExists = async (): Promise<boolean> =>
        Boolean(find(await pending(), input.replacementID));
      const messageExists = async (id: string): Promise<boolean> =>
        asRows<Record<string, unknown>>(
          await getClient().message.list({ sessionID: input.sessionID }),
        ).some((row) => row.id === id);

      // Fast path for a retry after the whole transaction already committed.
      const initial = await pending();
      const initialReplacement = find(initial, input.replacementID);
      const initialOriginal = find(initial, input.originalID);
      if (!initialOriginal && !initialReplacement && (await messageExists(input.replacementID))) {
        return { ok: true, replacementID: input.replacementID, delivery: input.delivery };
      }
      if (!initialOriginal && initialReplacement) {
        if (input.delivery === "steer" && initialReplacement.delivery !== "steer") {
          await getClient().session.inbox.update({
            sessionID: input.sessionID,
            inboxID: input.replacementID,
            delivery: "steer",
          });
        }
        return { ok: true, replacementID: input.replacementID, delivery: input.delivery };
      }
      if (!initialOriginal) {
        return {
          ok: false,
          reason: "original-missing",
          message: "The queued follow-up was delivered or removed before the edit completed.",
          originalID: input.originalID,
          replacementID: input.replacementID,
        };
      }
      if (initialReplacement) {
        return {
          ok: false,
          reason: "rollback-uncertain",
          message: `A previous edit attempt already admitted replacement ${input.replacementID}; inspect both inbox items before retrying.`,
          originalID: input.originalID,
          replacementID: input.replacementID,
        };
      }

      try {
        await getClient().session.prompt({
          id: input.replacementID,
          sessionID: input.sessionID,
          text: input.text,
          files: input.files.map(({ uri, name, description, mention }) => ({
            uri,
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            ...(mention ? { mention } : {}),
          })),
          agents: input.agents,
          skills: input.skills,
          metadata: input.metadata as Record<string, JsonValue> | undefined,
          delivery: "queue",
          resume: false,
        });
      } catch (error) {
        // A transport failure can happen after durable admission. Reconcile by
        // the caller-owned ID before deciding whether the edit failed.
        if (!(await replacementExists())) throw error;
      }

      try {
        await getClient().session.inbox.cancel({
          sessionID: input.sessionID,
          inboxID: input.originalID,
        });
      } catch (error) {
        // The original may have won the idle-boundary race. If it is still
        // pending, withdraw the replacement and keep the editor's draft. If
        // the cancel response was merely lost, the original is gone and the
        // replacement is now authoritative.
        const rows = await pending();
        if (find(rows, input.originalID)) {
          try {
            await getClient().session.inbox.cancel({
              sessionID: input.sessionID,
              inboxID: input.replacementID,
            });
          } catch {
            return {
              ok: false,
              reason: "rollback-uncertain",
              message: `Could not safely finish the edit. Check inbox items ${input.originalID} and ${input.replacementID}.`,
              originalID: input.originalID,
              replacementID: input.replacementID,
            };
          }
          throw error;
        }
        if (await messageExists(input.originalID)) {
          // The original was delivered, not cancelled. Never leave its parked
          // replacement behind: that would silently run both messages.
          try {
            await getClient().session.inbox.cancel({
              sessionID: input.sessionID,
              inboxID: input.replacementID,
            });
          } catch {
            return {
              ok: false,
              reason: "rollback-uncertain",
              message: `The original prompt was delivered, but replacement ${input.replacementID} could not be removed.`,
              originalID: input.originalID,
              replacementID: input.replacementID,
            };
          }
          return {
            ok: false,
            reason: "original-missing",
            message:
              "The original queued follow-up was delivered before the edit completed; the edit remains in the composer.",
            originalID: input.originalID,
            replacementID: input.replacementID,
          };
        }
      }

      if (input.delivery === "steer") {
        try {
          await getClient().session.inbox.update({
            sessionID: input.sessionID,
            inboxID: input.replacementID,
            delivery: "steer",
          });
        } catch (error) {
          // Delivery mutation is idempotent from the client's perspective. A
          // retry sees the original gone and finishes this final step. Absence
          // means the steer was admitted, immediately promoted, and delivered.
          const replacement = find(await pending(), input.replacementID);
          if (!replacement || replacement.delivery === "steer")
            return {
              ok: true,
              replacementID: input.replacementID,
              delivery: input.delivery,
            };
          throw error;
        }
      }
      return { ok: true, replacementID: input.replacementID, delivery: input.delivery };
    },

    // -- ambient state (active sessions / unread / auto-title) ------------------
    /** IDs of sessions currently running in the foreground of ANY client. */
    sessionActive: async (): Promise<string[]> => {
      const res = (await getClient().session.active()) as unknown;
      // This beta returns a bare object map `{ [sessionID]: { type: "running" } }`.
      // Guard both shapes — an array wrapper or wrapped `{ data }` object.
      if (Array.isArray(res)) {
        return (res as Array<{ id?: unknown }>)
          .map((r) => (typeof r.id === "string" ? r.id : ""))
          .filter(Boolean);
      }
      const rec = (res ?? {}) as Record<string, unknown>;
      const inner = (rec.data ?? rec) as Record<string, unknown>;
      return Object.entries(inner)
        .filter(
          ([, v]) =>
            v === "running" ||
            (typeof v === "object" && v !== null && (v as { type?: unknown }).type === "running"),
        )
        .map(([k]) => k);
    },
    /** Mark a session's idle transition as viewed (clears its unread dot). */
    sessionView: (sessionID: string, idle: number): Promise<void> =>
      getClient().session.view({ sessionID, idle }),
    /** Transient title text generated from session context (no history mutation). */
    sessionGenerate: async (sessionID: string, prompt: string): Promise<string | undefined> => {
      const res = (await getClient().session.generate({
        sessionID,
        prompt,
      })) as unknown;
      const d = (res ?? {}) as { data?: unknown };
      const text = (
        d.data && typeof d.data === "object"
          ? (d.data as Record<string, unknown>).text
          : typeof res === "object" && res !== null
            ? (d as { text?: unknown }).text
            : undefined
      ) as unknown;
      return typeof text === "string" && text.length > 0 ? text : undefined;
    },

    // -- usage stats -----------------------------------------------------------
    /**
     * Aggregated usage (server-side session.stats). Without a project it
     * returns the global aggregate across ALL projects (verified live
     * 2026-08-27: bare call returns tools.mode "summary"). With a project
     * it scopes to that Project.ID — used by the Usage drawer Project tab.
     * Date-bounded: `from`/`to` are epoch ms, `timezone` is an IANA name
     * (webview pulls via Intl.DateTimeFormat). Server returns `range` echo.
     */
    sessionStats: async (opts?: {
      project?: string;
      from?: number;
      to?: number;
      timezone?: string;
    }): Promise<SessionStats> => {
      const hasArgs = Boolean(
        opts?.project || opts?.from !== undefined || opts?.to !== undefined || opts?.timezone,
      );
      const rawArgs = hasArgs
        ? ({
            ...(opts?.project ? { project: opts.project } : {}),
            ...(opts?.from !== undefined ? { from: opts.from } : {}),
            ...(opts?.to !== undefined ? { to: opts.to } : {}),
            ...(opts?.timezone ? { timezone: opts.timezone } : {}),
          } as never)
        : undefined;
      const res = (await (rawArgs
        ? (getClient().session.stats as unknown as (a: unknown) => Promise<unknown>)(rawArgs)
        : getClient().session.stats())) as unknown;
      const d = (res ?? {}) as Record<string, unknown>;
      const s = (d.data ?? d) as Record<string, unknown>;
      // server may echo range as {from,to} with numbers or ISO strings
      const rawRange = s.range as Record<string, unknown> | undefined;
      let range: SessionStats["range"] | undefined;
      if (rawRange && typeof rawRange === "object") {
        const rf = rawRange.from;
        const rt = rawRange.to;
        const toNum = (v: unknown): number | undefined => {
          if (typeof v === "number" && Number.isFinite(v)) return v;
          if (typeof v === "string" && v.trim() !== "") {
            const n = Number(v);
            if (Number.isFinite(n)) return n;
            const t = Date.parse(v);
            if (Number.isFinite(t)) return t;
          }
          return undefined;
        };
        const fromNum = toNum(rf);
        const toNumV = toNum(rt);
        if (fromNum !== undefined || toNumV !== undefined) {
          range = {
            ...(fromNum !== undefined ? { from: fromNum } : {}),
            ...(toNumV !== undefined ? { to: toNumV } : {}),
          };
        }
      }
      // if server didn't echo, preserve the requested range so UI subtitle still shows
      if (!range && (opts?.from !== undefined || opts?.to !== undefined)) {
        range = {
          ...(opts?.from !== undefined ? { from: opts.from } : {}),
          ...(opts?.to !== undefined ? { to: opts.to } : {}),
        };
      }
      return {
        sessions: finiteNum(s.sessions),
        subagents: finiteNum(s.subagents),
        prompts: finiteNum(s.prompts),
        steps: finiteNum(s.steps),
        cost: finiteNum(s.cost),
        activeDays: finiteNum(s.activeDays),
        streak: finiteNum(s.streak),
        tokens: statTokens(s.tokens),
        tools: statTools(s.tools),
        activity: Array.isArray(s.activity)
          ? (s.activity as Array<Record<string, unknown>>)
              .map((a) => ({
                date: String(a.date ?? ""),
                steps: finiteNum(a.steps),
              }))
              .filter((a) => a.date !== "")
          : [],
        models: Array.isArray(s.models)
          ? (s.models as Array<Record<string, unknown>>).map((m) => {
              // Verified live 2026-08-27: `model` arrives as a flat
              // "provider/id" string — normalize object refs too, just in case.
              const ref = m.model;
              const model =
                typeof ref === "string"
                  ? ref
                  : ref && typeof ref === "object"
                    ? `${String((ref as Record<string, unknown>).providerID ?? "?")}/${String((ref as Record<string, unknown>).id ?? "?")}`
                    : "?";
              return {
                model,
                steps: finiteNum(m.steps),
                cost: finiteNum(m.cost),
                tokens: statTokens(m.tokens),
              };
            })
          : [],
        ...(range ? { range } : {}),
      };
    },

    // -- pickers -------------------------------------------------------------
    models: async (): Promise<Array<ModelInfo & { context: number }>> => {
      const rows = asRows<ModelRow>(await getClient().model.list());
      return (
        rows
          // `image` and `decision` models arrive in the same list on a 2.2.0+
          // daemon and cannot answer a prompt, so the picker never offers them.
          .filter((m) => m.enabled !== false && isChatModel(m))
          // Allowlist the picker fields: a model row can carry `settings`
          // (with an apiKey), `headers` (e.g. Authorization) or `body`. The
          // webview must never see a credential, so never spread the raw row.
          .map((m) => ({
            id: (m as unknown as { modelID?: string }).modelID ?? m.id,
            modelID: (m as unknown as { modelID?: string }).modelID ?? m.id,
            providerID: m.providerID,
            name: m.name,
            ...(m.family !== undefined ? { family: m.family } : {}),
            // Variant ids only: the raw objects can carry headers/body/settings,
            // which must never reach the webview (same rule as the row fields).
            ...(Array.isArray(m.variants)
              ? {
                  variants: m.variants.flatMap((variant) =>
                    typeof (variant as { id?: unknown })?.id === "string"
                      ? [{ id: (variant as { id: string }).id }]
                      : [],
                  ),
                }
              : {}),
            ...(m.cost !== undefined ? { cost: m.cost } : {}),
            ...(m.type !== undefined ? { type: m.type } : {}),
            // Capability summary for the model manager (display only).
            ...(m.capabilities && typeof m.capabilities === "object"
              ? {
                  capabilities: {
                    ...(typeof m.capabilities.tools === "boolean"
                      ? { tools: m.capabilities.tools }
                      : {}),
                    ...(typeof m.capabilities.temperature === "boolean"
                      ? { temperature: m.capabilities.temperature }
                      : {}),
                    ...(Array.isArray(m.capabilities.input)
                      ? {
                          input: m.capabilities.input.filter(
                            (value): value is string => typeof value === "string",
                          ),
                        }
                      : {}),
                    ...(Array.isArray(m.capabilities.output)
                      ? {
                          output: m.capabilities.output.filter(
                            (value): value is string => typeof value === "string",
                          ),
                        }
                      : {}),
                  },
                }
              : {}),
            ...(typeof (m as { status?: unknown }).status === "string"
              ? { status: (m as { status: string }).status }
              : {}),
            ...(typeof (m as { time?: { released?: unknown } }).time?.released === "number"
              ? { released: (m as { time: { released: number } }).time.released }
              : {}),
            enabled: m.enabled !== false,
            // normalize: downstream expects top-level `context` = limit.context
            context: m.limit?.context ?? 0,
          })) as unknown as Array<ModelInfo & { context: number }>
      );
    },
    speechModels: async () => {
      const rows = asRows<ModelRow>(await getClient().model.list());
      return parseSpeechCatalog(rows);
    },
    /** The daemon's own voice engine list (2.1.3+), or undefined when absent. */
    voiceModels: async (): Promise<VoiceModelsAnswer | undefined> => {
      try {
        return parseVoiceModelsAnswer(await getClient().experimental.voice.models());
      } catch {
        return undefined;
      }
    },
    agents: async (): Promise<AgentInfo[]> => {
      const rows = asRows<AgentInfo>(await getClient().agent.list());
      return rows.filter((a) => !a.hidden && a.mode !== "subagent");
    },
    switchModel: (
      sessionID: string,
      model: { id: string; providerID: string; variant?: string },
    ): Promise<void> => getClient().session.switchModel({ sessionID, model }),
    switchAgent: (sessionID: string, agent: string): Promise<void> =>
      getClient().session.switchAgent({ sessionID, agent }),

    // -- permissions ---------------------------------------------------------
    pendingPermissions: async (
      directories?: string[],
    ): Promise<{ data: Array<Record<string, unknown>> }> => {
      const dirs = normalizeDirectories(directories);
      if (dirs.length === 0) {
        return {
          data: asRows<Record<string, unknown>>(await getClient().permission.request.list()),
        };
      }
      return {
        data: await listAcrossLocations(dirs, (location) =>
          getClient().permission.request.list({ location }),
        ),
      };
    },
    replyPermission: (
      sessionID: string,
      requestID: string,
      reply: "once" | "always" | "reject",
      message?: string,
    ): Promise<void> =>
      // `message` is optional reject feedback (V2 docs: Permissions ->
      // Approvals); the server ignores it for allow replies.
      // GA 2.0 renamed the decision field `reply` -> `decision`.
      getClient().permission.reply({
        sessionID,
        requestID,
        decision: reply,
        ...(message ? { message } : {}),
      }),

    // -- forms -----------------------------------------------------------------
    formsList: async (opts?: {
      sessionID?: string;
      directories?: string[];
    }): Promise<Array<Record<string, unknown>>> => {
      if (opts?.sessionID) {
        // GA 2.0: session-scoped forms live under `session.form.list`.
        const rows = await getClient().session.form.list({ sessionID: opts.sessionID });
        return rows as unknown as Array<Record<string, unknown>>;
      }
      const dirs = normalizeDirectories(opts?.directories);
      if (dirs.length === 0) {
        // GA 2.0: the global pending-form route is `form.list` (was
        // `form.request.list`). Same location scoping as permissions.
        const res = await getClient().form.list();
        return (res.data ?? []) as Array<Record<string, unknown>>;
      }
      return listAcrossLocations(dirs, (location) => getClient().form.list({ location }));
    },
    formReply: async (
      sessionID: string,
      formID: string,
      answer: Record<string, string | number | boolean | ReadonlyArray<string>>,
    ): Promise<void> => {
      await getClient().session.form.reply({ sessionID, formID, answer });
    },
    formCancel: async (sessionID: string, formID: string, message?: string): Promise<void> => {
      // 2.0.21 added an optional `message` query so a cancelled question can
      // tell the model why instead of just rejecting it.
      await getClient().session.form.cancel({
        sessionID,
        formID,
        ...(message && message.trim().length > 0 ? { message: message.trim() } : {}),
      });
    },

    // -- misc ----------------------------------------------------------------
    findFiles: async (
      query: string,
      directory?: string,
    ): Promise<Array<Record<string, unknown>>> => {
      // FileFindOutput is a raw {location,data} wrapper on this beta — the
      // @-mention picker consumed it bare and crashed into its own catch,
      // leaving mentions permanently empty.
      const res = await getClient().file.find({
        query,
        location: directory ? { directory } : undefined,
      });
      return asRows<Record<string, unknown>>(res);
    },
    /**
     * Location-scoped project references (config `references`). Attached by
     * root alias in prompts; hidden ones are filtered by the caller.
     */
    referenceList: async (directory?: string): Promise<Array<Record<string, unknown>>> => {
      // Same location drift as vcs: the SDK types double-nest `location`, the
      // server reads a flat LocationRef. Cast bridges it (verified pattern).
      const loc = directory ? ({ location: { directory } } as never) : undefined;
      const res = (await (loc
        ? getClient().reference.list(loc)
        : getClient().reference.list())) as unknown;
      return Array.isArray(res)
        ? (res as Array<Record<string, unknown>>)
        : (((res as { data?: unknown[] }).data ?? []) as Array<Record<string, unknown>>);
    },
    fileRead: async (path: string): Promise<string> => {
      const res = await getClient().file.read({ path });
      const bytes = res instanceof Uint8Array ? res : new Uint8Array(res as ArrayBuffer);
      return new TextDecoder().decode(bytes).slice(0, 4000);
    },
    commands: async (): Promise<Array<{ name: string; description?: string }>> => {
      const res = await getClient().command.list();
      return (res.data ?? []).map((c) => ({
        name: c.name,
        description: typeof c.description === "string" ? c.description : undefined,
      }));
    },
    skills: async (): Promise<
      Array<{ id: string; name: string; description?: string; path?: string }>
    > => {
      const res = await getClient().skill.list();
      // GA 2.0 dropped `SkillInfo.slash`; every listed skill is slash-eligible.
      // `content` is deliberately not forwarded: the catalog would carry
      // every skill's full body into the webview on each refresh, and the
      // skills drawer reads `SKILL.md` on demand through `skills.file`.
      return (res.data ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        description: typeof s.description === "string" ? s.description : undefined,
        path: typeof s.path === "string" ? s.path : undefined,
      }));
    },
    sessionCommand: (sessionID: string, command: string, args?: string): Promise<unknown> =>
      // GA 2.0 renamed the `command` field to `name` and dropped `arguments`:
      // `text` is the rendered prompt body the TUI would show.
      getClient().session.command({
        sessionID,
        name: command,
        text: args ?? "",
      }),
    sessionSkill: (sessionID: string, skill: string): Promise<void> =>
      getClient().session.skill({ sessionID, id: skill }),
    defaultModel: async () => {
      const res = await getClient().model.default();
      return res.data;
    },
    mcpList: () => getClient().mcp.list(),
    /**
     * Effective service config (merged layers) — exposes per-server mcp settings.
     *
     * `config.get()` answers one entry per config DOCUMENT, not a merged object,
     * so this goes through `mergeConfigLayers` (see `src/configLayers.ts` for the
     * measurement and for what the merge does and does not claim). Read flat, the
     * per-document payload always answered `{}`, which broke the MCP drawer's
     * prefill and its Code Mode toggle.
     */
    configGet: async (): Promise<Record<string, unknown>> => {
      const res = (await getClient().config.get()) as unknown as { data?: unknown };
      return mergeConfigLayers(res);
    },
    /**
     * `experimental.policies` per config DOCUMENT, for the read-only policy
     * explainer. `config.get` answers with one entry per file (each with its
     * own `path` and its own `experimental.policies`), which is what the
     * precedence model needs: `configGet` above flattens the response and
     * would lose the authoring file. Live-verified 2026-09-26 on 2.0.16.
     *
     * Console-appended statements belong to no document and are not visible
     * here, so this can only ever report AUTHORED policy.
     */
    configDocuments: async (): Promise<Array<{ path: string; info: Record<string, unknown> }>> => {
      const res = (await getClient().config.get()) as unknown as { data?: unknown };
      const data = res?.data ?? res;
      if (!Array.isArray(data)) return [];
      const out: Array<{ path: string; info: Record<string, unknown> }> = [];
      for (const raw of data as Array<Record<string, unknown>>) {
        if (raw?.type !== undefined && raw.type !== "document") continue;
        if (typeof raw.path !== "string" || raw.path.length === 0) continue;
        const info =
          typeof raw.info === "object" && raw.info !== null
            ? (raw.info as Record<string, unknown>)
            : {};
        out.push({ path: raw.path, info });
      }
      return out;
    },
    configPolicies: async (): Promise<PolicyStatementWire[]> => {
      const res = (await getClient().config.get()) as unknown as { data?: unknown };
      const data = res?.data ?? res;
      if (!Array.isArray(data)) return [];
      const out: PolicyStatementWire[] = [];
      for (const raw of data as Array<Record<string, unknown>>) {
        // `type: "directory"` entries are location markers with no `info`.
        if (raw?.type !== undefined && raw.type !== "document") continue;
        const info = raw?.info as
          { policies?: unknown; experimental?: { policies?: unknown } } | undefined;
        // Authored policies sit at the TOP LEVEL of a config document since
        // 2.0.29, beside `permissions`, which also keeps `experimental.policies`
        // for compatibility (verified in the generated types at v2.0.32: both
        // exist). Read the old key when the new one is absent, or a config
        // authored the other way would be explained as having no policies at all.
        const policies = Array.isArray(info?.policies)
          ? info.policies
          : info?.experimental?.policies;
        if (!Array.isArray(policies)) continue;
        const source = typeof raw.path === "string" ? raw.path : undefined;
        for (const p of policies as Array<Record<string, unknown>>) {
          const action = p?.action;
          const effect = p?.effect;
          // A statement the daemon would drop as invalid must not be shown as if
          // it were live, so only pass through the released actions (and the
          // legacy `permission` spelling) with effects and a string resource.
          if (!isPolicyAction(action)) continue;
          if (effect !== "allow" && effect !== "deny") continue;
          if (typeof p.resource !== "string" || !p.resource) continue;
          out.push({ action, resource: p.resource, effect, source });
        }
      }
      return out;
    },
    /**
     * MCP resource catalog: concrete resources plus resource templates.
     * McpResourceCatalogOutput is {location, data:{resources, templates}}, but
     * accept a bare {resources, templates} too (the house rule for shape drift).
     */
    mcpResources: async (): Promise<{
      resources: Array<Record<string, unknown>>;
      templates: Array<Record<string, unknown>>;
    }> => {
      const res = await getClient().mcp.resource.catalog();
      const cat = res as unknown as {
        resources?: unknown;
        templates?: unknown;
        data?: { resources?: unknown; templates?: unknown };
      };
      const rows = (a: unknown, b: unknown): Array<Record<string, unknown>> =>
        (Array.isArray(a) ? a : Array.isArray(b) ? b : []) as Array<Record<string, unknown>>;
      return {
        resources: rows(cat?.resources, cat?.data?.resources),
        templates: rows(cat?.templates, cat?.data?.templates),
      };
    },
    mcpAdd: (server: string, config: unknown) =>
      getClient().mcp.add({ server, config: config as never }),
    /**
     * The authored config for one MCP server, read from the merged config
     * documents' `mcp.servers`. `mcp.list` reports runtime status only, so this
     * is the only way to prefill an editor. `mcp.add` REPLACES the named
     * server's runtime config, so editing is a re-add.
     */
    mcpServerConfig: async (server: string): Promise<Record<string, unknown> | undefined> => {
      const res = (await getClient().config.get()) as unknown as { data?: unknown };
      return mcpServerEntries(mergeConfigLayers(res))[server];
    },
    mcpRemove: (server: string) => getClient().mcp.remove({ server }),
    mcpConnect: (server: string) => getClient().mcp.connect({ server }),
    mcpDisconnect: (server: string) => getClient().mcp.disconnect({ server }),

    // -- instructions (project rules / /init) ---------------------------------
    instructionsList: async (sessionID: string): Promise<Array<Record<string, unknown>>> => {
      const res = await getClient().session.instructions.entry.list({
        sessionID,
      });
      return (
        Array.isArray(res) ? res : ((res as unknown as { data?: unknown[] }).data ?? [])
      ) as Array<Record<string, unknown>>;
    },
    instructionPut: (sessionID: string, key: string, value: unknown): Promise<void> =>
      getClient().session.instructions.entry.put({
        sessionID,
        key,
        value: value as never,
      }),
    instructionRemove: (sessionID: string, key: string): Promise<void> =>
      getClient().session.instructions.entry.remove({ sessionID, key }),

    // -- permissions: saved rules ---------------------------------------------
    savedPermissions: async (): Promise<Array<Record<string, unknown>>> => {
      const res = (await getClient().permission.saved.list()) as unknown;
      return Array.isArray(res)
        ? (res as Array<Record<string, unknown>>)
        : (((res as { data?: unknown[] }).data ?? []) as Array<Record<string, unknown>>);
    },
    savedPermissionRemove: (id: string): Promise<void> =>
      getClient().permission.saved.remove({ id }),
    /**
     * Edit a saved rule in place. 2.1.0 added the route (`PATCH
     * /api/permission/saved/{id}`, body `{action?, resource?}`), and the
     * server answers the updated row, which the drawer uses as the truth
     * instead of guessing what it stored.
     */
    savedPermissionUpdate: async (
      id: string,
      action: string,
      resource: string,
    ): Promise<Record<string, unknown>> => {
      const res = (await getClient().permission.saved.update({ id, action, resource })) as unknown;
      if (typeof res !== "object" || res === null || Array.isArray(res)) {
        throw new Error("The server did not return the updated rule.");
      }
      return res as Record<string, unknown>;
    },

    // -- session environment ---------------------------------------------------
    /** Replace the session's environment variables (server-side `env` for tools). */
    sessionEnvironment: (sessionID: string, variables: Record<string, string>): Promise<void> =>
      getClient().session.environment({ sessionID, variables }),

    // -- web search (location-scoped) ------------------------------------------
    websearchQuery: async (
      query: string,
      directory?: string,
      providerID?: string,
    ): Promise<{ providerID?: string; results: Array<Record<string, unknown>> }> => {
      const input = {
        query,
        ...(providerID ? { providerID } : {}),
        ...(directory ? { location: { directory } } : {}),
      };
      const res = (await getClient().websearch.query(input)) as unknown as {
        data?: { providerID?: string; results?: unknown[] };
        providerID?: string;
        results?: unknown[];
      };
      const data = res.data ?? res;
      return {
        providerID: typeof data?.providerID === "string" ? data.providerID : undefined,
        results: Array.isArray(data?.results)
          ? (data.results as Array<Record<string, unknown>>)
          : [],
      };
    },

    // -- shells (location-scoped command runner) -------------------------------
    /** Commands the server is running (or still tracks) for a location. */
    shellList: async (directory?: string): Promise<Array<Record<string, unknown>>> => {
      const res = (await getClient().shell.list(
        directory ? { location: { directory } } : undefined,
      )) as unknown;
      return asRows<Record<string, unknown>>(res);
    },
    /**
     * Start a command on the server. `timeout` is REQUIRED by the server even
     * though the generated input marks it optional (verified live: omitting it
     * answers 400 "Missing key at [timeout]").
     */
    shellCreate: async (
      command: string,
      opts: { cwd?: string; timeoutMs?: number; directory?: string } = {},
    ): Promise<Record<string, unknown> | undefined> => {
      const res = (await getClient().shell.create({
        command,
        timeout: opts.timeoutMs ?? 120_000,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.directory ? { location: { directory: opts.directory } } : {}),
      })) as unknown;
      const wrapped = res as { data?: Record<string, unknown> };
      return wrapped?.data ?? (res as Record<string, unknown> | undefined);
    },
    /** One shell by id. Still answers after it exits, unlike `shell.list`. */
    shellGet: async (
      id: string,
      directory?: string,
    ): Promise<Record<string, unknown> | undefined> => {
      const res = (await getClient().shell.get({
        id,
        ...(directory ? { location: { directory } } : {}),
      })) as unknown;
      const wrapped = res as { data?: Record<string, unknown> };
      return wrapped?.data ?? (res as Record<string, unknown> | undefined);
    },
    /**
     * Current output of a shell. The response carries a `cursor`/`size`/
     * `truncated` triple, but the generated client sends only `location`, so
     * this reads the whole (server-bounded) buffer instead of a slice from a
     * cursor. Re-reading a bounded string is cheaper than hand-rolling an
     * authenticated fetch outside the client.
     */
    shellOutput: async (
      id: string,
      directory?: string,
    ): Promise<{ output: string; size: number; truncated: boolean } | undefined> => {
      const res = (await getClient().shell.output({
        id,
        ...(directory ? { location: { directory } } : {}),
      })) as unknown;
      const data = (res as { data?: unknown }).data ?? res;
      if (!data || typeof data !== "object") return undefined;
      const row = data as { output?: unknown; size?: unknown; truncated?: unknown };
      return {
        output: typeof row.output === "string" ? row.output : "",
        size: typeof row.size === "number" ? row.size : 0,
        truncated: row.truncated === true,
      };
    },
    shellRemove: (id: string, directory?: string): Promise<void> =>
      getClient().shell.remove({
        id,
        ...(directory ? { location: { directory } } : {}),
      }),
    /** Run a command inside a session, so it lands in the history the agent sees. */
    sessionShell: (sessionID: string, command: string): Promise<void> =>
      getClient().session.shell({ sessionID, command }),

    // -- diagnostics -----------------------------------------------------------
    /** Locations the server currently holds in memory. */
    debugLocations: async (): Promise<Array<Record<string, unknown>>> => {
      const res = await getClient().debug.location.list();
      return asRows<Record<string, unknown>>(res);
    },
    /** Drop a loaded location so the server stops watching it. */
    debugEvictLocation: (directory: string): Promise<void> =>
      getClient().debug.location.evict({ location: { directory } }),
    /** Whether this machine still needs a V1 to V2 migration. */
    migrationStatus: () => getClient().migration.v1.status(),
    /**
     * Reload server configuration without restarting the daemon. Running
     * sessions continue with fresh services at the next step boundary, which is
     * why this is separate from `service.restart`.
     */
    locationReload: (): Promise<void> => getClient().location.reload(),

    // -- terminal (pty) --------------------------------------------------------
    ptyList: async (): Promise<Array<Record<string, unknown>>> => {
      const res = (await getClient().pty.list()) as unknown;
      return asRows<Record<string, unknown>>(res);
    },
    ptyCreate: async (opts: {
      command?: string;
      args?: string[];
      cwd?: string;
      title?: string;
    }): Promise<Record<string, unknown> | undefined> => {
      const res = (await getClient().pty.create({
        ...(opts.command ? { command: opts.command } : {}),
        ...(opts.args ? { args: opts.args } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.title ? { title: opts.title } : {}),
      })) as unknown;
      const wrapped = res as { data?: Record<string, unknown> };
      return wrapped?.data ?? (res as Record<string, unknown> | undefined);
    },
    ptyRemove: (ptyID: string): Promise<void> => getClient().pty.remove({ ptyID }),
    ptyResize: (ptyID: string, cols: number, rows: number): Promise<void> =>
      getClient()
        .pty.update({ ptyID, size: { cols, rows } })
        .then(() => undefined),

    // -- provider connect (in-app; replaces the CLI auth handoff) --------------
    integrationGet: async (integrationID: string): Promise<Record<string, unknown> | undefined> => {
      const res = await getClient().integration.get({ integrationID });
      return res.data as unknown as Record<string, unknown> | undefined;
    },
    /**
     * Stored credentials for one integration. `credential.list` (2.0.20+)
     * answers with an explicit `active` flag and the real `cred_...` ids, which
     * is authoritative; the integration's `connections` order is only the
     * fallback for an older daemon. The listing carries a `value` object that
     * can include a key, so only id/label/active are forwarded.
     */
    credentialList: async (integrationID: string): Promise<Array<CredentialRef>> => {
      try {
        const res = await getClient().credential.list();
        const rows = asRows<{
          id?: unknown;
          integrationID?: unknown;
          label?: unknown;
          active?: unknown;
        }>(res);
        const mine = rows.filter((r) => r.integrationID === integrationID);
        if (mine.length > 0) {
          return mine.flatMap((r) => {
            if (typeof r.id !== "string") return [];
            return [
              {
                id: r.id,
                label: typeof r.label === "string" ? r.label : "(unlabeled)",
                ...(r.active === true ? { active: true } : {}),
              },
            ];
          });
        }
      } catch {
        // Older daemon, or the route is not registered: fall through.
      }
      const res = await getClient().integration.get({ integrationID });
      const info = (res.data ?? {}) as { connections?: unknown };
      const connections = Array.isArray(info.connections) ? info.connections : [];
      return connections.flatMap((c) => {
        if (!c || typeof c !== "object") return [];
        const row = c as { type?: unknown; id?: unknown; label?: unknown };
        if (row.type !== "credential" || typeof row.id !== "string") return [];
        return [
          {
            id: row.id,
            label: typeof row.label === "string" ? row.label : "(unlabeled)",
          },
        ];
      });
    },

    /**
     * The signed-in OpenCode Console session's OAuth access token, when the
     * daemon has one.
     *
     * This is the ONE place a stored secret is surfaced on purpose, and it is
     * deliberately narrow: only the `opencode` integration's `oauth`
     * credential, only its `access` token, never a key credential and never
     * another integration. The Go usage route accepts that token
     * (MEASURED 2026-10-19: 200 with real windows), which is what lets a
     * signed-in user read usage with no API key at all - and what keeps an
     * expired key from hiding a live session.
     *
     * The caller (`goUsage.ts`) uses it as one Bearer header and never logs,
     * stores or renders it. `undefined` for all the ordinary cases: no daemon,
     * an older daemon without `credential.list`, not signed in, or a key
     * credential instead of a session.
     */
    consoleAccessToken: async (): Promise<string | undefined> => {
      try {
        const res = await getClient().credential.list();
        const rows = asRows<{ integrationID?: unknown; active?: unknown; value?: unknown }>(res);
        const consoleRows = rows.filter((row) => row.integrationID === GO_CONSOLE_INTEGRATION);
        const chosen = consoleRows.find((row) => row.active === true) ?? consoleRows[0];
        const value = chosen?.value as { type?: unknown; access?: unknown } | undefined;
        if (value?.type !== "oauth") return undefined;
        const access = value.access;
        return typeof access === "string" && access.trim().length > 0 ? access.trim() : undefined;
      } catch {
        // A daemon that is down, or too old to serve `credential.list`, is the
        // expected case here: the reader falls back to the stored key.
        return undefined;
      }
    },

    /**
     * The `opencode-go` API key from the daemon's credential store.
     *
     * Same deliberate narrowness as `consoleAccessToken`: only the
     * `opencode-go` integration, only a `key` credential, only its `key` value,
     * never another integration's secret. Current daemons keep credentials in
     * SQLite (`opencode.db` -> `credential`) and stopped writing `auth.json`
     * (MEASURED 2026-11-27: that file was four months stale on this machine),
     * so a machine that uses an API key without signing in had no Go
     * credential the usage reader could find at all. `undefined` is the
     * ordinary "no key stored".
     */
    goKeyFromStore: async (): Promise<string | undefined> => {
      try {
        const rows = asRows<{ integrationID?: unknown; active?: unknown; value?: unknown }>(
          await getClient().credential.list(),
        );
        const goRows = rows.filter((row) => row.integrationID === GO_AUTH_ENTRY);
        const chosen = goRows.find((row) => row.active === true) ?? goRows[0];
        const value = chosen?.value as { type?: unknown; key?: unknown } | undefined;
        if (value?.type !== "key") return undefined;
        const key = value.key;
        return typeof key === "string" && key.trim().length > 0 ? key.trim() : undefined;
      } catch {
        // A daemon that is down, or too old to serve `credential.list`, is the
        // expected case here: the reader falls back to the legacy file.
        return undefined;
      }
    },

    /**
     * Make one stored credential the active one for its integration. The
     * server reorders its `connections` list, so callers should re-read
     * `credentialList` afterwards rather than assume the new head locally.
     */
    credentialActivate: (credentialID: string): Promise<void> =>
      getClient().credential.activate({ credentialID }),

    /**
     * Rename a stored credential. Needs a real `cred_...` id, so pair it with
     * `credentialList`; an integration id here is silently ignored.
     */
    credentialUpdate: (credentialID: string, label: string): Promise<void> =>
      getClient().credential.update({ credentialID, label }),
    /**
     * Create a stored key credential for an integration (2.0.20+). This is the
     * route the label-matching workaround predates: it names the credential
     * itself, so `credentialRemoveLabeled` is only needed for an older daemon.
     */
    credentialCreate: (
      integrationID: string,
      label: string,
      key: string,
      activate: boolean,
    ): Promise<unknown> =>
      getClient().credential.create({
        integrationID,
        ...(label.trim() ? { label: label.trim() } : {}),
        value: { type: "key", key },
        activate,
      } as never),

    /**
     * Delete one stored credential by its real `cred_...` id. An integration
     * id here answers 204 and removes nothing.
     */
    credentialRemove: (credentialID: string): Promise<void> =>
      getClient().credential.remove({ credentialID }),
    pluginList: async (): Promise<Array<Record<string, unknown>>> => {
      const res = await getClient().plugin.list();
      return ((res.data ?? []) as unknown[]).map((r) => r as Record<string, unknown>);
    },
    /** Ask the server which plugins have a newer release available. */
    pluginCheck: async (directory?: string): Promise<Array<Record<string, unknown>>> => {
      const res = (await getClient().plugin.check(
        directory ? { location: { directory } } : undefined,
      )) as unknown;
      return asRows<Record<string, unknown>>(res);
    },
    /** Install the named plugin updates (ids reported by `pluginCheck`). */
    pluginUpdate: (targets: string[], directory?: string): Promise<void> =>
      getClient().plugin.update({
        ...(directory ? { location: { directory } } : {}),
        targets,
      }),
    websearchProviders: async (): Promise<Array<Record<string, unknown>>> => {
      const res = await getClient().websearch.providers();
      return ((res.data ?? []) as unknown[]).map((r) => r as Record<string, unknown>);
    },
    /**
     * Store a key for an integration. `label` is the ONLY way to attach a
     * human name: `integration.connect.key` creates the credential row itself
     * (a fresh `cred_...` per call, newest marked active) and stamps whatever
     * label we hand it. There is no separate create route, and no way to
     * rename afterwards without first knowing the generated id.
     */
    connectKey: (integrationID: string, key: string, label?: string): Promise<void> =>
      getClient().integration.connect.key({ integrationID, key, label }),

    /**
     * Drive a declarative external connection (2.0.25+): Azure CLI, an AWS
     * profile, gcloud ADC. The server ships the form, so the drawer renders
     * `method.form` and sends the collected `answer` back verbatim. There is no
     * credential row to name here: the connection method owns its own state.
     */
    connectExternal: (
      integrationID: string,
      methodID: string,
      answer: Record<string, string | number | boolean | string[]>,
      label?: string,
    ): Promise<void> =>
      getClient().integration.connect.external({
        integrationID,
        methodID,
        ...(label ? { label } : {}),
        answer,
      } as never),

    /**
     * Start a `command`-type connection (2.2.3's Claude Agent). The daemon opens
     * a short-lived attempt and answers its id; the client runs the provider's
     * login line itself and then polls. The argv is the provider's catalog
     * value, never built here.
     */
    connectCommand: async (
      integrationID: string,
      methodID: string,
      label?: string,
    ): Promise<string | undefined> => {
      const res = await getClient().integration.command.connect({
        integrationID,
        methodID,
        ...(label ? { label } : {}),
      } as never);
      const data = ((res as { data?: unknown }).data ?? (res as unknown)) as
        { attemptID?: unknown } | undefined;
      return typeof data?.attemptID === "string" ? data.attemptID : undefined;
    },
    /** One poll of a command attempt: `pending` until it settles. */
    commandConnectStatus: async (
      integrationID: string,
      attemptID: string,
    ): Promise<{ status: string; message?: string }> => {
      const res = await getClient().integration.command.status({
        integrationID,
        attemptID,
      } as never);
      const data = ((res as { data?: unknown }).data ?? (res as unknown) ?? {}) as {
        status?: unknown;
        message?: unknown;
      };
      return {
        status: typeof data.status === "string" ? data.status : "pending",
        ...(typeof data.message === "string" ? { message: data.message } : {}),
      };
    },
    cancelCommandConnect: (integrationID: string, attemptID: string): Promise<void> =>
      getClient().integration.command.cancel({ integrationID, attemptID } as never),

    /**
     * Remove the credentials matching `label` on one integration, and report
     * how many went.
     *
     * The V2 credential routes are keyed by CREDENTIAL id (`cred_...`), never
     * by integration id. Passing an integration id looks like it works: the
     * server answers 204 and only logs `credential update skipped` /
     * returns early, because its lookup by credential id finds no row. So the
     * integration's own `connections` list is what maps an integration back to
     * the rows it owns, and the label we wrote is what identifies the ones
     * THIS extension created. Anything a user added by other means is left
     * alone rather than guessed at.
     */
    credentialRemoveLabeled: async (
      integrationID: string,
      label: string,
    ): Promise<{ removed: number }> => {
      const res = await getClient().integration.get({ integrationID });
      const info = (res.data ?? {}) as { connections?: unknown };
      const connections = Array.isArray(info.connections) ? info.connections : [];
      const owned = connections.filter((c): c is { id: string } => {
        if (!c || typeof c !== "object") return false;
        const row = c as { type?: unknown; label?: unknown; id?: unknown };
        return row.type === "credential" && row.label === label && typeof row.id === "string";
      });
      for (const row of owned) await getClient().credential.remove({ credentialID: row.id });
      return { removed: owned.length };
    },
    oauthConnect: async (
      integrationID: string,
      methodID?: string,
    ): Promise<{ attemptID?: string; url?: string }> => {
      // methodID is REQUIRED by the schema. When the caller doesn't know it,
      // resolve the integration's first OAuth method instead of sending a
      // schema-invalid request.
      let mid = methodID;
      if (!mid) {
        const info = await getClient().integration.get({ integrationID });
        const scan = JSON.stringify(info ?? {});
        try {
          const methods = JSON.parse(scan) as unknown;
          const found: string[] = [];
          const walk = (v: unknown): void => {
            if (!v || typeof v !== "object") return;
            if (Array.isArray(v)) {
              v.forEach(walk);
              return;
            }
            const rec = v as Record<string, unknown>;
            if (rec.type === "oauth" && typeof rec.id === "string") found.push(rec.id);
            for (const k of Object.values(rec)) walk(k);
          };
          walk(methods);
          mid = found[0];
        } catch {
          /* fall through — server will reject with its own error */
        }
      }
      const res = await getClient().integration.oauth.connect({
        integrationID,
        ...(mid ? { methodID: mid } : {}),
      } as never);
      const d = (res.data ?? {}) as Record<string, unknown>;
      return {
        attemptID: typeof d.attemptID === "string" ? d.attemptID : undefined,
        url: typeof d.url === "string" ? d.url : undefined,
      };
    },
    oauthStatus: async (
      integrationID: string,
      attemptID: string,
    ): Promise<Record<string, unknown>> => {
      const res = await getClient().integration.oauth.status({
        integrationID,
        attemptID,
      } as never);
      return (res.data ?? {}) as unknown as Record<string, unknown>;
    },
    // -- vcs -------------------------------------------------------------------
    vcsInfo: async (directory?: string): Promise<{ branch?: string } | undefined> => {
      try {
        const loc = vcsLocation(directory);
        const res = loc
          ? await getClient().vcs.get(loc as unknown as Parameters<OpenCodeClient["vcs"]["get"]>[0])
          : await getClient().vcs.get();
        const info = res.data as unknown as
          { branch?: { name?: string; current?: string } | string } | undefined;
        if (!info?.branch) return undefined;
        if (typeof info.branch === "string") return { branch: info.branch };
        return { branch: info.branch.name ?? info.branch.current };
      } catch {
        return undefined;
      }
    },
    /**
     * Initialize a VCS repository in the location (2.0.23's `vcs.init`).
     * Declared `VcsInitNotSupportedError` when the provider cannot do it, so
     * the caller surfaces that message rather than a generic failure.
     */
    vcsInit: async (directory?: string, provider?: string): Promise<void> => {
      await getClient().vcs.init({
        ...(directory ? { location: { directory } } : {}),
        ...(provider ? { provider } : {}),
      } as never);
    },
    /**
     * Branch names for the worktree base picker (`vcs.branch.list`). The shape
     * is `{location, data}`, and `data` may be a bare array or an object with a
     * `branches` list, so both are accepted. A failure is an empty list: the
     * picker then falls back to free text rather than showing an error.
     */
    vcsBranches: async (directory?: string, search?: string): Promise<string[]> => {
      try {
        const res = await getClient().vcs.branch.list({
          ...(directory ? { location: { directory } } : {}),
          ...(search ? { search } : {}),
        } as never);
        const data = (res as { data?: unknown }).data;
        const rows: unknown[] = Array.isArray(data)
          ? data
          : Array.isArray((data as { branches?: unknown } | undefined)?.branches)
            ? (data as { branches: unknown[] }).branches
            : [];
        return rows.flatMap((r) => {
          if (typeof r === "string") return [r];
          const name = (r as { name?: unknown } | null)?.name;
          return typeof name === "string" ? [name] : [];
        });
      } catch {
        return [];
      }
    },
    /** Working-tree +/− totals for the branch-chip badge (vcs.status). */
    vcsStatus: async (directory?: string): Promise<VcsStatusSummary | undefined> => {
      const rows = await vcsStatusRows(directory);
      if (!rows) return undefined;
      const totals = workingChangeTotals(rows);
      return { files: rows.length, added: totals.added, removed: totals.removed };
    },
    /**
     * Raw per-file rows of vcs.status — the file list for the working-tree
     * changes editor. Independent of vcs.diff: the server stubs the patch for
     * very large files while these counts stay accurate.
     */
    vcsFiles: (directory?: string): Promise<VcsFileChange[]> =>
      vcsStatusRows(directory).then((r) => r ?? []),
    /**
     * Per-file rows of `vcs.diff` plus the joined patch text, in one call.
     * See `fetchVcsDiff` for why both shapes exist.
     */
    vcsDiffPayload: (
      mode: "working" | "branch" | "committed",
      directory?: string,
      base?: string,
    ): Promise<{ rows: VcsDiffRow[]; text: string }> => fetchVcsDiff(mode, directory, base),
    vcsDiff: async (
      mode: "working" | "branch" | "committed",
      directory?: string,
      base?: string,
    ): Promise<string> => (await fetchVcsDiff(mode, directory, base)).text,

    // -- worktrees --------------------------------------------------------------
    // GA 2.0: worktree.* is project-scoped again ({projectID}); resolve the
    // project from the workspace directory before every call.
    worktreeList: async (directory?: string): Promise<Array<Record<string, unknown>>> => {
      const projectID = await projectIDFor(directory);
      if (!projectID) return [];
      const res = (await getClient().worktree.list({ projectID })) as unknown;
      return Array.isArray(res)
        ? (res as Array<Record<string, unknown>>)
        : (((res as { data?: unknown[] }).data ?? []) as Array<Record<string, unknown>>);
    },
    worktreeCreate: async (
      scope: string | undefined,
      opts: { from?: string; branch?: string; directory: string; name?: string },
    ): Promise<unknown> => {
      const projectID = await projectIDFor(scope);
      if (!projectID) throw new Error("could not resolve the project for this worktree");
      return getClient().worktree.create({
        projectID,
        // `strategy` is not in the 2.0.24 generated input but the server has
        // accepted it since the beta; keep sending it so the change is additive.
        strategy: opts.from ? "from" : "directory",
        directory: opts.directory,
        ...(opts.from ? { from: opts.from } : {}),
        ...(opts.branch ? { branch: opts.branch } : {}),
        ...(opts.name ? { name: opts.name } : {}),
      } as never);
    },
    worktreeRemove: async (
      scope: string | undefined,
      directory: string,
      force: boolean,
    ): Promise<void> => {
      const projectID = await projectIDFor(scope);
      if (!projectID) throw new Error("could not resolve the project for this worktree");
      await getClient().worktree.remove({ projectID, directory, force } as never);
    },
    worktreeRefresh: async (directory?: string): Promise<void> => {
      const projectID = await projectIDFor(directory);
      if (!projectID) return;
      await getClient().worktree.refresh({ projectID });
    },
    providers: async () => {
      const [integrations, providers, models] = await Promise.all([
        getClient()
          .integration.list()
          .catch(() => undefined),
        getClient()
          .provider.list()
          .catch(() => undefined),
        getClient()
          .model.list()
          .catch(() => undefined),
      ]);
      // Count enabled models per provider and capture the base URL from the
      // model rows. `provider.list()` omits `settings` entirely (verified live
      // on 2.0.19/2.0.21: groq comes back with only id/integrationID/name/
      // activation/package), so the model rows are the only list-level source
      // of a provider's base URL.
      const counts = new Map<string, number>();
      const bases = new Map<string, string>();
      for (const m of asRows<{
        providerID?: unknown;
        enabled?: unknown;
        settings?: { baseURL?: unknown };
      }>(models)) {
        if (typeof m.providerID !== "string") continue;
        if (m.enabled !== false) counts.set(m.providerID, (counts.get(m.providerID) ?? 0) + 1);
        const base = m.settings?.baseURL;
        if (typeof base === "string" && !bases.has(m.providerID)) bases.set(m.providerID, base);
      }
      return {
        integrations: integrations?.data ?? [],
        providers: (providers?.data ?? []).map((p) => {
          const listSettings = (p.settings ?? {}) as { baseURL?: unknown };
          const baseURL =
            typeof listSettings.baseURL === "string" ? listSettings.baseURL : bases.get(p.id);
          return {
            id: p.id,
            name: p.name,
            activation: p.activation,
            ...(p.integrationID ? { integrationID: p.integrationID } : {}),
            ...(typeof p.package === "string" ? { package: p.package } : {}),
            // baseURL is safe; the apiKey that shares this settings object is not.
            ...(baseURL ? { baseURL } : {}),
            modelCount: counts.get(p.id) ?? 0,
          };
        }),
      };
    },
    /**
     * One provider's runtime settings (`provider.get`), reduced to the typed
     * OpenCode controls the settings editor owns: the three timeouts,
     * `compaction`, `transport` and `encoding`. Everything else is dropped on
     * purpose: the same object carries package options and can carry an
     * `apiKey`, and the webview is not allowed to see a credential.
     */
    providerSettings: async (providerID: string): Promise<Record<string, unknown>> => {
      const res = await getClient().provider.get({ providerID });
      const info = (res.data ?? {}) as { settings?: unknown };
      const settings = info.settings;
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return {};
      const raw = settings as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of [
        "timeout",
        "headerTimeout",
        "chunkTimeout",
        "compaction",
        "transport",
        "encoding",
      ]) {
        if (raw[key] !== undefined) out[key] = raw[key];
      }
      return out;
    },
    /**
     * One provider's models with their runtime settings, for the per-model
     * part of the settings editor. `model.list` is the only route that reports
     * `settings` per model; only `compaction` and `encoding` are forwarded,
     * for the same reason as `providerSettings`.
     */
    providerModels: async (
      providerID: string,
    ): Promise<
      Array<{ id: string; name: string; settings: Record<string, unknown>; enabled: boolean }>
    > => {
      const rows = asRows<{
        id?: unknown;
        modelID?: unknown;
        providerID?: unknown;
        name?: unknown;
        settings?: unknown;
        enabled?: unknown;
      }>(await getClient().model.list());
      return rows
        .filter((r) => r.providerID === providerID)
        .flatMap((r) => {
          const id =
            typeof r.id === "string" ? r.id : typeof r.modelID === "string" ? r.modelID : undefined;
          if (!id) return [];
          const raw =
            r.settings && typeof r.settings === "object" && !Array.isArray(r.settings)
              ? (r.settings as Record<string, unknown>)
              : {};
          const settings: Record<string, unknown> = {};
          for (const key of ["compaction", "encoding"]) {
            if (raw[key] !== undefined) settings[key] = raw[key];
          }
          return [
            {
              id,
              name: typeof r.name === "string" ? r.name : id,
              settings,
              enabled: r.enabled !== false,
            },
          ];
        });
    },
    // GA 2.0 removed `project.current`; `/api/location` reports the project for
    // the resolved (or given) directory, which is what the usage drawer needs.
    projectCurrent: async (directory?: string): Promise<Record<string, unknown> | undefined> => {
      try {
        const res = await getClient().location.get(
          directory ? { location: { directory } } : undefined,
        );
        const project = (res as { project?: Record<string, unknown> }).project;
        return project && typeof project === "object" ? project : undefined;
      } catch {
        return undefined;
      }
    },
    /**
     * Update the project's own identity: display name, icon, and the command
     * the app uses to start it (`project.update`). Only the fields present in
     * `patch` are sent, so an edit never blanks the others.
     */
    projectUpdate: async (
      scope: string | undefined,
      patch: { name?: string; iconUrl?: string; iconColor?: string; startCommand?: string },
    ): Promise<void> => {
      const projectID = await projectIDFor(scope);
      if (!projectID) throw new Error("could not resolve the project");
      const icon =
        patch.iconUrl !== undefined || patch.iconColor !== undefined
          ? {
              ...(patch.iconUrl ? { url: patch.iconUrl } : {}),
              ...(patch.iconColor ? { color: patch.iconColor } : {}),
            }
          : undefined;
      await getClient().project.update({
        projectID,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(icon ? { icon } : {}),
        ...(patch.startCommand !== undefined ? { commands: { start: patch.startCommand } } : {}),
      } as never);
    },
  };
}
