/**
 * Spawns and supervises the detached companion host process (`dist/companion.js`).
 *
 * Global mode (`opencode2.server.listenGlobal`) runs the companion server in a
 * separate, detached node process instead of inside the extension host, so the
 * URL keeps answering after every VS Code window closes. This is the same
 * spawn discipline as the daemon (`./controller.startHiddenService`):
 * `detached: true` + `windowsHide: true`, never `Service.ensure()`.
 *
 * Two rules matter for correctness:
 *  - The setting is the single source of truth. Turning `listenGlobal` (or
 *    `listenEnabled`) off must STOP the detached host, never orphan it — an
 *    orphaned listener would be invisible except in Task Manager.
 *  - Other windows may already host the companion. Adoption is silent: probe
 *    `/opencode2/health` first and reuse instead of double-spawning.
 */

import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { ResolvedCli } from "./cli";
import { buildHostArgs, hostEnv } from "./companionAutostart";
import type { Log } from "./log";
import type { ListenConfig } from "./listenConfig";
import { isCompanionServing, probeCompanionHealthDetailed } from "./companionCore";
import {
  COMPANION_STOP_FILE,
  hostConfigFingerprint,
  isDetachedHost,
  isProcessAlive,
  shouldReplaceHost,
  signalableHostPid,
} from "./companionSettings";
import { readListenConfig, readListenGlobal } from "./extensionServer";
import { acquireStartLock } from "./companionStartLock";
import { isFlatpak } from "./flatpak";
import { sleep } from "./asyncUtil";

/**
 * How long a detached host must have been up before a missing runtime file is
 * treated as "stale, replace it" rather than "a peer window is mid-spawn".
 * The host writes its runtime file immediately after binding, so the window is
 * tiny; the grace only guards the overlap.
 */
const SETTLE_MS = 5_000;

/** The host's runtime file (`companion.json`), as far as we trust it. */
interface CompanionRuntime {
  pid?: number;
  /** `waiting` while a configured mesh/VPN bind address is still missing. */
  state?: string;
  version?: string;
  /** Absolute path of the bundle the host launched from, when it reported one. */
  script?: string;
  /** Fingerprint of the launch config the host was started with. */
  config?: string;
  waitingFor?: string;
  /** Bind + port the host actually took, used to match a recorded pid to a port. */
  bind?: string;
  port?: number;
}

/**
 * What a stop attempt achieved, so the caller can report it instead of assuming.
 *
 * `stopped: false` is a real answer: something holds the port that this window
 * cannot stop (another extension host, or a companion from a different app or
 * profile that our credential cannot authenticate to).
 */
export interface StopOutcome {
  stopped: boolean;
  /** Short, user-facing reason: "stop marker", "pid 1234", or what blocked it. */
  detail: string;
}

export interface CompanionHostStatus {
  /** True when a companion answers on the configured port. */
  running: boolean;
  /** True when this window owns the detached process. */
  owned: boolean;
  /** True when a companion is running but another window/process owns it. */
  external: boolean;
  /** True when a *detached host* serves the port (evidence: runtime file pid). */
  detached: boolean;
  /** True when an in-process listener serves the port — i.e. no tray icon. */
  inProcess: boolean;
  /** True when that in-process listener belongs to this window. */
  selfInProcess: boolean;
  /**
   * Status of the health probe: `undefined` when nothing answered, `401` when
   * the gate rejected us, `404` on a build without the route.
   */
  healthStatus?: number; /**
   * True when something serves the port that this window cannot name. The panel
   * must say this instead of "another window", which claimed knowledge we do
   * not have and hid the fact that Stop could not work.
   */
  ownerUnidentified?: boolean;
  /** Pid this profile's runtime file records for the port, when it is alive. */
  recordedPid?: number;
  /** True when the detached host created its tray icon (`false`: no tray here). */
  tray?: boolean;
  /** Why a stop or a spawn could not happen, when that is the honest answer. */
  blockedBy?: string;
  /** Outcome of the most recent stop attempt (absent when none was made). */
  lastStop?: StopOutcome;
  /** Build answering on the port (undefined while starting or on old hosts). */
  hostVersion?: string;
  /** Configured bind address that is not on this machine yet (mesh/VPN down). */
  waitingFor?: string;
  global: boolean;
  pid?: number;
  startedAt?: number;
  bind: string;
  port: number;
  dialUrls: Array<{ url: string; address: string; label: string; kind?: "local" | "tunnel" }>;
  dialReachable: boolean;
  /** Additive: the public tunnel's live state (the setting mirror is separate). */
  tunnel?: { state: string; url?: string; error?: string };
}

