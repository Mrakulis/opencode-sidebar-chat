/**
 * PTY socket bridge.
 *
 * The daemon's interactive terminal is a WebSocket that requires the service's
 * basic auth, and the webview must never hold credentials, so the extension
 * host owns the socket and forwards bytes as postMessage traffic. Verified live
 * against 2.0.1: `GET /api/pty/{id}/connect` upgrades when the request carries
 * the service's Authorization header, and no ticket is needed from a client
 * that already holds the credentials.
 *
 * The vscode-free core is here so the framing and lifecycle stay unit-testable;
 * `WebSocket` itself is injected.
 */

import { prefixedApiUrl } from "./serviceCompat";

export interface PtySocket {
  /** Text for the terminal panel; bytes for the companion's pty channel. */
  send(data: string | Uint8Array): void;
  close(): void;
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (error: unknown) => void;
  onclose?: (event: { code?: number }) => void;
}

export interface PtyBridgeDeps {
  /** Opens the socket; the host passes Node's global WebSocket with headers. */
  openSocket(url: string, headers: Record<string, string>): PtySocket;
  /** Live service endpoint, or undefined while disconnected. */
  endpoint(): { url: string; headers?: Record<string, string> } | undefined;
  onData(ptyID: string, data: string): void;
  onExit(ptyID: string, code?: number): void;
  log?: (message: string) => void;
}

/**
 * `http://host:port` -> `ws://host:port/api/pty/{id}/connect`, keeping any
 * path prefix on the base URL.
 *
 * The join is done by hand because a WebSocket is not one of the generated
 * client's operations. It has to follow the same prefix rule the client does
 * (`prefixedApiUrl` in `serviceCompat`): a leading slash would resolve against
 * the origin and drop a `/some/prefix` a reverse proxy serves the daemon under.
 */
export function ptySocketUrl(baseUrl: string, ptyID: string): string | undefined {
  try {
    const url = prefixedApiUrl(baseUrl, `/api/pty/${encodeURIComponent(ptyID)}/connect`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  } catch {
    return undefined; // a malformed base URL is a caller bug, not a crash
  }
}

/**
 * Terminal output arrives as text or as bytes. Bytes are base64 encoded so the
 * payload survives postMessage and JSON transport unchanged; the webview
 * decodes them back into a Uint8Array for the emulator.
 */
export function encodeSocketData(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return `\u0000b64:${Buffer.from(data).toString("base64")}`;
  if (data instanceof ArrayBuffer) {
    return `\u0000b64:${Buffer.from(new Uint8Array(data)).toString("base64")}`;
  }
  return undefined;
}

export class PtyBridge {
  private readonly sockets = new Map<string, PtySocket>();

  constructor(private readonly deps: PtyBridgeDeps) {}

  /** Open the terminal socket for one pty. */
  async connect(ptyID: string): Promise<{ ok: boolean; error?: string }> {
    if (this.sockets.has(ptyID)) return { ok: true };
    const endpoint = this.deps.endpoint();
    if (!endpoint) return { ok: false, error: "not connected to an OpenCode service" };
    const url = ptySocketUrl(endpoint.url, ptyID);
    if (!url) return { ok: false, error: "could not build the terminal URL" };

    return new Promise((resolve) => {
      let settled = false;
      const settle = (result: { ok: boolean; error?: string }): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      let socket: PtySocket;
      try {
        socket = this.deps.openSocket(url, endpoint.headers ?? {});
      } catch (error) {
        settle({ ok: false, error: error instanceof Error ? error.message : String(error) });
        return;
      }
      this.sockets.set(ptyID, socket);
      socket.onopen = () => {
        this.deps.log?.(`pty ${ptyID}: socket open`);
        settle({ ok: true });
      };
      socket.onmessage = (event) => {
        const encoded = encodeSocketData(event?.data);
        if (encoded !== undefined) this.deps.onData(ptyID, encoded);
      };
      socket.onerror = (error) => {
        const message = error instanceof Error ? error.message : "terminal socket error";
        this.deps.log?.(`pty ${ptyID}: ${message}`);
        settle({ ok: false, error: message });
      };
      socket.onclose = (event) => {
        this.sockets.delete(ptyID);
        this.deps.log?.(`pty ${ptyID}: socket closed (${event?.code ?? "?"})`);
        if (!settled) settle({ ok: false, error: "terminal socket closed before it opened" });
        this.deps.onExit(ptyID, event?.code);
      };
    });
  }

  /** Forward keystrokes. False when there is no live socket. */
  send(ptyID: string, data: string): boolean {
    const socket = this.sockets.get(ptyID);
    if (!socket || typeof data !== "string" || data.length === 0) return false;
    try {
      socket.send(data);
      return true;
    } catch (error) {
      this.deps.log?.(`pty ${ptyID}: send failed (${String(error)})`);
      return false;
    }
  }

  close(ptyID?: string): void {
    for (const [id, socket] of this.sockets) {
      if (ptyID !== undefined && id !== ptyID) continue;
      this.sockets.delete(id);
      try {
        socket.close();
      } catch {
        /* closing an already-dead socket is not interesting */
      }
    }
  }

  get connectedIDs(): string[] {
    return [...this.sockets.keys()];
  }
}
