import * as http from "node:http";
import * as https from "node:https";
import {
  parseCursor,
  PTY_READ_WAIT_MS,
  PTY_STATUS_TIMEOUT_MS,
  PTY_STREAM_IDLE_MS,
  type PtyChannelRegistry,
} from "./ptyChannel";
import { readRawBody, waitForDrain } from "./companionHttp";
import { prefixedApiUrl } from "./serviceCompat";
import type { CompanionLogger } from "./companionCore";

/**
 * The companion's remote-terminal routes (`/opencode2/pty/*`).
 *
 * Extracted from `companionCore` so the server class keeps the transport and the
 * routing table while the pty read/write logic lives on its own. Everything the
 * handlers need is injected through `PtyRouteDeps`, so the module has no
 * dependency on the server class at runtime (the logger import is type-only).
 */
export interface PtyRouteDeps {
  readonly log: CompanionLogger;
  readonly ptyChannels: PtyChannelRegistry;
  discoverEndpoint(): Promise<{ url: string } | undefined>;
  endpointHeaders(endpoint: { url: string }): Record<string, string> | undefined;
}

/**
 * Ask the daemon whether a pty is still running.
 *
 * Needed for one case: the channel is gone (a companion restart leaves it with
 * no socket and no memory), so attaching to a pty whose shell has already
 * exited would otherwise open a socket to a dead terminal and leave the client
 * waiting. When we DO hold the socket, exit is observable without asking: the
 * daemon closes it with code 1000 within ~700ms of the shell exiting (measured
 * on 2.0.5), which is why there is no periodic poll here.
 *
 * The read goes out WITHOUT a location on purpose: with the wrong directory it
 * answers 404 while the daemon's own location finds it (also measured, the same
 * location trap the shells taught us).
 *
 * Best effort: any failure returns undefined, which means "no conclusion" and
 * leaves the stream running rather than killing a healthy terminal.
 */
async function probePtyStatus(deps: PtyRouteDeps, ptyID: string): Promise<string | undefined> {
  const endpoint = await deps.discoverEndpoint();
  if (!endpoint) return undefined;
  let target: URL;
  try {
    target = prefixedApiUrl(endpoint.url, `/api/pty/${encodeURIComponent(ptyID)}`);
  } catch {
    return undefined;
  }
  const isHttps = target.protocol === "https:";
  const proxyMod = isHttps ? https : http;
  const headers = {
    ...(deps.endpointHeaders(endpoint) ?? {}),
    host: target.host,
    accept: "application/json",
  };
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const statusReq = proxyMod.request(
      {
        hostname: target.hostname,
        port: target.port ? Number(target.port) : isHttps ? 443 : 80,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
        timeout: PTY_STATUS_TIMEOUT_MS,
      },
      (statusRes) => {
        const chunks: Buffer[] = [];
        statusRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        statusRes.on("end", () => {
          if ((statusRes.statusCode ?? 0) !== 200) {
            done(undefined);
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              data?: { status?: unknown };
            };
            done(typeof body?.data?.status === "string" ? body.data.status : undefined);
          } catch {
            done(undefined);
          }
        });
        statusRes.on("error", () => done(undefined));
      },
    );
    statusReq.on("timeout", () => {
      try {
        statusReq.destroy();
      } catch {}
      done(undefined);
    });
    statusReq.on("error", () => done(undefined));
    try {
      statusReq.end();
    } catch {
      done(undefined);
    }
  });
}

/**
 * `GET /opencode2/pty/{id}/stream?cursor=N` — the terminal's output as a
 * chunked byte stream, resumable by cursor.
 *
 * The response headers carry the contract, because a client that reconnects
 * needs to know more than "bytes follow": `X-OpenCode2-Cursor` is the offset of
 * the first byte in this response (send it back as `?cursor=` to resume),
 * `X-OpenCode2-Dropped` is how many bytes were lost before it, and
 * `X-OpenCode2-Closed` / `X-OpenCode2-Reconnected` mark a spent pty and a
 * re-opened socket. Output produced during such a gap is gone for good, so
 * saying so is the point.
 *
 * EOF is normal, not an error: the client reconnects with its cursor and the
 * buffer replays whatever it missed. That is why this route exists at all.
 */
