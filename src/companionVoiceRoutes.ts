import * as fs from "node:fs/promises";
import type * as http from "node:http";
import { BodyTooLargeError, jsonResponder, readJsonBody, requireMethod } from "./companionHttp";
import type { CompanionLogger } from "./companionCore";
import {
  VOICE_DAEMON_SESSION_PATH,
  VOICE_DELEGATE_PATH,
  VOICE_END_PATH,
  VOICE_PAGE_PATH,
  VOICE_SESSION_PATH,
  VOICE_TOKEN_HEADER,
  VOICE_TOKEN_TTL_MS,
  VOICE_TRANSCRIPT_PATH,
  checkVoiceSessionConfig,
  markVoiceTokenUsed,
  parseVoiceSessionRequest,
  parseVoiceTranscript,
  pushVoiceItem,
  verifyVoiceToken,
  voiceToken,
  type VoiceQueueItem,
} from "./voice";
import {
  buildVoiceDelegation,
  parseVoiceDelegationInput,
} from "./voiceDelegation";

/**
 * The companion's voice routes.
 *
 * The voice page runs in a real browser, because a VS Code webview has no
 * microphone. A browser cannot send the companion's HTTP Basic password on a
 * top-level navigation, so the page is authorised by a short-lived token
 * instead: the extension mints one over its authenticated channel
 * (`POST /opencode2/voice/token`), puts it in the page URL, and the page carries
 * it in `X-OpenCode2-Voice` for the calls it makes.
 *
 * That token is therefore the entire boundary for these routes, and the rules
 * follow from it: ten minutes of life, one voice session per token (the spending
 * operation), never logged, never echoed, `no-store` everywhere. The page load
 * is a plain asset read, so it does not consume the token; a leak costs one
 * session at most, and a password change invalidates every outstanding link
 * because the signature is keyed by it.
 *
 * These routes are dispatched BEFORE the Basic gate (a browser cannot hold it),
 * but after the Host guard, exactly like the pairing redeem route. The one extra
 * guard here is same-origin: a browser always sends `Origin` on the POSTs, so a
 * cross-origin caller with a stolen token is refused.
 *
 * `session` is a thin broker: the page asks, the companion forwards to the
 * daemon's `/api/experimental/voice/session` with the daemon's own credentials,
 * and the daemon's answer (or its error, verbatim) goes back. The provider key
 * never enters this process's responses, and the audio never passes through it
 * at all: the page talks to the provider directly with the transport it got.
 *
 * `delegate` is where a call starts to act. The page reports one finished spoken
 * request, and the companion turns it into a Voice delegation prompt (see
 * `voiceDelegation.ts`) that the extension sends into the active session. It is
 * a queue write, like `transcript`, not a daemon call: the prompt then travels
 * the same path a typed one does, so model, directory, permissions and history
 * behave identically instead of being a second, weaker way into a session.
 */

/** Routes a browser page may call with a voice token. */
export type VoicePublicRoute = "page" | "session" | "transcript" | "delegate" | "end";

/** Where the queue, the spent-token set and the session configs live (the server instance). */
export interface VoiceRouteState {
  queue: VoiceQueueItem[];
  used: Map<string, number>;
  /**
   * Provider session config per outstanding token, sent by the extension at mint
   * time. It lives here rather than in the page because it is extension policy
   * (a setting), and it is dropped the moment the token spends it.
   */
  sessions: Map<string, Record<string, unknown>>;
}

export function createVoiceState(): VoiceRouteState {
  return { queue: [], used: new Map(), sessions: new Map() };
}

/** Matches the routes the page itself calls; `undefined` means "not ours". */
export function matchVoiceRoute(pathname: string): VoicePublicRoute | undefined {
  if (pathname === VOICE_PAGE_PATH) return "page";
  if (pathname === VOICE_SESSION_PATH) return "session";
  if (pathname === VOICE_TRANSCRIPT_PATH) return "transcript";
  if (pathname === VOICE_DELEGATE_PATH) return "delegate";
  if (pathname === VOICE_END_PATH) return "end";
  return undefined;
}

