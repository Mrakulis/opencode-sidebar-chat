/**
 * OpenCode Go subscription usage: the rolling / weekly / monthly bars.
 *
 * **Two sources, daemon first.** From 2.2.0 the daemon answers
 * `GET /api/experimental/usage/limits` with the Console workspace plus the Go
 * `rolling` / `weekly` / `monthly` meters (`percent`, `limited`, `resetsAt` in
 * epoch ms). When that route is present this module uses it and makes no
 * outbound call, so the credential never has to leave the daemon. A daemon older
 * than 2.2.0 answers 404, which is the ordinary fallback case below.
 *
 * The fallback is OpenCode's own account endpoint, because nothing else reports
 * these figures on an older daemon. `provider.get("opencode-go")` answers with
 * `settings.baseURL` only and no key, so the numbers come from:
 *
 *   GET https://opencode.ai/zen/go/v1/usage
 *   Authorization: Bearer <credential>
 *   -> { usage: { rolling, weekly, monthly: { status, percent, resetsAt } } }
 *
 * MEASURED 2026-10-11 on this machine: 200 in ~1.5s, `percent` is percent USED
 * (same meaning as the OpenCode dashboard), and upstream floors it to a whole
 * number, so the bars can read one point below the web dashboard. That is a
 * server-side rounding difference, not something a client can recover.
 *
 * TWO CREDENTIALS WORK, and a machine may have either:
 *
 *   1. **The signed-in OpenCode Console session.** Signing in runs an OAuth
 *      device flow; the daemon stores the result as the `opencode`
 *      integration's credential and refreshes it. Its access token
 *      authenticates this route too (MEASURED 2026-10-19: 200 with real
 *      windows), so a signed-in user never needs an API key. This is the case
 *      that used to be invisible: no key is not the same as no Go plan.
 *   2. **An `opencode-go` API key**, from the daemon's credential store (the
 *      current source of truth: `credential.list`, integration `opencode-go`,
 *      `value.type: "key"`), from a legacy `auth.json`, or from
 *      `OPENCODE_GO_API_KEY`. Keys EXPIRE - the live endpoint answers
 *      `401 api_key_expired` with "Signing in again will not renew it"
 *      (MEASURED 2026-10-19, on a key that worked on 2026-10-11). So an
 *      expired key must never mask a live session, which is why candidates are
 *      tried in turn and a 401 falls through.
 *
 * MEASURED 2026-11-27: `auth.json` is LEGACY. The daemon migrated credentials to
 * SQLite (`~/.local/share/opencode/opencode.db`, table `credential`); on this
 * machine the file had not been written since 2026-07-30 while the table was
 * current, and a key added today exists only there. Reading only the file is why
 * a machine that uses an API key and never signs in showed no Go section at all
 * (`kind: "none"`, no outbound call): the key sat in a store nothing asked.
 * `storedKey` reads that store and is tried before the legacy file.
 *
 * Order: the env override (an explicit, deliberate override: nothing else is
 * consulted), then the console session, then the stored key, then the legacy
 * `auth.json` key. No credential at all means *no Go account*: the state is
 * `kind: "none"` and the drawer renders nothing, which is right for someone
 * who never signed in and has no key.
 *
 * A credential (key or session token) never leaves this module except as that
 * one Bearer header: it is not logged, not returned to the webview, and never
 * placed in error text.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GoUsageState, GoUsageWindow, GoUsageWindowID, GoUsageWindows } from "./protocol";
import type { Log } from "./log";

export const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
/** Environment override, for machines that keep the key outside auth.json. */
export const GO_KEY_ENV = "OPENCODE_GO_API_KEY";
/** The auth.json entry the CLI writes for the Go plan. */
export const GO_AUTH_ENTRY = "opencode-go";
/**
 * The integration the signed-in console session lives under. MEASURED on
 * 2.0.32: `credential.list` reports it as `integrationID: "opencode"`, and that
 * integration's `oauth` credential is the console session. The Go *provider* is
 * `opencode-go`, a different id - do not confuse the two.
 */
