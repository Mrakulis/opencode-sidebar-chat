/**
 * Optional public tunnel for the companion, built on OpenCode's own
 * `@opentunnel/client` (a blind TLS tunnel: the public hostname terminates TLS
 * in this process and forwards the decrypted bytes to the local companion
 * port, so neither Cloudflare nor the relay sees the private key or plaintext).
 *
 * vscode-free and deliberately lazy: the SDK is imported with a dynamic
 * `import()` inside `start()`, so nothing pays for Effect unless a tunnel is
 * actually started, and unit tests can inject a fake (see `OpenTunnel`).
 *
 * The public hostname is the whole address: it is unguessable (a random route
 * label) but it is NOT authentication, so the companion's own password gate is
 * still the thing that protects the daemon.
 */

export interface OpenTunnelLogger {
  info(message: string): void;
  debug(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export type OpenTunnelStateName = "off" | "starting" | "on" | "error";

export interface OpenTunnelState {
  state: OpenTunnelStateName;
  /** Public hostname once the bridge attaches (`<id>.opentunnel.xyz`). */
  hostname?: string;
  /** Public https URL once the bridge attaches. */
  url?: string;
  /** Human-readable reason, present on `error`. */
  error?: string;
}

export interface OpenTunnelOptions {
  log: OpenTunnelLogger;
  /** Directory the SDK keeps the tunnel identity (token, key, cert) under. */
  home: string;
  /** Local `host:port` the tunnel forwards to (no scheme). */
  target: string;
}

/** The lifecycle the companion core drives. Injectable so tests need no SDK. */
export interface OpenTunnel {
  readonly current: OpenTunnelState;
  onChange(listener: (state: OpenTunnelState) => void): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Builds the tunnel client. Overridable so tests never touch the network. */
export type OpenTunnelFactory = (options: OpenTunnelOptions) => OpenTunnel;

/**
 * Delay before re-provisioning after the bridge dies. The SDK already
 * reconnects on its own for non-fatal drops; a settled `closed` means a fatal
 * stop, so a slow retry is the right cadence rather than a hot loop.
 */
const RETRY_MS = 15_000;

/** The pieces of `@opentunnel/client` this module touches. */
interface TunnelConnection {
  readonly tunnel: { readonly hostname: string };
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

interface TunnelClient {
  readonly tunnel: {
    connect(options: {
      routes: Record<string, string>;
      signal?: AbortSignal;
    }): Promise<TunnelConnection>;
  };
  dispose(): Promise<void>;
}

export class OpenTunnelService implements OpenTunnel {
  private state: OpenTunnelState = { state: "off" };
  private readonly listeners = new Set<(state: OpenTunnelState) => void>();
  private client?: TunnelClient;
  private connection?: TunnelConnection;
  private abort?: AbortController;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: OpenTunnelOptions) {}

  get current(): OpenTunnelState {
    return this.state;
  }

  onChange(listener: (state: OpenTunnelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(next: OpenTunnelState): void {
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (error) {
        this.options.log.debug("tunnel state listener failed", error);
      }
    }
  }

  /**
   * Provision (on first use) and attach the bridge. Resolves once attached;
   * the SDK reconnects on its own from there. A failure is reported through
   * `current` and retried while the service is active.
   */
  async start(): Promise<void> {
    if (this.stopped || this.connection) return;
    this.update({ state: "starting" });
    try {
      const mod = await import("@opentunnel/client");
      const client = mod.create({
        store: mod.OpenTunnelStorage.xdg({ home: this.options.home }),
      }) as unknown as TunnelClient;
      this.client = client;
      this.abort = new AbortController();
      const connection = await client.tunnel.connect({
        routes: { "@": this.options.target },
        signal: this.abort.signal,
      });
      if (this.stopped) {
        await connection.close().catch(() => undefined);
        return;
      }
      this.connection = connection;
      const hostname = connection.tunnel.hostname;
      this.update({ state: "on", hostname, url: `https://${hostname}` });
      this.options.log.info(`tunnel attached: https://${hostname} -> ${this.options.target}`);
      void connection.closed.then(
        () => this.onClosed(),
        () => this.onClosed(),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log.error(`tunnel start failed: ${message}`, error);
      this.update({ state: "error", error: message });
      await this.disposeClient();
      this.scheduleRetry();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    this.abort?.abort();
    const connection = this.connection;
    this.connection = undefined;
    if (connection) {
      try {
        await connection.close();
      } catch (error) {
        this.options.log.debug("tunnel close failed", error);
      }
    }
    await this.disposeClient();
    this.update({ state: "off" });
  }

  private onClosed(): void {
    if (this.stopped) return;
    this.connection = undefined;
    this.options.log.error("tunnel bridge closed; will retry");
    this.update({ state: "error", error: "bridge closed" });
    void this.disposeClient().then(() => this.scheduleRetry());
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.start();
    }, RETRY_MS);
  }

  private async disposeClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    try {
      await client.dispose();
    } catch (error) {
      this.options.log.debug("tunnel dispose failed", error);
    }
  }
}
