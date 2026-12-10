import type * as http from "node:http";
import { jsonResponder, requireMethod } from "./companionHttp";
import type { CompanionLogger } from "./companionCore";
import type { GoUsageState } from "./protocol";

/**
 * The companion's Go usage route (`GET /opencode2/usage/go`).
 *
 * The phone can only talk HTTP to the companion and cannot read the host's
 * `auth.json`, so this route is the only way the app can show the same OpenCode
 * Go bars as the webview's usage drawer. The read itself lives in `goUsage.ts`
 * and the payload is the exact `GoUsageState` the `usage.go` RPC returns, so
 * there is one shape with two transports and no second parser to drift.
 *
 * The key stays in this process: it is used as the one Bearer header upstream,
 * is never logged, and never reaches the response body. The route sits behind
 * the same Host/Origin/Basic-auth gates as every other `/opencode2/*` route,
 * because the numbers are account data.
 *
 * A `404` keeps meaning "companion older than this route" for the app: every
 * outcome the state can carry (`ok`, `none`, `error`) is a `200` here.
 */

/** What `goUsage.ts` wants for its one-line-per-distinct-failure logging. */
export interface UsageLog {
  info(message: string): void;
  warn(message: string): void;
}

/** The reader, injected so tests never touch auth.json or the network. */
export type GoUsageReader = (deps: { force: boolean; log: UsageLog }) => Promise<GoUsageState>;

/** `?force=1` is the app's refresh chip; `true` is accepted as the same thing. */
export function parseGoUsageForce(value: string | null | undefined): boolean {
  return value === "1" || value === "true";
}

/**
 * The companion logger has no `warn`, so a usage read that failed is reported
 * at error level. `goUsage.ts` already dedupes by message, so a broken key
 * writes one line, not one per poll.
 */
function usageLog(log: CompanionLogger): UsageLog {
  return {
    info: (message) => log.info(message),
    warn: (message) => log.error(message),
  };
}

export async function serveGoUsage(
  deps: { readGoUsage: GoUsageReader; log: CompanionLogger },
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "GET", "/opencode2/usage/go", send)) return;

  const force = parseGoUsageForce(
    new URL(req.url ?? "/", "http://localhost").searchParams.get("force"),
  );
  // Account figures: never cached by an intermediary, and the app's chip must
  // actually get a fresh read.
  res.setHeader("Cache-Control", "no-store");
  try {
    send(200, await deps.readGoUsage({ force, log: usageLog(deps.log) }));
  } catch (error) {
    // `readGoUsage` reports failures as a state instead of throwing; this is the
    // guard for anything unexpected, so the app gets an honest body rather than
    // a 500 it would read as a broken companion. Key-free by construction.
    deps.log.error("companion Go usage read failed", error);
    const failed: GoUsageState = {
      kind: "error",
      errorKind: "unreachable",
      error: "The Go usage read failed on the host.",
    };
    send(200, failed);
  }
}