export const GO_CONSOLE_INTEGRATION = "opencode";
/** How long a read (including "no credential") is reused before asking again. */
export const GO_USAGE_CACHE_MS = 60_000;
/** The endpoint answers in ~1.5s; a slow network gets this long and no more. */
export const GO_USAGE_TIMEOUT_MS = 10_000;
/**
 * Transport attempts per credential. MEASURED 2026-10-19: the FIRST outbound
 * connection to opencode.ai from a fresh process is reset (`ECONNRESET`) and the
 * next one answers 200 from the same process, seconds later. Reporting that as
 * "unreachable" kept the bars blank until the next 60s poll, so one reset is
 * retried rather than surfaced.
 */
export const GO_USAGE_ATTEMPTS = 3;
/** Gap before a retry; a reset connection comes back in well under a second. */
export const GO_USAGE_RETRY_MS = 500;
/**
 * Shared deadline for all attempts of one credential: the webview RPC times
 * out at 30s, so three 10s attempts plus backoff (31.5s) would surface as a
 * generic RPC timeout instead of "unreachable".
 */
export const GO_USAGE_BUDGET_MS = 25_000;

const WINDOW_IDS: readonly GoUsageWindowID[] = ["rolling", "weekly", "monthly"];

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

type FetchLike = (
  url: string,
  init: {
    headers: Record<string, string>;
    redirect: "error";
    signal?: AbortSignal;
  },
) => Promise<FetchLikeResponse>;

/** One credential to try, and where it came from. The source never leaves logs. */
export interface GoCredential {
  token: string;
  source: "env" | "session" | "key";
}

export interface GoUsageDeps {
  /** Bypass the cache (the refresh chip). */
  force?: boolean;
  log?: Pick<Log, "info" | "warn">;
  /** Injectable transport; tests never touch the network. */
  fetchImpl?: FetchLike;
  now?: () => number;
  env?: Record<string, string | undefined>;
  authPath?: string;
  /** Injectable reader so tests never touch a real credentials file. */
  readCredentialsFile?: (authPath: string) => Promise<string>;
  /** Gap between transport retries; injectable so tests do not actually wait. */
  retryMs?: number;
  /**
   * The signed-in OpenCode Console session's access token, when the machine has
   * one. Injected because this module is vscode-free and has no daemon client:
   * the extension host wires the adapter, the detached companion host wires its
   * own daemon read. Resolves `undefined` for "not signed in", an old daemon, or
   * a daemon that is down - all ordinary, all reasons to use the stored key.
   */
  session?: () => Promise<string | undefined>;
  /**
   * The `opencode-go` API key from the daemon's credential store, when the
   * machine has one. Injected for the same reason `session` is: the store is
   * reached through the daemon client (extension host) or a raw
   * `GET /api/credential` (detached companion host), and this module owns no
   * transport. Resolves `undefined` for "no key stored", an old daemon without
   * `credential.list`, or a daemon that is down - all ordinary, and the legacy
   * `auth.json` file is then the last resort.
   */
  storedKey?: () => Promise<string | undefined>;
  /**
   * The daemon's own `GET /api/experimental/usage/limits` body (2.2.0+), when
   * the caller can reach it. Injected for the same reason `session` is: this
   * module owns no transport and no endpoint. Resolves `undefined` for an older
   * daemon (which answers 404) or an unreachable one, and the account endpoint
   * below is then the only source.
   */
  limits?: () => Promise<unknown>;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** One window: `percent` is required, `status` and `resetsAt` are best effort. */
export function parseGoUsageWindow(raw: unknown): GoUsageWindow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  const percent = finiteNumber(row.percent);
  if (percent === undefined) return undefined;
  const window: GoUsageWindow = { percent: clampPercent(percent) };
  if (typeof row.status === "string" && row.status.length > 0) window.status = row.status;
  if (typeof row.resetsAt === "string") {
    const at = Date.parse(row.resetsAt);
    if (Number.isFinite(at)) window.resetsAt = at;
  }
  return window;
}

