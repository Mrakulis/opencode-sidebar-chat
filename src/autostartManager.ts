/**
 * Owns the start-at-login artifacts for this user.
 *
 * Mirrors the shape of `CompanionHostSupervisor`: one idempotent `sync()` that
 * converges the OS state to the setting, called from activation, from the
 * config listener and after every RPC that writes a listen/autostart setting.
 * Nothing here ever starts or stops a running companion — the login entry only
 * decides what happens at the *next* login.
 *
 * The VS Code setting is the user's intent; the payload file written here is
 * the artifact truth the login entry executes (see `./companionAutostart` for
 * the reconciliation rule that lets the tray flip the payload on its own).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ResolvedCli } from "./cli";
import {
  AUTOSTART_SCHEMA,
  autostartActions,
  autostartEntryRef,
  autostartPaths,
  autostartStatus,
  autostartSupport,
  buildHostArgs,
  createRegistration,
  hostEnv,
  planAutostart,
  readAutostartAttempt,
  readPayload,
  removeAutostartArtifacts,
  renderWindowsShim,
  resolveAutostartIntent,
  setPayloadEnabled,
  writePayload,
  type AutostartAction,
  type AutostartEnv,
  type AutostartLaunch,
  type AutostartPaths,
  type AutostartPayload,
  type AutostartRegistration,
  type AutostartStatus,
  type AutostartSupport,
} from "./companionAutostart";
import { readListenConfig, readListenGlobal } from "./extensionServer";
import { isFlatpak } from "./flatpak";
import type { Log } from "./log";

/** Global-state key holding the last observed *setting* change timestamp. */
const LAST_SEEN_KEY = "companion.autostart.lastSeen";

export class AutostartManager {
  private readonly env: AutostartEnv;
  private readonly registration: AutostartRegistration;
  private readonly paths: AutostartPaths;

  constructor(
    private readonly log: Log,
    private readonly context: vscode.ExtensionContext,
    private readonly resolveCli: () => Promise<ResolvedCli | undefined>,
  ) {
    this.env = {
      platform: process.platform,
      home: os.homedir(),
      flatpak: isFlatpak(),
      remote: vscode.env.remoteName !== undefined,
    };
    this.registration = createRegistration(this.env);
    this.paths = autostartPaths();
  }

  /** Capability gate for the UI (remote windows, Flatpak sandboxes). */
  support(): AutostartSupport {
    return autostartSupport(this.env);
  }

  /** Where the detached host keeps its own log/state (matches the supervisor). */
  private get settingsPath(): string {
    return path.join(this.context.globalStorageUri.fsPath, "settings.json");
  }

  /**
   * Reconcile the OS entry (and the payload) with the current settings. Safe to
   * call repeatedly — it converges instead of toggling.
   */
  async sync(opts: { settingChanged?: boolean } = {}): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("opencode2");
    // The user's explicit toggle always beats an older tray write.
    if (opts.settingChanged) {
      await this.context.globalState.update(LAST_SEEN_KEY, Date.now());
    }

    const support = this.support();
    const intent = cfg.get<boolean>("server.startAtLogin", false);
    if (!support.supported) {
      if (intent) this.log.info(`autostart unavailable: ${support.reason ?? "unsupported"}`);
      return;
    }

    let companionOn = readListenConfig().enabled;
    let backgroundOn = readListenGlobal();

    // The login entry runs the *detached* companion, so turning it on implies
    // the companion server and background mode. This may only happen as part of
    // that explicit action (`settingChanged`) — a reconciling pass must never
    // re-enable a companion the user just switched off, which is exactly how
    // "Stop" and the tray's Quit used to come back.
    if (opts.settingChanged && intent && (!companionOn || !backgroundOn)) {
      const required: Array<[string, unknown]> = [];
      if (!companionOn) required.push(["server.listenEnabled", true]);
      if (!backgroundOn) required.push(["server.listenGlobal", true]);
      for (const [key, value] of required) {
        await cfg.update(key, value, vscode.ConfigurationTarget.Global);
      }
      companionOn = true;
      backgroundOn = true;
    }

    // No companion (or no background mode) means no login item: clear the
    // setting and say why, instead of leaving a live item that would start a
    // companion the user switched off.
    const resolution = resolveAutostartIntent(intent, { companionOn, backgroundOn });
    if (resolution.clearSetting) {
      this.log.info(
        `autostart: removing the login item — ${resolution.blockedBy ?? "dependency off"}`,
      );
      await cfg.update("server.startAtLogin", false, vscode.ConfigurationTarget.Global);
    }

    const lastSeen = this.context.globalState.get<number>(LAST_SEEN_KEY, 0);
    const file = readPayload(this.paths.dir);
    const plan = planAutostart(resolution.wanted, lastSeen, file);

