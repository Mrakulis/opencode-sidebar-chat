/**
 * Talking to a registered OpenCode service the client refuses to discover.
 *
 * `Service.discover()` only accepts a registration whose statically-known route
 * answers, because that is the route its generated client is built against. That
 * route has moved more than once: a pre-GA daemon answers `/api/health`, the
 * 2.0.0 through 2.0.5 line answers `/api/status`, and 2.0.6 renamed it to
 * `/api/info`. The library reports any other route as `compatible: false` and
 * drops the registration, so a daemon that works is refused whenever it is older
 * OR newer than the client package. Left alone, the extension would refuse it:
 * a live 2.0.1 server answers every route we use except `/api/status` and
 * `/api/form`, and a live 2.0.6 server every route except `/api/status`.
 *
 * This module reads the registration the CLI itself wrote and probes those routes
 * newest first, so the host can adopt such a service. The version gate is the
 * point: request shapes changed between the beta line and 2.0, so a prerelease
 * daemon must NOT be adopted here (the caller then spawns its own).
 *
 * vscode-free so it stays unit-testable in plain node.
 */
import { compareVersions } from "./cliUpdate";

/** The subset of the CLI's `service.json` this module needs. */
export interface Registration {
  url?: string;
  password?: string;
  version?: string;
  pid?: number;
}

/** Oldest released server this module is willing to adopt. */
export const MIN_COMPAT_VERSION = "2.0.0";

/** Parse a registration file body; undefined when it is missing or unusable. */
export function parseRegistration(text: string | undefined): Registration | undefined {
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined; // half-written file (the CLI rewrites it on start)
  }
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  const url = typeof row.url === "string" ? row.url : undefined;
  if (!url) return undefined;
  return {
    url,
    password: typeof row.password === "string" ? row.password : undefined,
    version: typeof row.version === "string" ? row.version : undefined,
    pid: typeof row.pid === "number" ? row.pid : undefined,
  };
}

/** Basic-auth headers a registration implies (`opencode:<password>`). */
export function registrationHeaders(reg: Registration): Record<string, string> | undefined {
  if (!reg.password) return undefined;
  return {
    authorization: "Basic " + Buffer.from(`opencode:${reg.password}`).toString("base64"),
  };
}

export interface ServiceHealth {
  version?: string;
  pid?: number;
  /** The route that answered, so callers can log which generation they adopted. */
  route?: string;
}

export interface ServiceProbe {
  (url: string, headers?: Record<string, string>): Promise<ServiceHealth | undefined>;
}

/** The pre-GA route, kept only as a fallback for daemons older than 2.0. */
const HEALTH_ROUTE = "/api/health";

/** Routes a released daemon has answered, newest first. */
export const SERVICE_ROUTES = ["/api/info", "/api/status", HEALTH_ROUTE] as const;

/**
 * Join an `/api/...` path onto a service URL **keeping any path prefix**.
 *
 * `new URL("/api/info", "https://host/opencode/")` resolves to
 * `https://host/api/info` and silently discards `/opencode/`, because the
 * leading slash is absolute. That is the same trap the generated client used
 * to fall into before 2.0.15, where it now strips the leading slash and
 * normalizes the base's trailing slash instead. Two hand-rolled joins remain
 * outside the client (this probe, and the PTY socket URL) and must apply the
 * same rule or a reverse-proxied daemon looks dead to the extension.
 */
export function prefixedApiUrl(baseUrl: string, apiPath: string): URL {
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return new URL(apiPath.replace(/^\/+/, ""), base);
}

/**
 * A route-tolerant identity probe. Tries {@link SERVICE_ROUTES} in order and
 * returns the first usable answer, so the host can adopt a daemon from any
 * released generation (`/api/info` on 2.0.6+, `/api/status` on 2.0.0-2.0.5,
 * `/api/health` on the pre-GA betas). The whole chain shares one timeout
 * budget: three silent routes must not take three times the caller's allowance,
 * which matters for the 5s watchdog probe.
 */
export function httpServiceProbe(fetchImpl: typeof fetch, timeoutMs = 4000): ServiceProbe {
  return async (url, headers) => {
    const deadline = Date.now() + timeoutMs;
    for (const route of SERVICE_ROUTES) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      const answer = await probeRoute(fetchImpl, route, url, headers, remaining);
      if (answer) return { ...answer, route };
    }
    return undefined;
  };
}

/** One route, one bounded fetch; undefined when it does not answer usably. */
async function probeRoute(
  fetchImpl: typeof fetch,
  route: string,
  url: string,
  headers: Record<string, string> | undefined,
  timeoutMs: number,
): Promise<{ version?: string; pid?: number } | undefined> {
  try {
    const res = await fetchImpl(prefixedApiUrl(url, route), {
      headers: { accept: "application/json", ...(headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      healthy?: unknown;
      version?: unknown;
      pid?: unknown;
    };
    const version = typeof body?.version === "string" ? body.version : undefined;
    const pid = typeof body?.pid === "number" ? body.pid : undefined;
    if (route === HEALTH_ROUTE) {
      // `/api/health` has no pid guarantee; its gate mirrors what the companion
      // and the phone app accept (`healthy === true` or a version string).
      if (body?.healthy !== true && version === undefined) return undefined;
      return { version, pid };
    }
    // `/api/info` and `/api/status` both answer a ServerInfo, so an answer
    // without both a version and a pid is somebody else's 200.
    if (version === undefined || pid === undefined) return undefined;
    return { version, pid };
  } catch {
    return undefined; // not listening, not ours, or too slow
  }
}

export interface CompatService {
  url: string;
  headers?: Record<string, string>;
  version: string;
  /** Password from the registration, so callers can rebuild auth headers. */
  password?: string;
  /** The route that answered the probe, for logs. */
  route?: string;
}

/**
 * Adopt a registration the bundled client generation refuses to discover.
 * Returns undefined when the file is unusable, the daemon answers none of the
 * known routes, or the reported version is not a released 2.x.
 */
export async function adoptRegisteredService(
  registrationText: string | undefined,
  probe: ServiceProbe,
): Promise<CompatService | undefined> {
  const reg = parseRegistration(registrationText);
  if (!reg?.url) return undefined;
  const headers = registrationHeaders(reg);
  const health = await probe(reg.url, headers);
  if (!health) return undefined;
  const version = health.version ?? reg.version;
  if (!version || compareVersions(version, MIN_COMPAT_VERSION) < 0) return undefined;
  return { url: reg.url, headers, version, password: reg.password, route: health.route };
}

/** Registration status for a human reading the log. */
export function describeCompat(service: CompatService): string {
  const route = service.route ? `, adopted via ${service.route}` : "";
  return `${service.url} (v${service.version}${route})`;
}