/**
 * Normalize the payload. Only the windows the server actually sent are kept; a
 * missing or malformed window renders as unavailable rather than as 0% used.
 * `undefined` means the payload was not a usage answer at all.
 */
export function parseGoUsage(raw: unknown): GoUsageWindows | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = (raw as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const source = usage as Record<string, unknown>;
  const windows: Partial<Record<GoUsageWindowID, GoUsageWindow>> = {};
  let found = false;
  for (const id of WINDOW_IDS) {
    const window = parseGoUsageWindow(source[id]);
    if (window) {
      windows[id] = window;
      found = true;
    }
  }
  return found ? windows : undefined;
}

/**
 * Normalize `GET /api/experimental/usage/limits` (2.2.0+).
 *
 * The daemon reports the same three Go windows with a different vocabulary:
 * `percent` (0-100, used), `limited` (boolean) and `resetsAt` (epoch ms). A
 * payload with no `go` block is not a Go account or not this route's answer, and
 * `undefined` says so rather than rendering three empty bars.
 */
export function parseGoUsageLimits(raw: unknown): GoUsageWindows | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  // MEASURED 2026-11-27 on 2.4.2: the route answers `{ location, data }`, and
  // the `go` block lives inside `data`. `daemonCall` and `daemonUsageLimits`
  // both hand over that whole body, so reading only the top level threw the
  // daemon's answer away on every machine and forced the credential fallback.
  // The bare `{ go }` shape stays accepted (an unwrapped caller, and fixtures).
  const top = raw as Record<string, unknown>;
  const body =
    top.go === undefined && top.data !== null && typeof top.data === "object"
      ? (top.data as Record<string, unknown>)
      : top;
  const go = body.go;
  if (!go || typeof go !== "object") return undefined;
  const source = go as Record<string, unknown>;
  const windows: Partial<Record<GoUsageWindowID, GoUsageWindow>> = {};
  let found = false;
  for (const id of WINDOW_IDS) {
    const row = source[id];
    if (!row || typeof row !== "object") continue;
    const fields = row as Record<string, unknown>;
    const percent = finiteNumber(fields.percent);
    if (percent === undefined) continue;
    const window: GoUsageWindow = { percent: clampPercent(percent) };
    if (fields.limited === true) window.status = "limited";
    const resetsAt = finiteNumber(fields.resetsAt);
    if (resetsAt !== undefined) window.resetsAt = resetsAt;
    windows[id] = window;
    found = true;
  }
  return found ? windows : undefined;
}

/** The `opencode-go` key out of a parsed auth.json, when there is one. */
export function goKeyFromAuth(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const entry = (raw as Record<string, unknown>)[GO_AUTH_ENTRY];
  if (!entry || typeof entry !== "object") return undefined;
  const key = (entry as Record<string, unknown>).key;
  if (typeof key !== "string") return undefined;
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Where the CLI stores credentials on this platform (`XDG_DATA_HOME` aware). */
export function defaultAuthPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
  return path.join(base, "opencode", "auth.json");
}

function defaultFetch(url: string, init: Parameters<FetchLike>[1]): Promise<FetchLikeResponse> {
  return fetch(url, init);
}

function errorDetail(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.length > 0 ? ` (${detail})` : "";
}

/**
 * The upstream error code out of a rejected answer (`api_key_expired`, ...), so
 * the advice matches what actually happened. Best effort: a body that is not
 * JSON simply has no code.
 */
async function upstreamErrorCode(res: FetchLikeResponse): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } } | undefined;
    const code = body?.error?.code;
    return typeof code === "string" && code.length > 0 ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Why one candidate was rejected, in words that help. Never includes the secret. */
function rejectedMessage(credential: GoCredential, code: string | undefined): string {
  if (code === "api_key_expired") {
    return "This OpenCode Go key has expired. Create a new API key in OpenCode Console.";
  }
  if (credential.source === "session") {
    return "Your OpenCode console sign-in has expired. Sign in again with the CLI, or create an API key.";
  }
  return "OpenCode rejected the stored Go key. Create a new one in OpenCode Console.";
}

