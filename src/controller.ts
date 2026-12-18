import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client";
import { Service, type Endpoint } from "@opencode/client/service";
import { execFile, spawn } from "node:child_process";
import * as vscode from "vscode";
import { spawnArgvHost, type ResolvedCli } from "./cli";
import { decideStart, nextObserveDelay, observerAllowed, startPending } from "./connectPolicy";
import {
  filesystemOverrideCommand,
  flatpakHost,
  hostStateDir,
  isFlatpak,
  registrationFiles,
} from "./flatpak";
import { findHostServiceProcesses, readHostRegistration, type HostRun } from "./hostService";
import { Log } from "./log";
import {
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_TIMEOUT_MS,
  nextFailureCount,
  shouldRecoverAfterFailures,
} from "./daemonWatchdog";
import {
  adoptRegisteredService,
  describeCompat,
  httpServiceProbe,
  type ServiceHealth,
} from "./serviceCompat";
import { readFile } from "node:fs/promises";
import { sleep } from "./asyncUtil";
import { mergeServiceEnv, readServiceEnv, serviceConfigFiles } from "./serviceEnv";

/**
 * True when two service URLs point at the same local endpoint — hostnames
 * are normalized so `localhost`, `127.0.0.1`, and `[::1]` all match.
 */
export function sameServiceUrl(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const norm = (h: string): string =>
      h === "127.0.0.1" || h === "[::1]" || h === "::1" ? "localhost" : h;
    return (
      ua.protocol === ub.protocol && norm(ua.hostname) === norm(ub.hostname) && ua.port === ub.port
    );
  } catch {
    return false;
  }
}

/** Thrown when a connect attempt is abandoned because a newer one started. */
class SupersededError extends Error {
  constructor() {
    super("connection superseded");
  }
}

export type ConnectionState = "connected" | "connecting" | "error";
export type CliResolver = () => Promise<ResolvedCli | undefined>;

/**
 * Owns the connection to the OpenCode V2 background service.
 *
 * Connection order:
 *  1. explicit `opencode2.server.baseUrl` (remote / already-running server)
 *  2. discovery of a healthy registered local service (`Service.discover`)
 *  3. start one when allowed (`opencode2.server.autoStart` → hidden spawn of
 *     `<cli> serve --service`, which registers it)
 *
 * The controller is the only place that talks to the server; the webview goes
 * through RPC (M2+).
 */
