/**
 * Security helpers for the companion HTTP server, kept vscode-free so plain
 * node tests can load them (same pattern as `listenConfig.ts`).
 */

/** After this many failed Basic-auth attempts per source IP, block it for a window. */
export const AUTH_MAX_FAILURES = 10;
/** Failures older than this are forgotten; the window starts at the first failure. */
export const AUTH_FAILURE_WINDOW_MS = 15 * 60_000;
/** How long a source IP stays blocked once it hits the failure limit. */
export const AUTH_BLOCK_MS = 15 * 60_000;
/** Cap on tracked source keys so a flood of addresses cannot grow the map forever. */
export const AUTH_MAX_TRACKED_KEYS = 1_000;

export interface AuthThrottleOptions {
  maxFailures?: number;
  windowMs?: number;
  blockMs?: number;
  maxKeys?: number;
}

interface Attempt {
  failures: number;
  firstFailAt: number;
  blockedUntil: number;
}

/**
 * In-memory per-source authentication failure limiter.
 *
 * The companion is served by exactly one process (in-process or the detached
 * host that holds the port), so an in-memory map is the complete shared state
 * for the gate. `retryAfterMs` is checked before the password comparison; a
 * blocked source gets 429 without another guess being evaluated.
 */
export class AuthThrottle {
  private readonly entries = new Map<string, Attempt>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly blockMs: number;
  private readonly maxKeys: number;

  constructor(options: AuthThrottleOptions = {}) {
    this.maxFailures = options.maxFailures ?? AUTH_MAX_FAILURES;
    this.windowMs = options.windowMs ?? AUTH_FAILURE_WINDOW_MS;
    this.blockMs = options.blockMs ?? AUTH_BLOCK_MS;
    this.maxKeys = options.maxKeys ?? AUTH_MAX_TRACKED_KEYS;
  }

  /** Milliseconds until `key` may try again; 0 when it is not blocked. */
  retryAfterMs(key: string, now: number): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    if (entry.blockedUntil > now) return entry.blockedUntil - now;
    if (entry.blockedUntil > 0 || now - entry.firstFailAt > this.windowMs) {
      this.entries.delete(key);
    }
    return 0;
  }

  /**
   * Record one failed attempt. Returns the block duration in ms once the limit
   * is reached, otherwise 0.
   */
  fail(key: string, now: number): number {
    let entry = this.entries.get(key);
    if (
      !entry ||
      (entry.blockedUntil > 0 && entry.blockedUntil <= now) ||
      now - entry.firstFailAt > this.windowMs
    ) {
      entry = { failures: 0, firstFailAt: now, blockedUntil: 0 };
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    entry.failures += 1;
    if (entry.failures >= this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
    }
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry.blockedUntil > now ? entry.blockedUntil - now : 0;
  }

  /** Clear a source's failures after a successful authentication. */
  succeed(key: string): void {
    this.entries.delete(key);
  }

  reset(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface CorsPolicy {
  allowed: boolean;
  /** Exact origin to reflect when credentialed CORS applies. */
  reflectOrigin?: string;
  /** True when the response uses `Access-Control-Allow-Origin: *` without credentials. */
  wildcard: boolean;
  credentials: boolean;
}

/**
 * Decide whether an `Origin` may pass the companion's Origin/CORS gate.
 *
 * Rules:
 * - An explicitly listed exact origin is reflected with credentials.
 * - A `"*"` entry never reflects the caller's Origin and never enables
 *   credentials. It answers with literal `*` only while a password protects the
 *   API; without a password the wildcard is ignored (and the Origin gate still
 *   rejects it), because any readable cross-origin response would otherwise be
 *   a full API takeover from a visited web page.
 * - Any other Origin is refused.
 */
export function corsDecision(
  cors: readonly string[] | undefined,
  origin: string | undefined,
  hasPassword: boolean,
): CorsPolicy {
  if (!origin) return { allowed: false, wildcard: false, credentials: false };
  const list = cors ?? [];
  if (list.includes(origin)) {
    return { allowed: true, reflectOrigin: origin, wildcard: false, credentials: true };
  }
  if (list.includes("*") && hasPassword) {
    return { allowed: true, wildcard: true, credentials: false };
  }
  return { allowed: false, wildcard: false, credentials: false };
}

export type CorsValidation = { ok: true; values: string[] } | { ok: false; error: string };

/**
 * Validate CORS entries as exact `scheme://host[:port]` origins. Wildcards are
 * refused: a literal `*` cannot be combined safely with this API's credentialed
 * requests. Entries are normalized (trailing slash dropped, deduplicated).
 */
export function validateCorsEntries(entries: readonly string[]): CorsValidation {
  const values: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "*") {
      return {
        ok: false,
        error: "CORS wildcard '*' is not allowed; list exact origins (scheme://host[:port]).",
      };
    }
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      return {
        ok: false,
        error: `CORS origin '${raw}' is not a valid URL (use scheme://host[:port])`,
      };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, error: `CORS origin '${raw}' must use http or https` };
    }
    const isOrigin = url.origin === entry || url.origin === entry.replace(/\/+$/, "");
    if (!isOrigin || url.username || url.password || url.search || url.hash) {
      return {
        ok: false,
        error: `CORS origin '${raw}' must be an exact origin (scheme://host[:port]) without a path`,
      };
    }
    if (!values.includes(url.origin)) values.push(url.origin);
  }
  return { ok: true, values };
}

/** Minimum length the companion UI recommends for a remote-access password. */
export const MIN_COMPANION_PASSWORD_LENGTH = 12;

/** True for a non-empty password that is shorter than the recommended minimum. */
export function isWeakCompanionPassword(password: string): boolean {
  return password.length > 0 && password.length < MIN_COMPANION_PASSWORD_LENGTH;
}