/** One credential file, parsed; `undefined` when there is no such file or it is unreadable. */
async function readCredentialsJson(deps: GoUsageDeps, file: string): Promise<unknown | undefined> {
  const read =
    deps.readCredentialsFile ??
    ((target: string): Promise<string> => fs.promises.readFile(target, "utf8"));
  let text: string;
  try {
    text = await read(file);
  } catch (error) {
    // No auth.json is the normal case for someone without the CLI's credentials
    // stored; anything else is worth a line, but neither is an error surface.
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOENT") {
      deps.log?.warn(`OpenCode Go usage: could not read ${file}${errorDetail(error)}`);
    }
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    deps.log?.warn(`OpenCode Go usage: ${file} is not valid JSON`);
    return undefined;
  }
}

/**
 * Every credential worth trying, best first. The env override short-circuits:
 * it is an explicit instruction, so it is used and nothing else is consulted.
 */
async function resolveGoCredentials(deps: GoUsageDeps): Promise<GoCredential[]> {
  const env = deps.env ?? process.env;
  const fromEnv = env[GO_KEY_ENV]?.trim();
  if (fromEnv) return [{ token: fromEnv, source: "env" }];

  const candidates: GoCredential[] = [];

  if (deps.session) {
    // A daemon that is down, too old, or signed out resolves undefined; that is
    // the ordinary "no console session" case, not a failure to log.
    const session = await deps.session().catch(() => undefined);
    const token = typeof session === "string" ? session.trim() : "";
    if (token) candidates.push({ token, source: "session" });
  }

  if (deps.storedKey) {
    // The current store, and the only one a key-only machine has: auth.json
    // stopped being written when the daemon moved credentials into SQLite. A
    // failure here is ordinary (no daemon, old daemon, no key), never fatal.
    const stored = await deps.storedKey().catch(() => undefined);
    const token = typeof stored === "string" ? stored.trim() : "";
    if (token) candidates.push({ token, source: "key" });
  }

  const authPath = deps.authPath ?? defaultAuthPath(env);
  const auth = await readCredentialsJson(deps, authPath);
  const key = auth === undefined ? undefined : goKeyFromAuth(auth);
  if (key) candidates.push({ token: key, source: "key" });

  // The same key can be reachable twice (env is excluded above); send it once.
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.token)) return false;
    seen.add(candidate.token);
    return true;
  });
}