/** The path each route answers on, used for the method check and the 405 body. */
const VOICE_ROUTE_PATHS: Record<VoicePublicRoute, string> = {
  page: VOICE_PAGE_PATH,
  session: VOICE_SESSION_PATH,
  transcript: VOICE_TRANSCRIPT_PATH,
  delegate: VOICE_DELEGATE_PATH,
  end: VOICE_END_PATH,
};

/** Forwards one call to the daemon, with the daemon's own auth injected. */
export type VoiceForward = (
  path: string,
  body: unknown,
) => Promise<{ status: number; body: unknown }>;

export interface VoiceRouteDeps {
  /** Keys the token signature; never logged, never in a response. */
  password: string;
  /** Absolute path of `resources/voice/index.html`. */
  pagePath: string;
  state: VoiceRouteState;
  forward: VoiceForward;
  log: CompanionLogger;
}

/**
 * The token a browser may present: `?t=` on the page load, the header
 * everywhere else.
 */
export function voiceTokenFromRequest(
  req: http.IncomingMessage,
  kind: VoicePublicRoute,
): string {
  if (kind === "page") {
    const url = new URL(req.url ?? "/", "http://localhost");
    return url.searchParams.get("t") ?? "";
  }
  const header = req.headers[VOICE_TOKEN_HEADER];
  return typeof header === "string" ? header.trim() : "";
}

/**
 * A browser sends `Origin` on every POST; a request whose origin is not this
 * companion is refused, so a stolen token is not enough to spend anything.
 * Top-level navigations (the page load) carry no `Origin` at all.
 */
export function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return true;
  const host = req.headers.host;
  if (typeof host !== "string" || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Serve one of the token-authorised voice routes. */
export async function serveVoiceRoute(
  deps: VoiceRouteDeps,
  kind: VoicePublicRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  const path = VOICE_ROUTE_PATHS[kind];
  const method = kind === "page" ? "GET" : "POST";
  res.setHeader("Cache-Control", "no-store");
  if (!sameOrigin(req)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Origin not allowed");
    return;
  }
  if (!requireMethod(req, res, method, path, send)) return;

  const token = voiceTokenFromRequest(req, kind);
  if (!token || !verifyVoiceToken(token, deps.password, Date.now())) {
    // One body for a missing, malformed and expired token: the page's copy for
    // this case tells the user to reopen the link from the extension.
    res.setHeader("WWW-Authenticate", 'Basic realm="OpenCode"');
    send(401, { _tag: "UnauthorizedError", message: "The voice link expired. Reopen it from the extension." });
    return;
  }

  if (kind === "page") {
    await serveVoicePage(deps, res);
    return;
  }

  if (kind === "session") {
    // One session per token: this is the call that spends a provider key.
    if (deps.state.used.has(token)) {
      send(409, {
        _tag: "VoiceTokenSpent",
        message: "This voice link was already used for a session. Reopen it from the extension.",
      });
      return;
    }
    // Spend the token synchronously, before any await: two concurrent POSTs
    // must not both pass the check and start two provider sessions.
    markVoiceTokenUsed(deps.state.used, token, Date.now());
    // The session config the extension attached at mint time, if any. Dropped
    // here: one token, one session, one config.
    const session = deps.state.sessions.get(token);
    deps.state.sessions.delete(token);
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      send(error instanceof BodyTooLargeError ? 413 : 400, {
        _tag: "InvalidRequestError",
        message: "Malformed voice session request.",
      });
      return;
    }
    const request = parseVoiceSessionRequest(body);
    if (!request) {
      send(400, { _tag: "InvalidRequestError", message: "Unsupported voice model or transport." });
      return;
    }
    const answer = await deps.forward(
      VOICE_DAEMON_SESSION_PATH,
      session ? { ...request, session } : request,
    );
    // Mirror the daemon exactly: its 400/503 messages are user-facing and say
    // more than anything this process could ("voice needs a stored OpenAI key").
    send(answer.status, answer.body);
    return;
  }

  if (kind === "end") {
    deps.state.queue = pushVoiceItem(deps.state.queue, { kind: "end", at: Date.now() });
    send(200, { ok: true });
    return;
  }

  if (kind === "delegate") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      send(error instanceof BodyTooLargeError ? 413 : 400, {
        _tag: "InvalidRequestError",
        message: "Malformed voice delegation.",
      });
      return;
    }
    const input = parseVoiceDelegationInput(body);
    const text = input ? buildVoiceDelegation(input) : "";
    if (!input || !text) {
      send(400, { _tag: "InvalidRequestError", message: "A voice delegation needs something to ask for." });
      return;
    }
    // Built here, not in the page: the prompt shape is the wire contract with
    // every other client, so it lives in one module (`voiceDelegation.ts`).
    deps.state.queue = pushVoiceItem(deps.state.queue, {
      kind: "delegation",
      instruction: input.instruction,
      ...(input.framing ? { framing: input.framing } : {}),
      text,
      at: Date.now(),
    });
    send(200, { ok: true });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    send(error instanceof BodyTooLargeError ? 413 : 400, {
      _tag: "InvalidRequestError",
      message: "Malformed transcript segment.",
    });
    return;
  }
  const segment = parseVoiceTranscript(body);
  if (!segment) {
    send(400, { _tag: "InvalidRequestError", message: "Malformed transcript segment." });
    return;
  }
  deps.state.queue = pushVoiceItem(deps.state.queue, {
    kind: "transcript",
    role: segment.role,
    text: segment.text,
    at: Date.now(),
  });
  send(200, { ok: true });
}