export class OpenCodeController implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ConnectionState>();
  private readonly eventEmitter = new vscode.EventEmitter<OpenCodeEvent>();
  private readonly resyncEmitter = new vscode.EventEmitter<void>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private client?: OpenCodeClient;
  private activeBaseUrl?: string;
  /** Auth headers of the connected endpoint (reused by the health fallback). */
  private activeHeaders?: Record<string, string>;
  private generation = 0;
  private pumpToken = 0;

  // Connection self-healing: discovery/ensure or the health probe can hang on
  // first open (e.g. the background service is still starting). Without a bound
  // we'd sit on "connecting" forever and force a manual reload. So every attempt
  // is time-boxed and retried with backoff while auto-start is enabled.
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryCount = 0;
  /** Periodic "is the daemon still there?" probe while connected. */
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private watchdogFailures = 0;
  private readonly connectTimeoutMs = 35_000;
  private readonly retryBaseMs = 4_000;
  private readonly maxRetries = 20;

  /**
   * One daemon start per registration window.
   *
   * A retry inside the window polls the service the first attempt already
   * started instead of spawning a second one: the CLI rewrites its registration
   * file on start, so overlapping spawns make the file flap under the poller and
   * leave several daemons behind (measured on a Flatpak host, where a cold start
   * is much slower than the old 30s window).
   */
  private daemonStart?: { startedAt: number };

  /**
   * Disconnected discovery observer.
   *
   * `connect()` runs once at activation, and `scheduleRetry` only exists when
   * auto-start is on, so with it off a daemon started a minute later (by hand,
   * by the CLI, or by the companion) was never noticed and the sidebar stayed on
   * its error screen until the user pressed something. This checks quietly on a
   * backoff. It only observes: it never spawns, and a failed check changes
   * nothing the user can see.
   */
  private observeTimer?: ReturnType<typeof setTimeout>;
  private observeAttempt = 0;
  /** True while an attempt is in flight, so `state` reads "connecting". */
  private connecting = false;
  private readonly observeBaseMs = 10_000;
  private readonly observeMaxMs = 60_000;
  /**
   * How long a freshly started daemon has to register. Flatpak pays a D-Bus
   * round trip, a login shell and a cold node start before the daemon exists,
   * which is how a perfectly good service ended up "failed to register".
   */
  private readonly registrationWaitMs = isFlatpak() ? 90_000 : 30_000;

  constructor(
    private readonly log: Log,
    private readonly resolveCli: CliResolver = () => Promise.resolve(undefined),
  ) {}

  readonly onDidChangeState = this.emitter.event;

  /** Raw V2 events, forwarded verbatim while connected. */
  readonly onEvent = this.eventEmitter.event;

  /**
   * Fired after a (re)connect. `/api/event` is volatile and lossy by contract,
   * so consumers must re-sync state from REST endpoints when this fires.
   */
  readonly onResync = this.resyncEmitter.event;

  get state(): ConnectionState {
    if (this.client) return "connected";
    if (this.connecting) return "connecting";
    return this.lastError ? "error" : "connecting";
  }

  get baseUrl(): string | undefined {
    return this.activeBaseUrl;
  }

  /** Live connection endpoint plus its auth, for host-side bridges (PTY). */
  get endpoint(): { url: string; headers?: Record<string, string> } | undefined {
    const url = this.activeBaseUrl;
    if (!url) return undefined;
    return this.activeHeaders ? { url, headers: this.activeHeaders } : { url };
  }

  /** Human-readable failure from the most recent connect attempt. */
  get lastErrorDetail(): string | undefined {
    return this.lastError;
  }

  private lastError?: string;

  /** Current client; throws when not connected — callers must handle. */
  getClient(): OpenCodeClient {
    if (!this.client) throw new Error("OpenCode service is not connected.");
    return this.client;
  }

  /** (Re)establish the connection. Safe to call repeatedly; later calls win. */
  async connect(cli?: ResolvedCli, opts?: { force?: boolean }): Promise<OpenCodeClient> {
    const generation = ++this.generation;
    this.clearRetry();
    this.clearObserver();
    this.setConnecting();

    try {
      const { client, health } = await this.withTimeout(
        this.establish(cli, generation, opts?.force),
        this.attemptBudgetMs(),
      );
      if (generation !== this.generation) {
        // Superseded mid-flight: the attempt itself may have SUCCEEDED, so do
        // not log/record a failure — a newer connect() owns the outcome.
        this.log.debug("connect superseded by a newer attempt");
        return client;
      }
      this.client = client;
      this.lastError = undefined;
      this.retryCount = 0;
      this.connecting = false;
      this.daemonStart = undefined;
      this.clearObserver();
      this.emitter.fire("connected");
      this.log.info(
        `connected to ${this.activeBaseUrl} (service v${health.version}, pid ${health.pid})`,
      );
      this.startEventPump(client, generation);
      this.startWatchdog(generation);
      return client;
    } catch (error) {
      // Superseded attempts are not failures — a newer connect() owns the outcome.
      if (error instanceof SupersededError) {
        this.log.debug("connect superseded");
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log.error("connection failed", error);
      if (generation === this.generation) {
        this.client = undefined;
        this.connecting = false;
        // Surface an actionable hint for auth challenges — a local service
        // always requires basic auth, and explicit URLs may lack credentials.
        const authHint =
          /401|unauthorized|authentication/i.test(message) && !/basic auth/i.test(message)
            ? `${message}: the service requires basic auth; discovery supplies it automatically, or point opencode2.server.baseUrl at the exact registered URL.`
            : message;
        this.lastError = authHint;
        this.emitter.fire("error");
        this.scheduleRetry(generation, cli, opts?.force);
        // Keep looking on our own too: a service that appears later (started by
        // hand, by the CLI, or by the companion) must be noticed without a
        // button press. The observer never spawns.
        this.armObserver();
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  /** Discover/start the service and verify it with a health probe. */
  private async establish(
    cli: ResolvedCli | undefined,
    generation: number,
    force?: boolean,
  ): Promise<{
    client: OpenCodeClient;
    health: { version: string; pid: number };
  }> {
    const client = await this.createClient(cli, generation, force);
    if (generation !== this.generation) throw new SupersededError();
    const health = await this.probeStatus(client);
    if (generation !== this.generation) throw new SupersededError();
    return { client, health };
  }

  /**
   * Service identity for the connected server.
   *
   * `server.info()` is the 2.0.6 route (`GET /api/info`). A daemon older than
   * the client package answers `/api/status` (2.0.0 to 2.0.5) or `/api/health`
   * (pre-GA) instead, so fall back to a raw route-tolerant probe rather than
   * failing a connection the rest of the client handles fine.
   */
  private async probeStatus(client: OpenCodeClient): Promise<{ version: string; pid: number }> {
    try {
      const info = await client.server.info();
      return { version: info.version, pid: info.pid };
    } catch (error) {
      const url = this.activeBaseUrl;
      if (!url) throw error;
      const health: ServiceHealth | undefined = await httpServiceProbe(fetch)(
        url,
        this.activeHeaders,
      );
      if (!health?.version) throw error;
      this.log.debug(
        `server.info unavailable at ${url}; using ${health.route ?? "a raw probe"} (v${health.version})`,
      );
      return { version: health.version, pid: health.pid ?? 0 };
    }
  }

  /**
   * The outer bound for one attempt must not cut off the inner registration
   * window. When it did (35s outer against a 30s inner wait plus CLI
   * resolution, spawn and probe), the log said "connection timed out" instead of
   * why the service was late, and the retry started a competing daemon while the
   * first was still coming up.
   */
  private attemptBudgetMs(): number {
    return Math.max(this.connectTimeoutMs, this.registrationWaitMs + 20_000);
  }

  /** Reject if `p` does not settle within `ms`; never leaks the timer. */
  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    // Mark the loser handled so a late settle after the race wins can't
    // surface as an unhandled rejection (establish/health probes).
    p.then(
      () => undefined,
      () => undefined,
    );
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`connection timed out after ${ms}ms`)), ms);
      this.pendingTimers.add(timer);
    });
    return Promise.race([p, timeout]).finally(() => {
      clearTimeout(timer);
      this.pendingTimers.delete(timer);
    });
  }

  /** Auto-retry the connection while auto-start is enabled (backoff, capped). */
  private scheduleRetry(generation: number, cli: ResolvedCli | undefined, force?: boolean): void {
    if (generation !== this.generation || this.client) return;
    const autoStart = vscode.workspace
      .getConfiguration("opencode2")
      .get<boolean>("server.autoStart", false);
    if (!autoStart && !force) return;
    if (this.retryCount >= this.maxRetries) {
      this.log.warn("connection retries exhausted; run 'OpenCode: Restart Background Service'");
      return;
    }
    this.retryCount++;
    const delay = Math.min(this.retryBaseMs * 2 ** (this.retryCount - 1), 30_000);
    this.log.debug(`scheduling connection retry #${this.retryCount} in ${delay}ms`);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.retryTimer = undefined;
      if (generation !== this.generation || this.client) return;
      void this.connect(cli, force ? { force } : undefined).catch(() => {
        /* next retry scheduled by connect() on failure */
      });
    }, delay);
    this.retryTimer = timer;
    this.pendingTimers.add(timer);
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.pendingTimers.delete(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  /** Arm the disconnected discovery observer, unless one is already armed. */
  private armObserver(): void {
    if (this.client || this.observeTimer) return;
    const delay = nextObserveDelay(this.observeAttempt, this.observeBaseMs, this.observeMaxMs);
    this.log.debug(`discovery observer: next check in ${delay}ms`);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.observeTimer = undefined;
      void this.observeOnce();
    }, delay);
    this.observeTimer = timer;
    this.pendingTimers.add(timer);
  }

  private clearObserver(): void {
    this.observeAttempt = 0;
    if (this.observeTimer === undefined) return;
    clearTimeout(this.observeTimer);
    this.pendingTimers.delete(this.observeTimer);
    this.observeTimer = undefined;
  }

  /**
   * One quiet discovery check.
   *
   * Attaches on a hit and changes nothing on a miss: it never spawns, never
   * clears the error and never shows "connecting", so a service that is simply
   * not up yet cannot turn the gate into a spinner with no explanation.
   */
  private async observeOnce(): Promise<void> {
    const config = vscode.workspace.getConfiguration("opencode2");
    const gate = observerAllowed({
      connected: this.client !== undefined,
      connecting: this.connecting,
      retryScheduled: this.retryTimer !== undefined,
      startPending: startPending(this.daemonStart?.startedAt, Date.now(), this.registrationWaitMs),
      explicitUrl: config.get<string>("server.baseUrl", "").trim().length > 0,
    });
    if (!gate.allowed) {
      this.log.debug(`discovery observer: skipping (${gate.reason})`);
      // A retry or a start in flight owns the next move. A permanent condition
      // (a fixed baseUrl) would make re-arming a no-op loop, so only transient
      // reasons keep the observer alive.
      if (gate.transient) this.armObserver();
      return;
    }
    const endpoint = await this.discoverService();
    if (this.client) return;
    if (endpoint) {
      await this.attachDiscovered(endpoint);
      return;
    }
    this.observeAttempt++;
    this.armObserver();
  }

  /**
   * Attach to a discovered endpoint without going through `setConnecting()`.
   *
   * The normal path blanks the error and shows a spinner on every check, which
   * is the "stuck on Connecting" symptom when a service never appears. Here the
   * gate keeps its last reason until the connection is real.
   */
  private async attachDiscovered(endpoint: Endpoint): Promise<void> {
    const generation = ++this.generation;
    this.clearRetry();
    const client = this.makeFor(endpoint);
    try {
      const health = await this.probeStatus(client);
      if (generation !== this.generation) return;
      this.client = client;
      this.lastError = undefined;
      this.retryCount = 0;
      this.connecting = false;
      this.daemonStart = undefined;
      this.clearObserver();
      this.emitter.fire("connected");
      this.log.info(
        `connected to ${this.activeBaseUrl} (service v${health.version}, pid ${health.pid})`,
      );
      this.startEventPump(client, generation);
      this.startWatchdog(generation);
    } catch (error) {
      // Not answering yet, or a newer attempt took over. Keep waiting quietly.
      this.log.debug("attaching to a discovered service failed", error);
      this.observeAttempt++;
      this.armObserver();
    }
  }

  async restart(opts?: { force?: boolean }): Promise<void> {
    this.generation++; // invalidate in-flight connects
    this.client = undefined;
    this.activeBaseUrl = undefined;
    // A deliberate reconnect may start a fresh service: the daemon a previous
    // attempt started is either dead (watchdog) or being replaced.
    this.daemonStart = undefined;
    await this.connect(undefined, opts?.force ? { force: true } : undefined);
  }

  /**
   * Restart the shared background service for real.
   *
   * `restart()` alone only drops the client and reconnects, and in "own" mode
   * that reuses the healthy daemon already registered, so a freshly installed
   * CLI never takes effect. This stops the registered service first (the
   * library's documented stop, which also clears its terminals), waits for the
   * port to clear, then spawns the newly resolved binary and connects to it.
   *
   * Only "own" mode may do that. With `server.mode: discover` the user has said
   * the daemon is not ours to manage, and with an explicit `server.baseUrl` it
   * may not even be on this machine; stopping a service we do not own, and then
   * being unable to start a replacement, would leave them with nothing. Those
   * modes get a reconnect and `restarted: false`, so callers can say so.
   *
   * Anything running on the old daemon ends with it, so callers should check
   * for live sessions first (the CLI update does).
   */
  async restartDaemon(): Promise<{ restarted: boolean; detail?: string }> {
    const stopped = await this.stopDaemon();
    if (!stopped.stopped) {
      // Not ours to restart: reconnect, so the caller still ends up attached to
      // whatever service is out there, and report why nothing was restarted.
      await this.restart({ force: true });
      return { restarted: false, detail: stopped.detail };
    }
    // The old process needs a moment to release the port before the new binds.
    await sleep(750);
    // force: spawn even when server.autoStart is off, like the Restart command.
    await this.connect(undefined, { force: true });
    return { restarted: true };
  }

  /**
   * Stop the shared service this extension owns, without starting a
   * replacement.
   *
   * The CLI update needs the two halves separated: Windows locks a running
   * image, so npm can only replace `opencode.exe` while the service is down
   * (measured live 2026-09-17). Same ownership guard as `restartDaemon`, so a
   * service we do not own is never touched.
   */
  async stopDaemon(): Promise<{ stopped: boolean; detail?: string }> {
    const config = vscode.workspace.getConfiguration("opencode2");
    const explicitUrl = config.get<string>("server.baseUrl", "").trim();
    const serverMode = config.get<"own" | "discover">("server.mode", "own");
    if (explicitUrl.length > 0 || serverMode !== "own") {
      return {
        stopped: false,
        detail:
          explicitUrl.length > 0
            ? "a fixed server URL is configured"
            : "discovery mode leaves the service to someone else",
      };
    }
    this.generation++; // invalidate in-flight connects
    this.client = undefined;
    this.activeBaseUrl = undefined;
    this.daemonStart = undefined;
    // Stop observing: the service we are about to stop must not be reattached
    // between the stop and the replacement.
    this.clearObserver();
    const failures: string[] = [];
    for (const file of registrationFiles()) {
      try {
        await Service.stop({ file });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.debug(`stopping the service registered at ${file} failed`, error);
        failures.push(message);
      }
    }
    if (failures.length > 0) {
      return { stopped: false, detail: `could not stop the service: ${failures[0]}` };
    }
    return { stopped: true };
  }

  /**
   * Consume the SSE stream for as long as `client` is the active connection.
   * The stream is volatile: it ends on overflow/disconnect. We surface events
   * live, then reconnect with backoff and fire onResync so consumers can
   * refetch what they missed.
   */
  private startEventPump(client: OpenCodeClient, generation: number): void {
    const token = ++this.pumpToken;

    void (async () => {
      try {
        for await (const event of client.event.subscribe()) {
          if (token !== this.pumpToken || generation !== this.generation) return;
          this.eventEmitter.fire(event);
        }
        // Stream ended cleanly — treat like a drop and resync.
        throw new Error("event stream ended");
      } catch (error) {
        if (token !== this.pumpToken || generation !== this.generation) return;
        this.log.warn(
          `event stream dropped (${error instanceof Error ? error.message : String(error)}); resyncing`,
        );
        this.resyncEmitter.fire();
        this.scheduleReconnect(generation);
      }
    })();
  }

  private scheduleReconnect(generation: number): void {
    let attempt = 0;
    const reset = (): void => {
      attempt = 0;
    };
    const backoff = (): void => {
      if (generation !== this.generation || this.client === undefined) return; // superseded or disposed
      const delay = Math.min(1000 * 2 ** attempt++, 15_000);
      this.log.debug(`event pump retry #${attempt} in ${delay}ms`);
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        void this.runPumpLoop(generation, backoff, reset);
      }, delay);
      this.pendingTimers.add(timer);
    };
    backoff();
  }

  /** Keep only the event pump alive across drops (no full reconnect). */
  /**
   * Watch a connected daemon.
   *
   * The event pump re-subscribes against the client it was built from, so a
   * daemon that stops mid-session would otherwise leave the UI looking
   * connected while every retry talks to a dead socket. This notices, tells the
   * UI, and routes into the normal reconnect path - which reuses or respawns the
   * service according to `server.autoStart`, exactly like any other drop.
   */
  private startWatchdog(generation: number): void {
    this.stopWatchdog();
    this.watchdogFailures = 0;
    this.watchdogTimer = setInterval(() => {
      void (async () => {
        if (generation !== this.generation || !this.client) return;
        const alive = await this.daemonAnswers(this.client);
        if (generation !== this.generation) return;
        this.watchdogFailures = nextFailureCount(this.watchdogFailures, alive);
        if (alive) return;
        this.log.debug(`daemon watchdog: no answer (${this.watchdogFailures})`);
        if (!shouldRecoverAfterFailures(this.watchdogFailures)) return;
        this.watchdogFailures = 0;
        this.log.warn("daemon watchdog: the background service stopped answering; reconnecting");
        this.lastError = "The OpenCode background service stopped responding.";
        this.emitter.fire("error");
        // Bumps the generation, so the stale pump exits and a fresh connection
        // (and, with autoStart on, a fresh daemon) takes over.
        await this.restart().catch(() => undefined);
      })();
    }, WATCHDOG_INTERVAL_MS);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }

  /**
   * Does the connected daemon still answer? Uses the same routes as the connect
   * probe: `/api/info` on 2.0.6+, `/api/status` (2.0.0 to 2.0.5) or
   * `/api/health` (pre-GA) on older builds.
   */
  private async daemonAnswers(client: OpenCodeClient): Promise<boolean> {
    try {
      await this.withTimeout(client.server.info(), WATCHDOG_TIMEOUT_MS);
      return true;
    } catch {
      const url = this.activeBaseUrl;
      if (!url) return false;
      const health = await httpServiceProbe(fetch, WATCHDOG_TIMEOUT_MS)(url, this.activeHeaders);
      return health?.version !== undefined;
    }
  }

  private async runPumpLoop(
    generation: number,
    onFail: () => void,
    onLive?: () => void,
  ): Promise<void> {
    const client = this.client;
    if (!client || generation !== this.generation) return;
    try {
      const stream = client.event.subscribe()[Symbol.asyncIterator]();
      try {
        // Probe so a dead endpoint fails fast instead of hanging forever.
        let probeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const probe = (await Promise.race([
            stream.next(),
            new Promise<never>((_, reject) => {
              probeTimer = setTimeout(() => reject(new Error("subscribe probe timeout")), 10_000);
              this.pendingTimers.add(probeTimer);
            }),
          ])) as IteratorResult<OpenCodeEvent>;
          // The probe consumes the first event — deliver it instead of dropping.
          if (!probe.done && probe.value) this.eventEmitter.fire(probe.value);
        } finally {
          if (probeTimer) {
            clearTimeout(probeTimer);
            this.pendingTimers.delete(probeTimer);
          }
        }
        onLive?.();
        // The stream is live again: refetch what was missed while it was down.
        // `startEventPump` fires a resync at DROP time, when the daemon may still
        // be unreachable and every refetch fails; this path (the reconnect) never
        // fired one, so events lost in the gap were never repaired and an open
        // transcript stayed stale after any daemon restart.
        this.resyncEmitter.fire();
        for await (const event of { [Symbol.asyncIterator]: () => stream }) {
          if (generation !== this.generation) return;
          this.eventEmitter.fire(event);
        }
        throw new Error("event stream ended");
      } finally {
        // Release the daemon socket promptly on supersede/dispose or a failed probe.
        await stream.return?.().catch(() => undefined);
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.log.debug("pump loop failed", error);
      onFail();
    }
  }

  private async createClient(
    cli: ResolvedCli | undefined,
    generation: number,
    force?: boolean,
  ): Promise<OpenCodeClient> {
    const config = vscode.workspace.getConfiguration("opencode2");
    const explicitUrl = config.get<string>("server.baseUrl", "").trim();
    const serverMode = config.get<"own" | "discover">("server.mode", "own");

    // 1) Explicit server URL wins — no auth headers are injected for remote
    //    servers. Local services register with basic auth though, so when the
    //    explicit URL matches a local registration we reuse its credentials;
    //    otherwise every request 401s (a browser hitting the same URL shows
    //    the same username/password prompt).
    if (explicitUrl) {
      this.log.debug(`using explicit server url: ${explicitUrl}`);
      const headers = await this.headersForExplicit(explicitUrl);
      return this.track(
        headers
          ? OpenCode.make({ baseUrl: explicitUrl, headers })
          : OpenCode.make({ baseUrl: explicitUrl }),
        explicitUrl,
        headers,
      );
    }

    // 2) "discover" mode: find an already-registered healthy service.
    if (serverMode === "discover") {
      const discovered = await this.discoverService();
      if (discovered) {
        this.log.debug(`discovered registered service at ${discovered.url}`);
        return this.makeFor(discovered);
      }
      throw new Error(
        `No running OpenCode service found in discover mode. Start one with \`opencode serve\` or switch opencode2.server.mode to 'own'.${await this.unreachableSuffix()}`,
      );
    }

    // 3) "own" mode (default): reuse an existing healthy service before
    //    spawning a new one — every window reload would otherwise blind-spawn
    //    another detached service. `discoverService()` already health-checks a
    //    returned endpoint (library discover plus the route-tolerant adopt
    //    fallback), so a stale registration returns undefined and falls through.
    const existing = await this.discoverService();
    if (existing) {
      this.log.debug(`own mode found an already-registered service at ${existing.url}`);
      return this.makeFor(existing);
    }
    const autoStart = config.get<boolean>("server.autoStart", false);
    if (!autoStart && !force) {
      throw new Error(
        `No running OpenCode service found and opencode2.server.autoStart is disabled. Press 'Start opencode2' or enable opencode2.server.autoStart.${await this.unreachableSuffix()}`,
      );
    }
    let spawnCommand: string[];
    if (cli) {
      spawnCommand = spawnArgvHost(cli, "serve", "--service");
    } else {
      const resolved = await this.resolveCli();
      if (!resolved) {
        throw new Error(
          isFlatpak()
            ? "OpenCode CLI not found on the host system. Flatpak detected. Install the CLI on the host (not inside the sandbox): `npm install -g @opencode/cli`, or set opencode2.cliPath."
            : "OpenCode CLI not found for auto-start. Use the Install button in the sidebar, run 'OpenCode: Install CLI', or set opencode2.cliPath.",
        );
      }
      spawnCommand = spawnArgvHost(resolved, "serve", "--service");
    }
    // One start per registration window. A retry that lands inside the window
    // polls the daemon the first attempt started instead of adding another.
    const decision = decideStart({
      now: Date.now(),
      startedAt: this.daemonStart?.startedAt,
      windowMs: this.registrationWaitMs,
      forced: force === true,
    });
    if (decision.spawn) {
      if (this.daemonStart) {
        this.log.warn(
          `no registration within ${Math.round(this.registrationWaitMs / 1000)}s; starting another background service`,
        );
      }
      this.log.debug(`starting hidden background service: ${spawnCommand.join(" ")}`);
      await this.startHiddenService(spawnCommand);
      this.daemonStart = { startedAt: Date.now() };
    } else {
      this.log.debug(`not starting a background service: ${decision.reason}`);
    }
    const endpoint = await this.waitForDiscovery(generation);
    return this.makeFor(endpoint);
  }

  /**
   * The child environment for a spawned daemon: the process env plus the env the
   * CLI stores for its service (`opencode service set env NAME value`). Upstream
   * merges the config over the process env; without it a proxy or provider
   * variable set through the CLI was silently ignored by our daemon.
   */
  private async serviceChildEnv(): Promise<NodeJS.ProcessEnv> {
    try {
      const extra = await readServiceEnv(serviceConfigFiles(), (file) => readFile(file, "utf8"));
      if (extra) {
        // Never log values: this block holds API keys as well as proxies.
        this.log.debug(
          `service env: merging ${Object.keys(extra).length} key(s) from the CLI config`,
        );
      }
      return mergeServiceEnv(process.env, extra);
    } catch (error) {
      // A bad config must not block the daemon; the log carries the reason.
      this.log.error("service env: config read failed; spawning with process.env", error);
      return process.env;
    }
  }

  /** Spawn <cli> serve --service detached + hidden; resolves once spawned. */
  private async startHiddenService(spawnCommand: string[]): Promise<void> {
    const childEnv = await this.serviceChildEnv();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        const msg = stderr ? `${error.message}\n${stderr}` : error.message;
        const err = new Error(msg);
        (err as unknown as { cause?: unknown }).cause =
          (error as unknown as { cause?: unknown })?.cause ?? error;
        this.log.error("hidden service spawn failed", err);
        reject(err);
      };
      // Normalize shim spawns for true silent start: cmd.exe via /d /s /c
      // with quoted shim ensures CREATE_NO_WINDOW fully suppresses conhost
      // flash (plain /d /c without /s can still show a brief window on some
      // AV/Windows configs). Non-shim spawns (node/.exe) already hide cleanly.
      let spawnProg = spawnCommand[0]!;
      let spawnArgs = spawnCommand.slice(1);
      const isCmdShim =
        spawnProg.toLowerCase() === "cmd.exe" ||
        spawnProg.toLowerCase().endsWith("\\cmd.exe") ||
        spawnProg.toLowerCase().endsWith("/cmd.exe");
      if (isCmdShim && spawnArgs.length >= 3 && spawnArgs[0] === "/d" && spawnArgs[1] === "/c") {
        // Already handled in cli.ts describe, but normalize legacy /d /c to /d /s /c with quoted target
        const shimTarget = spawnArgs[2]!;
        const rest = spawnArgs.slice(3);
        const quotedTarget = shimTarget.startsWith('"') ? shimTarget : `"${shimTarget}"`;
        const cmdString = [quotedTarget, ...rest].join(" ");
        spawnArgs = ["/d", "/s", "/c", cmdString];
      }
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(spawnProg, spawnArgs, {
          detached: true,
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true, // CREATE_NO_WINDOW — suppresses the detached console window
          shell: false,
          windowsVerbatimArguments: false,
          env: childEnv,
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8").slice(-8000);
      });
      if (
        child.stderr &&
        typeof (child.stderr as unknown as { unref?: () => void }).unref === "function"
      ) {
        (child.stderr as unknown as { unref: () => void }).unref();
      }
      child.once("error", fail);
      child.once("close", (code, signal) => {
        if (!settled && code !== 0 && code !== null) {
          fail(
            new Error(
              `service process exited with code ${code}${signal ? ` signal ${signal}` : ""}`,
            ),
          );
        }
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        this.log.info(`background service spawned (pid ${child.pid}); waiting for registration`);
        resolve();
      });
      // The service is shared and intentionally outlives this extension host.
      child.unref();
    });
  }

  /** Poll discoverService() until a healthy registration appears. */
  private async waitForDiscovery(generation: number): Promise<Endpoint> {
    const deadline = Date.now() + this.registrationWaitMs;
    let delay = 400;
    while (Date.now() < deadline) {
      // A superseded attempt must stop polling: otherwise a reload or a manual
      // restart leaves this loop waiting out the whole window behind it.
      if (generation !== this.generation) throw new SupersededError();
      const endpoint = await this.discoverService();
      if (endpoint) {
        this.log.info(`background service registered at ${endpoint.url}`);
        return endpoint;
      }
      await sleep(delay);
      delay = Math.min(delay * 1.7, 2000);
    }
    throw new Error(
      `OpenCode service failed to register within ${Math.round(this.registrationWaitMs / 1000)}s of starting it.${await this.unreachableSuffix()} Check opencode2.cliPath and the Output channel.`,
    );
  }

  private makeFor(endpoint: Endpoint): OpenCodeClient {
    const headers = Service.headers(endpoint);
    return this.track(
      OpenCode.make({
        baseUrl: endpoint.url,
        headers,
      }),
      endpoint.url,
      headers,
    );
  }

  /**
   * Discover a healthy registered service across every plausible registration
   * file. The library default derives the path from XDG_STATE_HOME, which
   * Flatpak sandboxes redirect to the app-private dir while a HOST-spawned
   * service registers at the real ~/.local/state — so under Flatpak we probe
   * host-canonical locations first.
   */
  private async discoverService(): Promise<Endpoint | undefined> {
    for (const file of registrationFiles()) {
      const found = await Service.discover({ file }).catch((error: unknown) => {
        this.log.debug(`discover ${file} failed`, error);
        return undefined;
      });
      if (found) {
        this.log.debug(`discovered registered service via ${file}`);
        return found;
      }
    }
    // The library drops a registration whose generated route does not answer.
    // A daemon from another released generation answers a different one -
    // `/api/info` (2.0.6+), `/api/status` (2.0.0-2.0.5) or `/api/health`
    // (pre-GA) - so read the registration ourselves before deciding there is no
    // service at all.
    for (const file of registrationFiles()) {
      const text = await readFile(file, "utf8").catch(() => undefined);
      const adopted = await adoptRegisteredService(text, httpServiceProbe(fetch));
      if (adopted) {
        this.log.debug(`adopted registered service via ${file}: ${describeCompat(adopted)}`);
        return {
          url: adopted.url,
          auth: adopted.password
            ? { type: "basic", username: "opencode", password: adopted.password }
            : undefined,
        };
      }
    }
    // Flatpak hides the real `~/.local/state` behind a tmpfs, so a daemon
    // started outside the sandbox is invisible to both passes above while it is
    // running perfectly well. The host can read its own file, and we already
    // trust `flatpak-spawn --host` for spawning.
    const hosted = await this.hostDiscoveredService();
    if (hosted) return hosted;
    return undefined;
  }

  /**
   * Run one command on the HOST, escaping the Flatpak sandbox.
   *
   * Bounded and never rejecting: every caller treats "could not ask the host"
   * the same as "nothing there", so a host without `ps`, or a sandbox without
   * the Flatpak portal, must not break a connection attempt.
   */
  private readonly runOnHost: HostRun = (args) => {
    return new Promise((resolve) => {
      const argv = flatpakHost(args);
      const program = argv[0];
      if (!program) {
        resolve({ ok: false, stdout: "" });
        return;
      }
      execFile(
        program,
        argv.slice(1),
        { timeout: 5_000, windowsHide: true, maxBuffer: 1 << 20 },
        (error, stdout) => {
          resolve({ ok: !error, stdout: typeof stdout === "string" ? stdout : "" });
        },
      );
    });
  };

  /**
   * A service registered on the HOST, which the sandbox could not read itself
   * (see `hostService.ts`). Same adoption rule as the local pass, so a daemon
   * from any released generation and its basic auth both come through.
   */
  private async hostDiscoveredService(): Promise<Endpoint | undefined> {
    if (!isFlatpak()) return undefined;
    const found = await readHostRegistration(registrationFiles(), this.runOnHost);
    if (!found) return undefined;
    const adopted = await adoptRegisteredService(found.text, httpServiceProbe(fetch));
    if (!adopted) {
      this.log.debug(`the host registration at ${found.file} answers no known route`);
      return undefined;
    }
    this.log.info(
      `adopted the host-registered service via ${found.file}: ${describeCompat(adopted)}`,
    );
    return {
      url: adopted.url,
      auth: adopted.password
        ? { type: "basic", username: "opencode", password: adopted.password }
        : undefined,
    };
  }

  /**
   * Appended when discovery found nothing: says whether the host can see a
   * service we could not reach.
   *
   * "No running OpenCode service" is a claim this extension could not back up
   * inside a sandbox. Measured on Flatpak: the daemon was running, registered
   * and healthy, and the message sent the user to start a second one.
   */
  private async unreachableSuffix(): Promise<string> {
    // Outside a sandbox the registration file is readable, so local discovery
    // already answered this question; running a process list there would only
    // add noise (and `ps` does not exist on Windows).
    if (!isFlatpak()) return "";
    const processes = await findHostServiceProcesses(this.runOnHost);
    if (processes.length === 0) return "";
    const appId = process.env.FLATPAK_ID ?? "your flatpak app id";
    return ` A service IS running outside the sandbox (${processes[0]}), but its registration is not readable from inside it. Run: ${filesystemOverrideCommand(appId, hostStateDir())}`;
  }

  /**
   * Auth headers for an explicit `server.baseUrl`. Only loopback URLs are
   * candidates: if a local registration exists for the same endpoint, its
   * basic-auth credentials are reused. Remote URLs stay credential-free.
   */
  private async headersForExplicit(url: string): Promise<Record<string, string> | undefined> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    const host = parsed.hostname;
    // WHATWG URL keeps brackets on IPv6 literals (`[::1]`), and Windows may
    // surface IPv4-mapped `::ffff:127.0.0.1` — normalize both before matching.
    const bare =
      host.startsWith("[") && host.endsWith("]")
        ? host.slice(1, -1).toLowerCase()
        : host.toLowerCase();
    const loopback =
      bare === "localhost" || bare === "127.0.0.1" || bare === "::1" || bare === "::ffff:127.0.0.1";
    if (!loopback) return undefined;
    const discovered = await this.discoverService();
    if (!discovered?.auth) return undefined;
    if (!sameServiceUrl(discovered.url, url)) return undefined;
    this.log.debug(
      `explicit url matches local registration at ${discovered.url}; attaching its auth`,
    );
    return Service.headers(discovered);
  }

  private track(
    client: OpenCodeClient,
    url: string,
    headers?: Record<string, string>,
  ): OpenCodeClient {
    this.activeBaseUrl = url;
    // Always replace (and clear) the active headers together with the client,
    // so a hand-rolled request or raw probe never carries one host's password
    // to another.
    this.activeHeaders = headers;
    return client;
  }

  private setConnecting(): void {
    this.stopWatchdog();
    this.client = undefined;
    // `lastError` is deliberately kept: the gate renders it as the detail line
    // while an attempt runs, so a slow start says why it is slow instead of
    // showing a bare spinner. `connecting` decides the state, not `lastError`.
    this.connecting = true;
    this.emitter.fire("connecting");
  }

  dispose(): void {
    this.generation++;
    this.pumpToken++;
    this.stopWatchdog();
    this.clearObserver();
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.emitter.dispose();
    this.eventEmitter.dispose();
    this.resyncEmitter.dispose();
  }
}