/**
 * Owns the lifetime of the detached companion host for THIS window.
 *
 * A window only ever kills a process it spawned itself (`child`); a host
 * adopted from another window is left alone, so closing one window cannot take
 * down a companion another window is still using.
 */
export class CompanionHostSupervisor implements vscode.Disposable {
  private child?: ReturnType<typeof spawn>;
  private spawnedPid?: number;
  /** Launch-config fingerprint of the host this window spawned, if any. */
  private spawnedConfig?: string;
  /** Outcome of the most recent stop attempt, for the panel and the command. */
  private lastStop?: StopOutcome;
  /** Tail of the reconcile queue, so two callers cannot both decide to spawn. */
  private reconcileChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly log: Log,
    private readonly context: vscode.ExtensionContext,
    private readonly resolveCli: () => Promise<ResolvedCli | undefined>,
  ) {}

  /** Directory holding the host log + runtime status file. */
  private get runtimeDir(): string {
    return this.context.globalStorageUri.fsPath;
  }

  private get scriptPath(): string {
    return path.join(this.context.extensionUri.fsPath, "dist", "companion.js");
  }

  /** True when this process is still alive and was started by this window. */
  private get childAlive(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  /**
   * Reconcile the detached host with the current settings. Safe to call
   * repeatedly (config changes, activation, RPC) — it converges to the desired
   * state instead of blindly spawning.
   *
   * Calls are QUEUED, not coalesced: `restart()` stops the host and then calls
   * this, and coalescing into an in-flight reconcile would hand back the
   * decision taken before the stop. Queueing keeps each caller's view ordered
   * while still allowing only one spawn decision at a time.
   */
  sync(): Promise<void> {
    const run = this.reconcileChain.then(() => this.reconcile());
    this.reconcileChain = run.catch(() => undefined);
    return run;
  }

  private async reconcile(): Promise<void> {
    const cfg = readListenConfig();
    const wantGlobal = cfg.enabled && readListenGlobal();
    // Fingerprint of what a host launched right now would bake in. A running
    // host never re-reads its argv, so drift here means "replace it".
    const config = hostConfigFingerprint(cfg);

    if (!wantGlobal) {
      // Off means OFF: stop the host we own, and ask any host we did NOT spawn
      // (a previous window's, or the login item's) to stop via the marker file —
      // the host watches for it and shuts itself down cleanly. Without this an
      // adopted host would survive with global mode off, i.e. a listener only
      // Task Manager knows about. A window's own in-process server is left alone
      // (it is not a detached process; the settings decide that path).
      if (this.childAlive) await this.stopOwned();
      else {
        const outcome = await this.requestStop(cfg);
        if (!outcome.stopped) {
          // Say so in the log; the panel renders the same fact for the user.
          this.log.error(`companion host: could not stop the companion (${outcome.detail})`);
        }
      }
      return;
    }

    // Adopt only a *verified, current* detached host (one left by a previous
    // VS Code run, or by the login item). Adopting an in-process listener is how
    // background mode silently degrades into "no tray icon": the host is never
    // spawned and the panel reports the port as someone else's.
    //
    // A host THIS window owns is restarted when its launch config drifted: it
    // read the config once at spawn and never re-reads it, so a tunnel or bind
    // change must respawn it or the setting would silently do nothing.
    if (this.childAlive) {
      if (this.spawnedConfig === config) return;
      this.log.info("companion host: settings changed; restarting the background companion");
      await this.stopOwned();
      await this.waitForPortFree(cfg);
      await this.spawnHost(cfg);
      return;
    }

    const runtime = this.readRuntime();
    // A host that is alive but still waiting for its mesh/VPN address will own
    // the port the moment the tunnel appears — spawning a second one would only
    // race it later.
    if (
      runtime?.state === "waiting" &&
      isProcessAlive(runtime.pid) &&
      !shouldReplaceHost(
        { version: runtime.version, script: runtime.script, config: runtime.config },
        { version: this.extensionVersion, script: this.scriptPath, config },
      )
    ) {
      this.log.debug(
        `companion host: existing host is waiting for ${runtime.waitingFor ?? cfg.hostname}`,
      );
      return;
    }

    const host = await this.detachedHostState(cfg);
    if (host.detached) {
      const replaces = shouldReplaceHost(
        { version: host.version, script: host.script, config: host.config },
        { version: this.extensionVersion, script: this.scriptPath, config },
      );
      if (!replaces) {
        // Version and script say nothing is stale. If the launch config is also
        // readable, keep the host. If it is gone (a sibling host's shutdown
        // cleared the runtime file), version equality alone would let a stale
        // bind/port/password/tunnel serve forever, so replace once the host has
        // clearly settled; the short grace avoids racing a peer window that has
        // bound the port but not yet written its file.
        if (host.config) return;
        const startedAt = host.startedAt ?? 0;
        if (startedAt === 0 || Date.now() - startedAt <= SETTLE_MS) {
          this.log.debug("companion host: detached host has no runtime file yet; deferring");
          return;
        }
      }
      // Nothing replaces a detached host on its own, so an update would leave
      // the old build serving forever — and any fix invisible to the users who
      // never open VS Code.
      const from = host.version ?? "unknown version";
      this.log.info(
        `companion host: replacing background companion ${from} with ${this.extensionVersion}`,
      );
      await this.requestStop(cfg);
      await this.waitForPortFree(cfg);
    } else if (await isCompanionServing(cfg)) {
      // Something holds the port that is NOT a verifiable detached host: this
      // window's own listener, another window's, a companion from a different
      // app or profile, or one whose baked credential no longer matches ours.
      //
      // Taking over another window's listener would race it, so that case is
      // reported rather than fought. But a companion THIS profile started and can
      // no longer authenticate to (changing the password is enough, because a
      // host reads its argv once) used to hold the port forever: `sync` refused
      // to replace it and `stop` refused to signal it, so background mode could
      // never be turned off again (seen live 2026-10-14 from VSCodium on Linux,
      // where there is often no tray icon either). When the runtime file names a
      // live pid for this port, that host is ours to stop.
      const recordedPid = this.recordedHostPid(cfg);
      if (!recordedPid) {
        this.log.info(
          "companion host: port held by a companion this window cannot identify; not spawning",
        );
        return;
      }
      this.log.info(
        `companion host: port held by our own unidentifiable host (pid ${recordedPid}); replacing it`,
      );
      const outcome = await this.requestStop(cfg);
      if (!outcome.stopped) {
        this.log.error(`companion host: could not replace the running host (${outcome.detail})`);
        return;
      }
      await this.waitForPortFree(cfg);
    }

    await this.spawnHost(cfg);
  }

  /** Version of the extension that is running this window. */
  private get extensionVersion(): string | undefined {
    const pkg = this.context.extension.packageJSON as { version?: unknown } | undefined;
    return typeof pkg?.version === "string" ? pkg.version : undefined;
  }

  /** The host's runtime file, defensively parsed. */
  private readRuntime(): CompanionRuntime | undefined {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(this.runtimeDir, "companion.json"), "utf8"),
      );
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const r = parsed as Record<string, unknown>;
      return {
        pid: typeof r.pid === "number" ? r.pid : undefined,
        state: typeof r.state === "string" ? r.state : undefined,
        version: typeof r.version === "string" ? r.version : undefined,
        script: typeof r.script === "string" ? r.script : undefined,
        config: typeof r.config === "string" ? r.config : undefined,
        waitingFor: typeof r.waitingFor === "string" ? r.waitingFor : undefined,
        bind: typeof r.bind === "string" ? r.bind : undefined,
        port: typeof r.port === "number" ? r.port : undefined,
      };
    } catch {
      return undefined;
    }
  }

  /** A live detached host (not an in-process listener), and which build it is. */
  private async detachedHostState(cfg: ListenConfig): Promise<{
    detached: boolean;
    version?: string;
    script?: string;
    config?: string;
    startedAt?: number;
  }> {
    const health = await probeCompanionHealthDetailed(cfg).then((probe) => probe.health);
    const runtime = this.readRuntime();
    return {
      detached: isDetachedHost({
        healthPid: health?.pid,
        runtimePid: runtime?.pid,
        runtimeAlive: isProcessAlive(health?.pid),
        healthVersion: health?.version ?? undefined,
      }),
      version: health?.version ?? undefined,
      // The runtime file is the host's own record of what it launched from, so
      // it is the authoritative identity even when health is unreachable.
      script: runtime?.script,
      config: runtime?.config,
      startedAt: health?.startedAt ?? undefined,
    };
  }

  /** Wait (bounded) for a replaced host to release the port. */
  private async waitForPortFree(cfg: ListenConfig, attempts = 40): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      await sleep(250);
      if (!(await isCompanionServing(cfg))) return true;
    }
    this.log.error("companion host: the old host did not release the port");
    return false;
  }

  /**
   * The pid this profile's runtime file records for the configured port, when
   * that process is still alive and is not us.
   *
   * This is the ONLY pid we will ever signal: it comes from a host's own
   * `companion.json`, never from a guess, and it must agree on the port so a
   * stale record from another bind cannot make us kill an unrelated process.
   */
  private recordedHostPid(cfg: ListenConfig): number | undefined {
    return signalableHostPid(this.readRuntime(), cfg.port);
  }

  private writeStopMarker(): void {
    try {
      fs.mkdirSync(this.runtimeDir, { recursive: true });
      fs.writeFileSync(path.join(this.runtimeDir, COMPANION_STOP_FILE), "stop", "utf8");
    } catch (error) {
      this.log.error("companion host: could not write the stop marker", error);
    }
  }

  /** Remove a marker nothing consumed, so it cannot linger as a mystery file. */
  private clearStopMarker(): void {
    try {
      fs.rmSync(path.join(this.runtimeDir, COMPANION_STOP_FILE), { force: true });
    } catch {
      /* nothing to clear */
    }
  }

  /**
   * Ask a companion this window does not own to stop, and report what happened.
   *
   * The marker is written unconditionally. Gating it on a successful
   * authenticated `/opencode2/health` (a 200) meant that a 401 - a host whose
   * baked password no longer matches the setting, or a companion belonging to a
   * different app or profile - turned Stop into a silent no-op while the panel
   * explained it as "running in another window". Two fallbacks close that hole:
   * the marker first (the host watches for it and shuts down cleanly), then a
   * SIGTERM to the pid this profile's runtime file recorded for this port. A
   * process we cannot name is never killed; the outcome says so instead.
   */
  private async requestStop(cfg: ListenConfig): Promise<StopOutcome> {
    const outcome = await this.attemptStop(cfg);
    // Remembered so the panel and the stop command can report the real reason
    // instead of a silent no-op.
    this.lastStop = outcome;
    return outcome;
  }

  private async attemptStop(cfg: ListenConfig): Promise<StopOutcome> {
    const probe = await probeCompanionHealthDetailed(cfg);
    const serving = probe.status !== undefined || (await isCompanionServing(cfg));
    if (!serving) {
      // A host waiting for a missing mesh/VPN bind address does not answer HTTP
      // yet, but the runtime file names its live pid for this port. It still
      // owns the setting, so stop it with the same marker/signal rules.
      const waitingPid = this.recordedHostPid(cfg);
      if (!waitingPid) {
        this.clearStopMarker();
        return { stopped: true, detail: "nothing was listening" };
      }
      this.writeStopMarker();
      this.log.info(
        `companion host: asked waiting host pid ${waitingPid} to stop (stop marker)`,
      );
      for (let attempt = 0; attempt < 24; attempt += 1) {
        await sleep(250);
        if (!isProcessAlive(waitingPid)) return { stopped: true, detail: "stop marker" };
      }
      try {
        process.kill(waitingPid, "SIGTERM");
      } catch (error) {
        this.log.error(`companion host: could not signal waiting pid ${waitingPid}`, error);
      }
      for (let attempt = 0; attempt < 24; attempt += 1) {
        await sleep(250);
        if (!isProcessAlive(waitingPid)) return { stopped: true, detail: `pid ${waitingPid}` };
      }
      this.clearStopMarker();
      return {
        stopped: false,
        detail: `pid ${waitingPid} is still waiting to bind port ${cfg.port}`,
      };
    }

    // 1. The documented channel: a detached host watches for this file.
    this.writeStopMarker();
    this.log.info("companion host: asked the running companion to stop (stop marker)");
    if (await this.waitForPortFree(cfg, 24)) {
      return { stopped: true, detail: "stop marker" };
    }

    // 2. A host that never saw the marker (an old build, or a full filesystem):
    //    signal the pid its own runtime file recorded for this port.
    const pid = this.recordedHostPid(cfg);
    if (pid) {
      this.log.info(`companion host: stop marker ignored; signalling recorded pid ${pid}`);
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        this.log.error(`companion host: could not signal pid ${pid}`, error);
      }
      if (await this.waitForPortFree(cfg, 24)) {
        return { stopped: true, detail: `pid ${pid}` };
      }
    }

    this.clearStopMarker();
    const owner = probe.health?.pid ?? pid;
    const detail = owner
      ? `pid ${owner} still holds port ${cfg.port}`
      : probe.status === 401
        ? `port ${cfg.port} is held by a companion this window cannot authenticate to`
        : probe.status
          ? `port ${cfg.port} is held by another process (HTTP ${probe.status})`
          : `port ${cfg.port} is still in use`;
    return { stopped: false, detail };
  }

  private async stopOwned(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.spawnedPid = undefined;
    this.spawnedConfig = undefined;
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    this.log.info("companion host: stopped detached process");
  }

  /**
   * Spawn the detached host and wait (bounded) until it answers, so callers
   * can report a real URL instead of "it's probably starting".
   */
  private async spawnHost(cfg: ListenConfig): Promise<void> {
    if (!fs.existsSync(this.scriptPath)) {
      const msg = `Companion host bundle missing at ${this.scriptPath}. Run 'npm run build'.`;
      this.log.error(msg);
      void vscode.window.showErrorMessage(msg);
      return;
    }
    if (isFlatpak()) {
      // Inside a Flatpak sandbox `process.execPath` is the sandbox's own electron
      // binary, which does not exist on the host, so a `flatpak-spawn --host`
      // escape would need a node runtime on the host that we cannot prove is
      // there. Spawning inside the sandbox instead leaves a listener whose
      // lifetime is tied to a namespace the user cannot see or manage — exactly
      // the invisible orphan this design refuses to ship. Report it instead of
      // pretending: in-process mode still works, it just stops with VS Code.
      const msg =
        "Background companion mode is not available inside a Flatpak sandbox. Turn off 'Keep the companion running in the background' and use the in-process companion, which stops with VS Code.";
      this.log.error(msg);
      void vscode.window.showErrorMessage(msg);
      return;
    }
    const cli = await this.resolveCli().catch(() => undefined);
    // Shared with the start-at-login payload (`./companionAutostart`) so the
    // live spawn and the login entry can never drift apart.
    const args = [
      this.scriptPath,
      ...buildHostArgs(cfg, cli, path.join(this.runtimeDir, "settings.json")),
    ];

    // A reconcile that found the port free does not prove a host is not about to
    // bind: another window (or the login item) may be inside its own spawn right
    // now. The lock makes that exclusive, so the losers skip instead of starting
    // a duplicate that would only adopt the winner's port and add a second tray.
    const lock = acquireStartLock(this.runtimeDir, process.pid, Date.now());
    if (!lock.acquired) {
      this.log.debug(
        `companion host: another window is starting it${
          lock.holder ? ` (pid ${lock.holder})` : ""
        }; not spawning`,
      );
      return;
    }
    try {
      await this.launchHost(cfg, args);
    } finally {
      lock.release();
    }
  }

  /** Spawn the detached process and wait (bounded) until it answers. */
  private async launchHost(cfg: ListenConfig, args: string[]): Promise<void> {
    try {
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          // The credential rides the environment, never argv (see hostEnv).
          ...hostEnv(cfg),
          // ELECTRON_RUN_AS_NODE makes the VS Code-bundled electron binary
          // behave as plain node, which is what `process.execPath` points at
          // inside the extension host. Without it the spawn dies instantly.
          ELECTRON_RUN_AS_NODE: "1",
          // The host resolves the packaged tray icon from here.
          OC2_EXTENSION_ROOT: this.context.extensionUri.fsPath,
          // `systray` is external to the bundle and lives in the extension's
          // node_modules; a detached process does not inherit our resolution
          // paths, so point node at them explicitly.
          NODE_PATH: path.join(this.context.extensionUri.fsPath, "node_modules"),
        },
      });
      child.once("error", (err) => {
        this.log.error("companion host spawn failed", err);
        // A failed spawn never produces an exit event we can rely on; clear
        // the handle so the next sync retries instead of believing it is alive.
        if (this.child === child) {
          this.child = undefined;
          this.spawnedPid = undefined;
          this.spawnedConfig = undefined;
        }
      });
      child.unref();
      this.child = child;
      this.spawnedPid = child.pid;
      this.spawnedConfig = hostConfigFingerprint(cfg);
      this.log.info(`companion host: spawned detached pid ${child.pid ?? "?"}`);
    } catch (error) {
      this.log.error("companion host spawn threw", error);
      void vscode.window.showErrorMessage(
        `Could not start the background companion: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    // Bounded readiness wait — the host must bind before we claim success.
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(250);
      if (await isCompanionServing(cfg)) {
        this.log.info("companion host: ready");
        return;
      }
      if (!this.childAlive) break;
    }
    this.log.error("companion host did not become ready; check companion.log in global storage");
  }

  /** Current status for the webview/tray: running, who owns it, where to dial. */
  async status(): Promise<CompanionHostStatus> {
    const cfg = readListenConfig();
    const probe = await probeCompanionHealthDetailed(cfg);
    const health = probe.health;
    const dialUrls = health?.dialUrls ?? [];
    const serving = !!health?.ok || (await isCompanionServing(cfg));
    const runtime = this.readRuntime();
    const detached =
      !!health?.ok &&
      isDetachedHost({
        healthPid: health.pid,
        runtimePid: runtime?.pid,
        runtimeAlive: isProcessAlive(health?.pid),
        healthVersion: health?.version ?? undefined,
      });
    const selfInProcess = serving && !detached && !!health?.pid && health.pid === process.pid;
    const recordedPid =
      serving && !detached && !selfInProcess ? this.recordedHostPid(cfg) : undefined;
    // "Another window" is a claim about WHO holds the port. Only a 200 that
    // names a live pid we do not own proves it (an in-process listener reports
    // no build version, which is how `isDetachedHost` separates the two). Every
    // other case - 401, 404, nothing answered - is a companion we cannot
    // identify, and saying so is what makes Stop's behaviour explainable.
    const ownerUnidentified = serving && !detached && !selfInProcess && health?.ok !== true;
    return {
      running: !!health?.ok || serving,
      owned: this.childAlive,
      external: serving && !this.childAlive,
      // In-process means "serving, but not by a detached host" — the state the
      // UI must call out, because it has no tray icon.
      detached,
      inProcess: serving && !detached,
      selfInProcess,
      ...(probe.status !== undefined ? { healthStatus: probe.status } : {}),
      ...(ownerUnidentified ? { ownerUnidentified: true } : {}),
      ...(recordedPid !== undefined ? { recordedPid } : {}),
      ...(health?.tray !== undefined ? { tray: health.tray } : {}),
      ...(this.lastStop ? { lastStop: this.lastStop } : {}),
      ...(readListenGlobal() && isFlatpak()
        ? {
            blockedBy:
              "Background mode cannot run inside a Flatpak sandbox: the detached host needs a node runtime on the host.",
          }
        : {}),
      global: readListenGlobal(),
      pid: health?.pid ?? this.spawnedPid,
      startedAt: health?.startedAt ?? undefined,
      hostVersion: health?.version ?? runtime?.version,
      // A host that is alive but cannot bind yet (mesh/VPN not up): saying so is
      // the difference between "waiting" and "broken" for the user.
      waitingFor: health
        ? undefined
        : runtime?.state === "waiting"
          ? runtime.waitingFor
          : undefined,
      bind: cfg.hostname,
      port: cfg.port,
      dialUrls,
      dialReachable: health?.dialReachable ?? false,
      ...(health?.tunnel ? { tunnel: health.tunnel } : {}),
    };
  }

  /**
   * Ensure the host is running with the CURRENT settings (a bind/password
   * change needs a restart). Used by `companion.restart`.
   *
   * An adopted host is stopped too: this is an explicit user action, and
   * restarting only a process this window owns made the button a no-op for
   * exactly the host the user wanted restarted.
   */
  async restart(): Promise<void> {
    await this.stopOwned();
    if (!this.childAlive) {
      const cfg = readListenConfig();
      const outcome = await this.requestStop(cfg);
      if (!outcome.stopped) {
        // sync() below will find the port still held and report it; this line
        // names the reason in the log.
        this.log.error(
          `companion host: restart could not stop the running host (${outcome.detail})`,
        );
      }
      await this.waitForPortFree(cfg);
    }
    await this.sync();
  }

  dispose(): void {
    // The detached host is intentionally NOT killed on dispose: global mode
    // exists precisely to outlive VS Code. Turning the setting off is the
    // supported way to stop it (see `sync`).
    this.child = undefined;
  }
}