    if (plan.adoptedFromTray) {
      this.log.info(`autostart: adopting tray setting (${plan.want ? "on" : "off"})`);
    }
    // Mirror only when the tray changed the artifact truth behind our back — and
    // never while the dependency is off, or the two would fight each pass.
    if (plan.setting !== undefined && !resolution.blockedBy) {
      await cfg.update("server.startAtLogin", plan.setting, vscode.ConfigurationTarget.Global);
    }

    try {
      if (plan.want) {
        await this.writeArtifacts();
      } else {
        if (file) setPayloadEnabled(this.paths.dir, false, "extension");
        this.registration.disable();
      }
    } catch (error) {
      this.log.error("autostart sync failed", error);
    }
    await this.context.globalState.update(LAST_SEEN_KEY, Date.now());
  }

  /** Remove the login item and every artifact (explicit user action only). */
  async remove(): Promise<void> {
    await this.context.globalState.update(LAST_SEEN_KEY, Date.now());
    this.registration.disable();
    removeAutostartArtifacts(this.paths.dir);
    const cfg = vscode.workspace.getConfiguration("opencode2");
    if (cfg.get<boolean>("server.startAtLogin", false)) {
      await cfg.update("server.startAtLogin", false, vscode.ConfigurationTarget.Global);
    }
    this.log.info("autostart: login item and payload removed");
  }

  /** Effective state for the drawer/tray (never the raw setting). */
  async status(): Promise<AutostartStatus> {
    const support = this.support();
    const file = readPayload(this.paths.dir);
    const raw = this.registration.read();
    return autostartStatus({
      support,
      installed: !!file,
      wanted: !!file?.enabled,
      // An entry that no longer points at our payload is a fault, not "on".
      registered: !!raw && raw.includes(autostartEntryRef(this.env, this.paths)),
      lastAttempt: readAutostartAttempt(this.paths.dir),
      blockedBy: this.blockedBy(),
    });
  }

  /** Why a login item cannot exist right now (undefined when it can). */
  private blockedBy(): string | undefined {
    if (!readListenConfig().enabled) return "the companion server is switched off";
    if (!readListenGlobal()) return "background mode is switched off";
    return undefined;
  }

  /** Actions the UI should offer for the current state. */
  async actions(): Promise<AutostartAction[]> {
    return autostartActions(await this.status());
  }

  private async writeArtifacts(): Promise<void> {
    const cli = await this.resolveCli().catch(() => undefined);
    // Never register an item that cannot run: a missing boot bundle (an
    // unbuilt extension) would fail at every login.
    if (!this.installBootBundle()) return;

    const extensionRoot = this.context.extensionUri.fsPath;
    const listenConfig = readListenConfig();
    const payload: AutostartPayload = {
      schema: AUTOSTART_SCHEMA,
      enabled: true,
      updatedBy: "extension",
      updatedAt: Date.now(),
      script: path.join(extensionRoot, "dist", "companion.js"),
      program: process.execPath,
      args: buildHostArgs(listenConfig, cli, this.settingsPath, this.paths.dir),
      // The companion password: owner-only payload file, never argv.
      env: hostEnv(listenConfig),
      extensionRoot,
      nodePath: path.join(extensionRoot, "node_modules"),
      // Parent of the version-stamped install dirs: the boot bundle recovers
      // from an update that happened while VS Code was closed.
      extensionsRoot: path.dirname(extensionRoot),
    };
    writePayload(this.paths.dir, payload);

    const launch: AutostartLaunch = {
      program: payload.program,
      boot: this.paths.boot,
      entryRef: autostartEntryRef(this.env, this.paths),
      nodePath: payload.nodePath,
      dir: this.paths.dir,
    };
    // Windows needs the silent shim (a console app started at login would flash
    // a window); macOS/Linux carry the env in the registration itself.
    if (this.env.platform === "win32") {
      fs.mkdirSync(this.paths.dir, { recursive: true });
      fs.writeFileSync(this.paths.vbs, renderWindowsShim(launch), "utf8");
    }
    this.registration.enable(launch);
  }

  /**
   * Copy the stable boot bundle into the payload dir. Compare before writing so
   * activation stays a no-op in the common case. Returns false when the bundle
   * is unavailable — the caller must then leave the login item alone.
   */
  private installBootBundle(): boolean {
    const source = path.join(this.context.extensionUri.fsPath, "dist", "companionBoot.js");
    try {
      const next = fs.readFileSync(source, "utf8");
      let current: string | undefined;
      try {
        current = fs.readFileSync(this.paths.boot, "utf8");
      } catch {
        current = undefined;
      }
      if (current === next) return true;
      fs.mkdirSync(this.paths.dir, { recursive: true });
      fs.writeFileSync(this.paths.boot, next, "utf8");
      this.log.info("autostart: refreshed boot bundle");
      return true;
    } catch (error) {
      this.log.error(
        `autostart: boot bundle unavailable at ${source} — run 'npm run build'`,
        error,
      );
      return false;
    }
  }
}