/**
 * The page itself. Read from disk on every load so an updated extension serves
 * the updated page without a restart, and guarded by a CSP that allows the
 * inline script and the provider connections the page needs, and nothing else.
 */
async function serveVoicePage(deps: VoiceRouteDeps, res: http.ServerResponse): Promise<void> {
  try {
    const html = await fs.readFile(deps.pagePath, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      // The token rides in the URL, so keep it out of every other origin's logs.
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        // `blob:` is for the page's own inline AudioWorklet module (microphone
        // capture), which a blob URL is the only way to load without shipping a
        // second asset. The page already runs inline script, so this widens
        // nothing that `'unsafe-inline'` had not already allowed.
        "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; connect-src *; media-src *; img-src data: blob:",
    });
    res.end(html);
  } catch (error) {
    deps.log.error(`voice page unreadable: ${deps.pagePath}`, error);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("The voice page asset is missing from this extension build. Reinstall or update the extension.");
  }
}

/** Mint a token for the extension (authenticated route). */
export function mintVoiceToken(
  deps: { password: string; state: VoiceRouteState },
  session?: Record<string, unknown>,
): { token: string; ttlMs: number } {
  const now = Date.now();
  const token = voiceToken(deps.password, now);
  // Only the newest few configs are kept: each one belongs to one token, and a
  // token nobody spends should not accumulate.
  if (session) {
    deps.state.sessions.set(token, session);
    for (const [key, expiry] of deps.state.used) {
      if (expiry <= now) deps.state.sessions.delete(key);
    }
    while (deps.state.sessions.size > 20) {
      const oldest = deps.state.sessions.keys().next();
      if (oldest.done) break;
      deps.state.sessions.delete(oldest.value);
    }
  }
  return { token, ttlMs: VOICE_TOKEN_TTL_MS };
}

/** What `POST /opencode2/voice/token` accepts: an optional provider session config. */
export function parseVoiceMintBody(value: unknown): { session?: Record<string, unknown> } | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const session = (value as { session?: unknown }).session;
  if (session === undefined) return {};
  const checked = checkVoiceSessionConfig(session);
  if (checked.kind === "error") return undefined;
  return checked.kind === "ok" ? { session: checked.config } : {};
}

/**
 * Drain what the page reported (authenticated route). Draining, not reading:
 * the extension may poll more than once for one call, and a transcript must not
 * be inserted into the composer twice.
 */
export function drainVoiceQueue(deps: { state: VoiceRouteState }): VoiceQueueItem[] {
  const items = deps.state.queue;
  deps.state.queue = [];
  return items;
}