/** One attempt with one credential. */
async function fetchGoUsage(credential: GoCredential, deps: GoUsageDeps): Promise<GoUsageState> {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetchImpl ?? defaultFetch;
  let res: FetchLikeResponse | undefined;
  let transportError: unknown;
  const deadline = now() + GO_USAGE_BUDGET_MS;
  for (let attempt = 1; attempt <= GO_USAGE_ATTEMPTS; attempt += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      res = await doFetch(GO_USAGE_URL, {
        headers: { authorization: `Bearer ${credential.token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(GO_USAGE_TIMEOUT_MS, remaining)),
      });
      break;
    } catch (error) {
      // A reset connection is the measured first-request behaviour; a real
      // outage costs the extra attempts, which is cheaper than a blank drawer.
      transportError = error;
      if (attempt < GO_USAGE_ATTEMPTS) {
        const retryAt = now() + (deps.retryMs ?? GO_USAGE_RETRY_MS) * attempt;
        if (retryAt >= deadline) break;
        await new Promise((resolve) =>
          setTimeout(resolve, (deps.retryMs ?? GO_USAGE_RETRY_MS) * attempt),
        );
      }
    }
  }
  if (!res) {
    return {
      kind: "error",
      errorKind: "unreachable",
      error: `OpenCode usage is unreachable${errorDetail(transportError)}`,
    };
  }
  if (res.status === 401) {
    return {
      kind: "error",
      errorKind: "unauthorized",
      error: rejectedMessage(credential, await upstreamErrorCode(res)),
    };
  }
  if (res.status === 403) {
    return {
      kind: "error",
      errorKind: "forbidden",
      error: "This OpenCode account is not entitled to a Go plan.",
    };
  }
  if (!res.ok) {
    return {
      kind: "error",
      errorKind: "unreachable",
      error: `OpenCode usage answered ${res.status}.`,
    };
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    return {
      kind: "error",
      errorKind: "malformed",
      error: "OpenCode usage returned a body this extension could not read.",
    };
  }
  const windows = parseGoUsage(raw);
  if (!windows) {
    return {
      kind: "error",
      errorKind: "malformed",
      error: "OpenCode usage returned a payload this extension does not understand.",
    };
  }
  return { kind: "ok", windows, checkedAt: now() };
}

/**
 * Try every credential in order. A rejected one (401) falls through to the next,
 * because that is exactly the expired-key-with-a-live-session case; any other
 * answer ends the attempt, since another credential would not change it.
 */
async function attemptGoUsage(deps: GoUsageDeps): Promise<GoUsageState> {
  // Daemon first (2.2.0+): same three meters, no outbound call, and the
  // credential never leaves the daemon. A daemon without the route answers 404,
  // which the injected reader turns into `undefined`, so an older install falls
  // straight through to the account endpoint below.
  if (deps.limits) {
    const raw = await deps.limits().catch(() => undefined);
    const windows = parseGoUsageLimits(raw);
    if (windows) return { kind: "ok", windows, checkedAt: (deps.now ?? Date.now)() };
  }
  const credentials = await resolveGoCredentials(deps);
  if (credentials.length === 0) return { kind: "none" };
  let last: GoUsageState | undefined;
  const rejected: GoCredential[] = [];
  for (const credential of credentials) {
    const state = await fetchGoUsage(credential, deps);
    if (state.kind === "ok") return state;
    last = state;
    if (state.errorKind !== "unauthorized") return state;
    rejected.push(credential);
  }
  if (rejected.length > 1) {
    return {
      kind: "error",
      errorKind: "unauthorized",
      error:
        "OpenCode rejected every stored Go credential (console sign-in and API key). " +
        "Create a new API key in OpenCode Console, or sign in again with the CLI.",
    };
  }
  return last ?? { kind: "none" };
}

/** The last read, so reopening the drawer is instant and polling stays cheap. */
let cached: { at: number; state: GoUsageState } | undefined;
/** Last logged failure, so a broken credential does not write a line every 60s. */
let lastLoggedError: string | undefined;

/** Drop the memo (tests, and anything that changes the credential on disk). */
export function resetGoUsageCache(): void {
  cached = undefined;
  lastLoggedError = undefined;
}

async function resolveGoUsage(deps: GoUsageDeps): Promise<GoUsageState> {
  const read = await attemptGoUsage(deps);
  if (read.kind === "error") {
    const previous = cached?.state;
    // Keep the last good numbers, clearly marked, instead of blanking the bars
    // on one flaky request.
    const kept = previous && previous.kind === "ok" ? previous : undefined;
    if (kept?.windows) {
      return {
        ...read,
        windows: kept.windows,
        checkedAt: kept.checkedAt,
        stale: true,
      };
    }
  }
  return read;
}

/**
 * The usage drawer's data source. Returns `kind: "none"` without any network
 * call when this machine has no Go credential at all - no key and no console
 * sign-in means no Go account, which is the reason the section is invisible for
 * anyone not on a Go plan.
 */
export async function readGoUsage(deps: GoUsageDeps = {}): Promise<GoUsageState> {
  const now = deps.now ?? Date.now;
  const at = now();
  if (!deps.force && cached && at - cached.at < GO_USAGE_CACHE_MS) return cached.state;
  const state = await resolveGoUsage(deps);
  cached = { at, state };
  if (state.kind === "error") {
    if (lastLoggedError !== state.error) {
      lastLoggedError = state.error;
      deps.log?.warn(`OpenCode Go usage: ${state.error ?? "read failed"}`);
    }
  } else {
    lastLoggedError = undefined;
  }
  return state;
}
