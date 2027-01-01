/**
 * Companion-side PTY channel — the socket a remote client cannot hold itself.
 *
 * The daemon's interactive terminal is a WebSocket (`/api/pty/{id}/connect`) with
 * no REST pair for input and output, so a terminal cannot be polled. The desktop
 * panel lets the extension host own that socket (`./ptyBridge`), and a phone
 * cannot: mobile clients drop sockets constantly (backgrounding is enough), and
 * the daemon keeps **no replay** for a client that was not there — it retains the
 * pty and its exit code until removal, but only `persistent-pty` has a
 * `snapshot` route, and that family is experimental.
 *
 * So the companion owns the socket instead of passing it through, keeps a
 * bounded tail of the output, and hands clients a byte cursor they resume from:
 *
 *   GET  /opencode2/pty/{id}/stream?cursor=N   bytes out, resumable
 *   POST /opencode2/pty/{id}/input             keystrokes in
 *
 * A dropped stream is therefore a normal event: reconnect with the last cursor
 * and the missed output is still in the buffer. Nothing here holds credentials;
 * the injected `endpoint()` supplies the daemon URL and auth headers.
 *
 * vscode-free and socket-injected so the buffer, cursor arithmetic and lifecycle
 * stay unit-testable (`test/ptyChannel.test.ts`); the live path is
 * `scripts/pty-channel-probe.mjs`.
 */

import { ptySocketUrl, type PtySocket } from "./ptyBridge";

/** Retained output per channel. Older bytes fall off the front (`dropped`). */
export const PTY_BUFFER_BYTES = 256 * 1024;
/** Cap on concurrent terminal channels so one client cannot exhaust memory/sockets. */
export const PTY_MAX_CHANNELS = 32;
/** Cap on concurrent channels opened by one source address. */
export const PTY_MAX_CHANNELS_PER_CLIENT = 8;
/** A channel with no reader and no input for this long is closed. */
export const PTY_IDLE_MS = 15 * 60_000;
/** How long one read waits for new output before returning what it has. */
export const PTY_READ_WAIT_MS = 20_000;
/** Longest a single stream response may sit with nothing to send. */
export const PTY_STREAM_IDLE_MS = 15 * 60_000;
/**
 * How long an open stream may wait for that status read.
 *
 * The read exists for one case: a channel that is already gone (the companion
 * restarted, so it has no socket and no memory) attaching to a pty that is
 * already spent. When the shell exits while we hold the socket, the daemon
 * **closes it** instead (code 1000, within ~700ms of `exit`, measured on 2.0.5),
 * so the close event is the normal signal and no periodic poll is needed. The
 * read itself must be sent WITHOUT a `location`: with the wrong directory it
 * answers 404 while the daemon's own location finds it (also measured).
 */
export const PTY_STATUS_TIMEOUT_MS = 3_000;

export interface PtyChannelDeps {
  /** Opens the socket; the host passes Node's global WebSocket with headers. */
  openSocket(url: string, headers: Record<string, string>): PtySocket;
  /** Live daemon endpoint plus the auth headers to inject, or undefined. */
  endpoint(): Promise<{ url: string; headers?: Record<string, string> } | undefined>;
  log?: (message: string) => void;
  /** Overrides for tests. */
  bufferBytes?: number;
  idleMs?: number;
  /** Maximum concurrent channels (default `PTY_MAX_CHANNELS`). */
  maxChannels?: number;
  /** Maximum concurrent channels per client source address (default `PTY_MAX_CHANNELS_PER_CLIENT`). */
  maxChannelsPerClient?: number;
  /** Reaper cadence in ms; 0 disables the timer (tests sweep by hand). */
  reapIntervalMs?: number;
  now?: () => number;
}

/** One read of a channel: bytes, the cursor to send next, and what was lost. */
export interface PtyRead {
  data: Buffer;
  /** Absolute offset of `data[0]` — report this as the stream's cursor. */
  from: number;
  /** Absolute offset after `data` — the cursor to resume from next time. */
  to: number;
  /** Bytes lost before `from` (buffer cap or a cursor from long ago). */
  dropped: number;
  /** The upstream socket is gone; output will not grow until a re-attach. */
  closed: boolean;
  /** The socket was re-opened since the last read, so a gap is possible. */
  reconnected: boolean;
}