export async function servePtyStream(
  deps: PtyRouteDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ptyID: string,
): Promise<void> {
  const reply = (status: number, error: string): void => {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.end(error);
  };
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    reply(405, "Method Not Allowed: GET /opencode2/pty/{id}/stream");
    return;
  }

  // Ask the daemon first. A spent pty needs no socket, and the answer decides
  // the `closed` header before a single byte is read.
  const known = deps.ptyChannels.has(ptyID);
  const clientKey = req.socket.remoteAddress ?? "unknown";
  const spent = (await probePtyStatus(deps, ptyID)) === "exited";
  if (!spent) {
    const opened = await deps.ptyChannels.attach(ptyID, clientKey);
    // A failed attach with no buffered tail is a real error. With a tail, we
    // serve what we have and let the `closed` header explain the rest.
    if (!opened.ok && !known) {
      reply(502, opened.error);
      return;
    }
  }

  const query = new URL(req.url ?? "/", "http://localhost").searchParams;
  const first = deps.ptyChannels.read(ptyID, parseCursor(query.get("cursor")));
  const release = deps.ptyChannels.addReader(ptyID);
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Cache-Control": "no-store",
    "X-OpenCode2-Cursor": String(first.from),
    "X-OpenCode2-Dropped": String(first.dropped),
  };
  if (spent || first.closed) headers["X-OpenCode2-Closed"] = "1";
  if (first.reconnected) headers["X-OpenCode2-Reconnected"] = "1";

  const clientIp = req.socket.remoteAddress ?? "?";
  const startedAt = Date.now();
  let bytes = 0;
  let done = false;
  const finish = (reason: string): void => {
    if (done) return;
    done = true;
    release();
    deps.log.info(
      `extensionServer pty stream close (${clientIp} ${ptyID} after ` +
        `${Math.round((Date.now() - startedAt) / 1000)}s, ${bytes}B, ${reason})`,
    );
  };

  try {
    res.writeHead(200, headers);
  } catch {
    finish("headers-failed");
    return;
  }
  res.on("close", () => finish(res.writableEnded ? "completed" : "client-abort"));
  deps.log.info(`extensionServer pty stream open (${clientIp} ${ptyID} from ${first.from})`);

  try {
    let cursor = first.from;
    let chunk = first.data;
    for (;;) {
      if (chunk.length > 0) {
        bytes += chunk.length;
        cursor += chunk.length;
        // Backpressure: a phone on a slow link must not make us buffer the
        // whole scrollback in memory.
        if (!res.write(chunk)) {
          const drained = await waitForDrain(res, PTY_READ_WAIT_MS);
          if (!drained) {
            // End the stream instead of writing into an unbounded buffer; the
            // client resumes from its cursor when it can read again.
            finish(res.destroyed || res.writableEnded ? "client-gone" : "backpressure-timeout");
            break;
          }
        }
        if (res.destroyed || res.writableEnded) {
          finish("client-gone");
          break;
        }
      }
      const next = deps.ptyChannels.read(ptyID, cursor);
      if (next.data.length > 0) {
        chunk = next.data;
        continue;
      }
      chunk = Buffer.alloc(0);
      if (next.closed) {
        finish("pty-closed");
        break;
      }
      if (next.reconnected) {
        // The socket was re-opened mid-stream, so this response cannot
        // describe the gap. End it: the client resumes from its cursor and
        // reads the gap marker in the next response's headers.
        finish("socket-replaced");
        break;
      }
      // Already over when this stream opened (the daemon said so): hand over the
      // tail and finish rather than waiting on a socket nobody will feed.
      if (spent) {
        finish("pty-exited");
        break;
      }
      if (Date.now() - startedAt > PTY_STREAM_IDLE_MS) {
        finish("idle-cap");
        break;
      }
      await deps.ptyChannels.wait(ptyID, PTY_READ_WAIT_MS);
      if (res.destroyed || res.writableEnded) {
        finish("client-gone");
        break;
      }
    }
  } catch (error) {
    deps.log.debug(`extensionServer pty stream failed: ${String(error)}`, error);
    finish("stream-error");
  } finally {
    try {
      res.end();
    } catch {}
  }
}

/**
 * `POST /opencode2/pty/{id}/input` — keystrokes, or a paste, to the terminal.
 * Raw bytes rather than JSON, so a paste with control sequences or non-UTF8
 * bytes survives the trip. An unattached pty is not an error: the channel
 * attaches on demand, which is what makes "type first, stream later" work.
 */
export async function servePtyInput(
  deps: PtyRouteDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ptyID: string,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = (status: number, payload: unknown): void => {
    setCorsHeaders();
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    send(405, { ok: false, error: "Method Not Allowed: POST /opencode2/pty/{id}/input" });
    return;
  }
  let body: Buffer | undefined;
  try {
    body = await readRawBody(req);
  } catch (error) {
    send(400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const data = body ?? Buffer.alloc(0);
  if (data.length === 0) {
    send(200, { ok: true, written: 0 });
    return;
  }
  const wrote = await deps.ptyChannels.write(ptyID, data, req.socket.remoteAddress ?? "unknown");
  if (!wrote) {
    send(502, { ok: false, error: "terminal socket is not attached" });
    return;
  }
  send(200, { ok: true, written: data.length });
}