/** Which extension route a path names, if any. Kept pure so it is testable. */
export function parsePtyRoute(
  pathname: string,
): { ptyID: string; action: "stream" | "input" } | undefined {
  const match = /^\/opencode2\/pty\/([^/]+)\/(stream|input)$/.exec(pathname);
  if (!match) return undefined;
  const raw = match[1] ?? "";
  let ptyID = raw;
  try {
    ptyID = decodeURIComponent(raw);
  } catch {
    return undefined; // malformed percent-encoding is a bad request, not a 404
  }
  if (!ptyID) return undefined;
  return { ptyID, action: match[2] === "stream" ? "stream" : "input" };
}

/** Parse a `?cursor=` value; undefined means "give me the retained tail". */
export function parseCursor(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

/**
 * Terminal output arrives as text or bytes, and unlike the webview bridge we
 * want the bytes, not a postMessage-safe encoding of them.
 */
export function coerceSocketData(data: unknown): Buffer | undefined {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  return undefined;
}

interface Chunk {
  start: number;
  data: Buffer;
}

type Waiter = () => void;

/** One pty: its socket, its retained tail, and who is waiting on it. */
class Channel {
  socket?: PtySocket;
  closed = false;
  readers = 0;
  readonly attachedAt: number;
  lastUsed: number;
  /** Set on a re-attach, cleared by the first read that reports it. */
  private pendingReconnect = false;
  private chunks: Chunk[] = [];
  private startOffset = 0;
  private endOffset = 0;
  private waiters: Waiter[] = [];

  constructor(
    readonly id: string,
    private readonly bufferBytes: number,
    now: number,
    readonly clientKey: string,
  ) {
    this.attachedAt = now;
    this.lastUsed = now;
  }

  append(data: Buffer): void {
    if (data.length === 0) return;
    this.chunks.push({ start: this.endOffset, data });
    this.endOffset += data.length;
    this.trim();
    this.notify();
  }

  /** Drop the oldest bytes until the retained window fits the cap. */
  private trim(): void {
    while (this.endOffset - this.startOffset > this.bufferBytes) {
      const head = this.chunks[0];
      if (!head) {
        // Nothing retained but the window is still too large: an impossible
        // state, guard rather than loop forever.
        this.startOffset = this.endOffset;
        return;
      }
      const wanted = this.endOffset - this.bufferBytes;
      if (wanted >= head.start + head.data.length) {
        this.chunks.shift();
        this.startOffset = head.start + head.data.length;
        continue;
      }
      const cut = wanted - head.start;
      if (cut <= 0) {
        this.startOffset = wanted;
        return;
      }
      this.chunks[0] = { start: wanted, data: head.data.subarray(cut) };
      this.startOffset = wanted;
      return;
    }
  }

  read(cursor?: number): PtyRead {
    let from: number;
    let dropped = 0;
    if (cursor === undefined) {
      from = this.startOffset;
    } else if (cursor < this.startOffset) {
      dropped = this.startOffset - cursor;
      from = this.startOffset;
    } else if (cursor > this.endOffset) {
      from = this.endOffset; // a cursor from a previous life; serve nothing
    } else {
      from = cursor;
    }
    const data = this.slice(from);
    const reconnected = this.pendingReconnect;
    this.pendingReconnect = false;
    this.touch();
    return {
      data,
      from,
      to: this.endOffset,
      dropped,
      closed: this.closed,
      reconnected,
    };
  }

  private slice(from: number): Buffer {
    if (from >= this.endOffset) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    for (const chunk of this.chunks) {
      const end = chunk.start + chunk.data.length;
      if (end <= from) continue;
      const skip = Math.max(0, from - chunk.start);
      parts.push(skip > 0 ? chunk.data.subarray(skip) : chunk.data);
    }
    return parts.length === 1 ? (parts[0] ?? Buffer.alloc(0)) : Buffer.concat(parts);
  }

  markReconnected(): void {
    this.pendingReconnect = true;
  }

  touch(now = Date.now()): void {
    this.lastUsed = now;
  }

  /** Wait for output, a close, or the timeout. */
  wait(timeoutMs: number): Promise<void> {
    if (this.closed || timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      const waiters = this.waiters;
      waiters.push(finish);
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        const index = waiters.indexOf(finish);
        if (index >= 0) waiters.splice(index, 1);
        finish();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private notify(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const waiter of waiting) waiter();
  }

  /** The socket went away: whoever is streaming should end and re-attach. */
  handleClose(): void {
    this.closed = true;
    this.socket = undefined;
    this.notify();
  }
}

export class PtyChannelRegistry {
  private readonly channels = new Map<string, Channel>();
  /** In-flight attach per pty, so two callers share one upstream socket. */
  private readonly attaching = new Map<
    string,
    Promise<{ ok: true } | { ok: false; error: string }>
  >();
  /** Client key of each in-flight attach, for the per-client cap. */
  private readonly attachingClient = new Map<string, string>();
  private reapTimer?: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly maxChannels: number;
  private readonly maxChannelsPerClient: number;

  constructor(private readonly deps: PtyChannelDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.maxChannels = deps.maxChannels ?? PTY_MAX_CHANNELS;
    this.maxChannelsPerClient = deps.maxChannelsPerClient ?? PTY_MAX_CHANNELS_PER_CLIENT;
  }

  get activeCount(): number {
    return this.channels.size;
  }

  /** True when this pty already has a channel, with or without a live socket. */
  has(ptyID: string): boolean {
    return this.channels.has(ptyID);
  }

  /** Attached channels, for logs and diagnostics. */
  stats(): Array<{ id: string; readers: number; closed: boolean }> {
    return [...this.channels.values()].map((c) => ({
      id: c.id,
      readers: c.readers,
      closed: c.closed,
    }));
  }

  /** Open (or reuse) the upstream socket for one pty. */
  async attach(
    ptyID: string,
    clientKey = "unknown",
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const existing = this.channels.get(ptyID);
    if (existing?.socket) return { ok: true };
    const inFlight = this.attaching.get(ptyID);
    if (inFlight) return inFlight;
    if (!existing && this.channels.size + this.attaching.size >= this.maxChannels) {
      return { ok: false, error: "too many terminal channels" };
    }
    if (!existing) {
      let owned = 0;
      for (const channel of this.channels.values()) {
        if (channel.clientKey === clientKey) owned += 1;
      }
      for (const owner of this.attachingClient.values()) {
        if (owner === clientKey) owned += 1;
      }
      if (owned >= this.maxChannelsPerClient) {
        return { ok: false, error: "too many terminal channels for this client" };
      }
    }
    this.attachingClient.set(ptyID, clientKey);
    const run = this.attachOnce(ptyID, clientKey).finally(() => {
      if (this.attaching.get(ptyID) === run) this.attaching.delete(ptyID);
      if (this.attachingClient.get(ptyID) === clientKey) this.attachingClient.delete(ptyID);
    });
    this.attaching.set(ptyID, run);
    return run;
  }

  private async attachOnce(
    ptyID: string,
    clientKey: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const existing = this.channels.get(ptyID);
    if (existing?.socket) return { ok: true };

    const endpoint = await this.deps.endpoint();
    if (!endpoint) return { ok: false, error: "no local OpenCode service available" };
    const url = ptySocketUrl(endpoint.url, ptyID);
    if (!url) return { ok: false, error: "could not build the terminal URL" };

    const channel = existing ?? new Channel(ptyID, this.bufferBytes, this.now(), clientKey);
    if (existing) channel.markReconnected();
    this.channels.set(ptyID, channel);

    const opened = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      let settled = false;
      const settle = (result: { ok: true } | { ok: false; error: string }): void => {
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
      socket.onopen = () => {
        channel.closed = false;
        channel.touch(this.now());
        this.deps.log?.(`pty channel ${ptyID}: socket open`);
        settle({ ok: true });
      };
      socket.onmessage = (event) => {
        const data = coerceSocketData(event?.data);
        if (data) channel.append(data);
      };
      socket.onerror = (error) => {
        const message = error instanceof Error ? error.message : "terminal socket error";
        this.deps.log?.(`pty channel ${ptyID}: ${message}`);
        settle({ ok: false, error: message });
      };
      socket.onclose = (event) => {
        channel.handleClose();
        this.deps.log?.(`pty channel ${ptyID}: socket closed (${event?.code ?? "?"})`);
        if (!settled) settle({ ok: false, error: "terminal socket closed before it opened" });
      };
      // Node's WebSocket is already open when there is no open event to wait
      // for; the socket reports `readyState` only on the host implementation, so
      // an implementation without `onopen` still resolves on its first message.
      channel.socket = socket;
    });

    if (!opened.ok) {
      // Keep the buffered tail readable, but do not pretend to be attached.
      channel.socket = undefined;
      channel.closed = true;
      if (!existing) this.channels.delete(ptyID);
    } else {
      this.maybeStartReaper();
    }
    return opened;
  }

  /** Bytes since `cursor`; undefined means "from the retained tail". */
  read(ptyID: string, cursor?: number): PtyRead {
    const channel = this.channels.get(ptyID);
    if (!channel) {
      return {
        data: Buffer.alloc(0),
        from: 0,
        to: 0,
        dropped: 0,
        closed: true,
        reconnected: false,
      };
    }
    return channel.read(cursor);
  }

  /** Keystrokes upstream, attaching first when nothing is attached. */
  async write(ptyID: string, data: Buffer, clientKey = "unknown"): Promise<boolean> {
    if (data.length === 0) return true;
    let channel = this.channels.get(ptyID);
    if (!channel?.socket) {
      const opened = await this.attach(ptyID, clientKey);
      if (!opened.ok) {
        this.deps.log?.(`pty channel ${ptyID}: input without a socket (${opened.error})`);
        return false;
      }
      channel = this.channels.get(ptyID);
    }
    const socket = channel?.socket;
    if (!channel || !socket) return false;
    channel.touch(this.now());
    try {
      socket.send(new Uint8Array(data));
      return true;
    } catch (error) {
      this.deps.log?.(`pty channel ${ptyID}: send failed (${String(error)})`);
      return false;
    }
  }

  /** Mark a live reader so the reaper leaves this channel alone. */
  addReader(ptyID: string): () => void {
    const channel = this.channels.get(ptyID);
    if (!channel) return () => undefined;
    channel.readers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      channel.readers = Math.max(0, channel.readers - 1);
    };
  }

  async wait(ptyID: string, timeoutMs: number): Promise<void> {
    const channel = this.channels.get(ptyID);
    if (!channel) return;
    await channel.wait(timeoutMs);
  }

  close(ptyID: string): void {
    const channel = this.channels.get(ptyID);
    if (!channel) return;
    this.channels.delete(ptyID);
    this.closeSocket(ptyID, channel);
    this.maybeStopReaper();
  }

  closeAll(): void {
    for (const [id, channel] of this.channels) this.closeSocket(id, channel);
    this.channels.clear();
    this.maybeStopReaper();
  }

  /**
   * Close channels nobody is using. Closing our socket does **not** kill the
   * pty: the daemon keeps it (and its exit code) until it is deleted, so a phone
   * can come back to the same terminal. Exposed so tests never need timers.
   */
  sweep(now = this.now()): void {
    for (const [id, channel] of this.channels) {
      if (channel.readers > 0) continue;
      if (now - channel.lastUsed < this.idleMs) continue;
      this.channels.delete(id);
      this.closeSocket(id, channel);
      this.deps.log?.(
        `pty channel ${id}: idle for ${Math.round(this.idleMs / 1000)}s, socket closed`,
      );
    }
    if (this.channels.size === 0) this.maybeStopReaper();
  }

  private closeSocket(ptyID: string, channel: Channel): void {
    const socket = channel.socket;
    channel.socket = undefined;
    channel.closed = true;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      /* closing an already-dead socket is not interesting */
    }
    this.deps.log?.(`pty channel ${ptyID}: socket closed by the companion`);
  }

  private get idleMs(): number {
    return this.deps.idleMs ?? PTY_IDLE_MS;
  }

  private get bufferBytes(): number {
    return this.deps.bufferBytes ?? PTY_BUFFER_BYTES;
  }

  /**
   * One shared timer, started with the first attach and stopped with the last
   * channel, so an idle companion holds no wakeups. `unref` keeps it from
   * pinning the host process alive.
   */
  private maybeStartReaper(): void {
    if (this.reapTimer) return;
    const interval = this.deps.reapIntervalMs ?? Math.max(1_000, Math.min(this.idleMs / 2, 60_000));
    if (interval <= 0) return;
    const timer = setInterval(() => this.sweep(), interval);
    timer.unref?.();
    this.reapTimer = timer;
  }

  private maybeStopReaper(): void {
    const timer = this.reapTimer;
    if (!timer) return;
    this.reapTimer = undefined;
    try {
      clearInterval(timer);
    } catch {
      /* already gone */
    }
  }
}
