/**
 * Owns the "is the CLI current?" question for the extension host.
 *
 * State lives here so three surfaces stay in agreement: the header indicator,
 * the notification, and the `OpenCode: Check CLI Updates` command. The
 * decision math is in `cliUpdate.ts` (pure, unit-tested); this class only does
 * IO (resolve the binary, read the registry, run the install) and pushes state
 * changes to the UI.
 */
import type * as vscode from "vscode";
import type { CliInstallOutcome, ResolvedCli } from "./cli";
import { isExecutableLocked, waitForExecutableFree } from "./cliLock";
import {
  chooseUpdateOrder,
  CLI_UPDATE_INTERVAL_MS,
  decideCliPresence,
  decideCliUpdate,
  fetchChannelRelease,
  installCommandsFor,
  isCurlInstallerBlocked,
  isNetworkFailure,
  MIN_CLI_VERSION,
  networkFailureMessage,
  shouldCheckCliUpdate,
  upgradeArgsFor,
} from "./cliUpdate";
import type { Log } from "./log";
import type { CliUpdateState } from "./protocol";
import { automaticUpdateMode, type UpdatePolicy } from "./updatePolicy";

/** Global-state keys (per profile, survives reloads). */
const LAST_CHECK_KEY = "cli.update.lastCheckAt";
/**
 * The last verdict, so a reload renders it without asking again.
 *
 * MEASURED 2026-09-22: only the timestamp used to be persisted, so every
 * extension-host restart started from "no update available" while the rate
 * limit refused to look again — the header pill stayed blank for hours with a
 * genuinely available update. Remembering the answer (not just when we asked)
 * is what makes a reload correct at no extra network cost.
 */
const VERDICT_KEY = "cli.update.verdict";

interface CliVerdict {
  installed?: string;
  latest?: string;
}

export interface CliUpdateDeps {
  log: Log;
  globalState: vscode.Memento;
  /** Resolves the CLI the extension would actually spawn. */
  resolveCli: () => Promise<ResolvedCli | undefined>;
  /** `opencode2.cli.autoUpdate`. */
  autoUpdate: () => boolean;
  /**
   * The CLI's own `update` policy from its config (`disable`, `notify`, `auto`,
   * or undefined when it states none). Read per check so editing the config
   * takes effect without a reload, and only asked for an automatic check: a
   * manual check is the user asking, which the TUI honours the same way.
   */
  updatePolicy?: () => Promise<UpdatePolicy | undefined>;
  /** Push the new state to every open sidebar. */
  onChange: (state: CliUpdateState) => void;
  /** Registry lookup; injectable so tests never touch the network. */
  fetchLatest?: (url: string) => Promise<unknown>;
  /** Runs the CLI's own upgrade; injectable so tests never spawn one. */
  runUpgrade?: (cli: ResolvedCli, args: string[]) => Promise<{ ok: boolean; detail: string }>;
  /**
   * Reinstalls a CLI the official installer or npm owns using the release
   * channel's version, for failures that are about the network rather than the
   * install. Returns undefined when this binary is not ours to replace (a pnpm,
   * bun, yarn or Homebrew install), or when this machine cannot download.
   */
  repairCli?: (
    cli: ResolvedCli,
    target: string | undefined,
  ) => Promise<{ ok: boolean; detail: string; version?: string } | undefined>;
  /** Toast for results the user is not watching for (optional action button). */
  notify?: (message: string, action?: { label: string; run: () => void }) => void;
  /**
   * Restart the shared service so a fresh CLI build actually runs. This is a
   * real stop-and-start, not a reconnect: the old daemon keeps serving its old
   * binary otherwise. Returns `restarted: false` (with a reason) when the
   * configuration puts the daemon out of our hands.
   */
  restartService?: () => Promise<{ restarted: boolean; detail?: string }>;
  /** How many sessions are running right now, so a restart never eats one. */
  runningSessions?: () => Promise<number>;
  /**
   * Stop the shared service without starting a replacement. Used before an
   * install when Windows holds the running binary locked. Absent means the
   * update can never stop the service, so a locked binary is left alone.
   */
  stopService?: () => Promise<{ stopped: boolean; detail?: string }>;
  /** Whether this extension may stop/start the service at all. */
  ownsDaemon?: () => boolean;
  /** `opencode2.cliPath`, when set: npm cannot change what we resolve. */
  configuredCliPath?: () => string;
  /** Lock probe; injectable so tests never depend on the host OS. */
  isLocked?: (file: string) => boolean;
  /** Waits for a stopped service to release the binary. */
  waitForFree?: (file: string) => Promise<boolean>;
  /** Runs the interactive install (the `Install CLI` command). */
  installCli?: () => void;
  /** Opens the OpenCode install guide when no method on this machine can install. */
  openInstallGuide?: () => void;
  /** Ordered install commands a fresh install would try, probed locally. */
  installPlan?: () => Promise<string[]>;
  /** Runs the hidden fresh-install chain; injectable so tests never spawn one. */
  runInstallChain?: (
    onAttempt?: (command: string, index: number, total: number) => void,
  ) => Promise<CliInstallOutcome>;
}

/** Registry lookup with a bound timeout. Throws; the caller degrades. */
async function defaultFetchLatest(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`registry responded ${res.status}`);
  return res.json();
}

/**
 * The CLI failing before it tried anything, because it could not work out which
 * package manager owns the binary.
 *
 * MEASURED 2026-10-01: `upgrade` probes up to five package managers
 * concurrently, each with a 10 second timeout whose expiry it swallows as "no
 * owner", so a loaded machine reports this instead of installing. One exit-1 in
 * 11 runs, immediately after a heavy test run; 0 in 10 when idle. A single
 * re-run is the fix, and matching the text is safe here because a missed match
 * only costs the honest failure message (unlike the skip case, where a missed
 * match would misreport success).
 */
const METHOD_PROBE_FAILURE = /could not detect the installation method/i;

/**
 * The CLI's own upgrade in a hidden child.
 *
 * Deliberately not a terminal: automatic updates run while the user is working,
 * so this must not steal focus or flash a console window. `cli.ts` imports
 * `vscode`, so it is loaded lazily: the unit tests inject their own runner and
 * never touch it. No shell is involved, so the version argument reaches the
 * binary exactly as written.
 */
async function defaultRunUpgrade(
  cli: ResolvedCli,
  args: string[],
): Promise<{ ok: boolean; detail: string }> {
  const { runHiddenArgv, spawnArgvHost } = await import("./cli");
  return runHiddenArgv(spawnArgvHost(cli, ...args));
}

/** The ordered install commands for a machine with no usable CLI. */
async function defaultInstallPlan(): Promise<string[]> {
  const { availableInstallManagers } = await import("./cli");
  const managers = await availableInstallManagers();
  return installCommandsFor(process.platform, managers).map((option) => option.command);
}

export class CliUpdateService {
  private current: CliUpdateState;
  private checking?: Promise<CliUpdateState>;
  /**
   * True while an install is running. Kept separate from `state.updating`
   * because a concurrent `check()` sets that field back to false (its "fresh
   * verdict" path), which would otherwise re-open the re-entrancy gate and let
   * a second `npm install -g` run over the first.
   */
  private installing = false;
  /**
   * True while a fresh install is running, separate from `installing` (which
   * guards updates): the two flows share `npm install -g` and must never
   * overlap.
   */
  private installingMissing = false;

  constructor(private readonly deps: CliUpdateDeps) {
    this.current = {
      updateAvailable: false,
      checkedAt: this.deps.globalState.get<number>(LAST_CHECK_KEY),
    };
  }

  get state(): CliUpdateState {
    return this.current;
  }

  private set(patch: Partial<CliUpdateState>): CliUpdateState {
    this.current = { ...this.current, ...patch };
    this.deps.onChange(this.current);
    return this.current;
  }

  private get fetchLatest(): (url: string) => Promise<unknown> {
    return this.deps.fetchLatest ?? defaultFetchLatest;
  }

  private get runUpgrade(): (
    cli: ResolvedCli,
    args: string[],
  ) => Promise<{ ok: boolean; detail: string }> {
    return this.deps.runUpgrade ?? defaultRunUpgrade;
  }

  private get installPlan(): () => Promise<string[]> {
    return this.deps.installPlan ?? defaultInstallPlan;
  }

  private get runInstallChain(): (
    onAttempt?: (command: string, index: number, total: number) => void,
  ) => Promise<CliInstallOutcome> {
    return (
      this.deps.runInstallChain ??
      (async (onAttempt) => {
        const { installCliHidden } = await import("./cli");
        return installCliHidden(this.deps.log, (option, index, total) =>
          onAttempt?.(option.command, index, total),
        );
      })
    );
  }

  /**
   * Ask the registry and the binary what the situation is. Automatic runs are
   * rate limited and quiet; a manual run always reports. Concurrent callers
   * share one probe.
   */
  async check(opts: { manual?: boolean } = {}): Promise<CliUpdateState> {
    if (this.checking) return this.checking;
    const run = this.runCheck(opts.manual === true).finally(() => {
      this.checking = undefined;
    });
    this.checking = run;
    return run;
  }

  /**
   * A network-free presence probe, so the sidebar learns a CLI is missing even
   * when update checks are off. Never touches a real update verdict; it only
   * sets (or clears) the missing/unsupported state.
   */
  async probePresence(): Promise<CliUpdateState> {
    const cli = await this.deps.resolveCli().catch(() => undefined);
    const presence = decideCliPresence(cli?.version);
    if (presence.kind === "ok") {
      if (this.current.problem) {
        return this.set({
          problem: undefined,
          installCommands: undefined,
          installed: presence.installed,
        });
      }
      return this.current;
    }
    return this.reportMissing(
      presence.kind === "unsupported" ? presence.installed : undefined,
      false,
    );
  }

  /** Record the missing/unsupported verdict, with the install commands to run. */
  private async reportMissing(
    installed: string | undefined,
    manual: boolean,
  ): Promise<CliUpdateState> {
    const commands = await this.installPlan().catch(() => []);
    this.deps.log.warn(
      installed
        ? `CLI update check: OpenCode CLI ${installed} is older than the supported ${MIN_CLI_VERSION}`
        : "CLI update check: no usable CLI on this machine",
    );
    if (manual) {
      const canInstall = commands.length > 0;
      const message = installed
        ? `OpenCode CLI ${installed} is older than the supported ${MIN_CLI_VERSION}. Install the current CLI to continue.`
        : canInstall
          ? "No OpenCode CLI found on this machine. Use the Install button in the sidebar, or run 'OpenCode: Install CLI'."
          : "No OpenCode CLI found on this machine. Install it from the OpenCode website, then restart the background service.";
      const action = canInstall
        ? this.deps.installCli
          ? { label: "Install CLI", run: () => this.deps.installCli?.() }
          : undefined
        : this.deps.openInstallGuide
          ? { label: "Open website", run: () => this.deps.openInstallGuide?.() }
          : undefined;
      this.deps.notify?.(message, action);
    }
    return this.set({
      problem: installed ? "unsupported" : "no-cli",
      installed,
      latest: undefined,
      updateAvailable: false,
      installCommands: commands,
      installing: false,
      updating: false,
      result: undefined,
      resultTone: undefined,
    });
  }

  private async runCheck(manual: boolean): Promise<CliUpdateState> {
    const now = Date.now();
    // The CLI's own policy decides whether an automatic run may look at all.
    // This is the same reading the terminal UI does, so a configuration that
    // tells OpenCode not to update itself is not overruled by this extension.
    const policy = manual ? undefined : await this.deps.updatePolicy?.().catch(() => undefined);
    const mode = manual
      ? this.deps.autoUpdate()
        ? "auto"
        : "notify"
      : automaticUpdateMode({
          policy,
          // The caller already refuses to schedule an automatic check when the
          // setting is off; this only has to place it in the order.
          checkForUpdates: true,
          autoUpdate: this.deps.autoUpdate(),
        });
    if (mode === "off") {
      this.deps.log.info(
        `CLI update check skipped: automatic updates are off (policy ${policy ?? "unset"})`,
      );
      return this.current;
    }
    const verdict = this.deps.globalState.get<CliVerdict>(VERDICT_KEY);
    // A remembered verdict is what a reload renders from, so an update is
    // visible immediately instead of after the next window elapses. A missing
    // verdict (first run after upgrading) forces the channel to be asked.
    const due =
      manual ||
      !verdict ||
      shouldCheckCliUpdate(this.current.checkedAt, now, CLI_UPDATE_INTERVAL_MS);

    // Resolve locally on EVERY run, due or not: it costs no network, and it is
    // what recomputes `installed` for a remembered verdict, and what proves the
    // CLI is still a binary we could spawn an upgrade with.
    const cli = await this.deps.resolveCli().catch(() => undefined);
    const presence = decideCliPresence(cli?.version);
    if (presence.kind !== "ok" || !cli) {
      return this.reportMissing(
        presence.kind === "unsupported" ? presence.installed : undefined,
        manual,
      );
    }
    const installed = presence.installed;

    let latest: string | undefined;
    if (due) {
      latest = await fetchChannelRelease(this.fetchLatest, installed);
      // Stamp the attempt either way: an outage must not make every window
      // retry on the next activation.
      await this.deps.globalState.update(LAST_CHECK_KEY, now);
      await this.deps.globalState.update(
        VERDICT_KEY,
        latest ? { installed, latest } : { installed },
      );
    } else if (verdict?.latest) {
      latest = verdict.latest;
    }

    const decision = decideCliUpdate({ installed, latest });
    if (decision.kind === "unknown") {
      this.deps.log.warn(
        `CLI update check inconclusive (installed=${installed}, latest=${latest ?? "?"})`,
      );
      if (manual) {
        this.deps.notify?.(
          "Could not reach the OpenCode update channel, or could not read the installed CLI version. See the 'OpenCode' output channel.",
        );
      }
      return this.set({
        installed,
        problem: "unknown",
        installCommands: undefined,
        updateAvailable: false,
        checkedAt: now,
        updating: false,
      });
    }

    const available = decision.kind === "update-available";
    const state = this.set({
      installed: decision.installed,
      latest: decision.latest,
      updateAvailable: available,
      problem: undefined,
      installCommands: undefined,
      checkedAt: now,
      updating: false,
      // A fresh verdict replaces whatever the last attempt said.
      result: undefined,
      resultTone: undefined,
    });
    this.deps.log.info(
      available
        ? `CLI update available: ${decision.installed} -> ${decision.latest}`
        : `CLI ${decision.installed} is up to date (channel ${decision.latest})`,
    );

    if (!available) {
      if (manual) this.deps.notify?.(`OpenCode CLI ${decision.installed} is up to date.`);
      return state;
    }
    if (mode === "auto") {
      return this.update();
    }
    return state;
  }

  /**
   * Fresh install: try every package manager this machine has, in order, until
   * one lands a supported CLI. A permission failure stops the chain and hands
   * off to the interactive terminal, which is the only path that can answer a
   * sudo prompt.
   */
  async install(): Promise<CliUpdateState> {
    if (this.installing || this.installingMissing) {
      this.deps.log.info("CLI install ignored: an install or update is already running");
      return this.current;
    }
    this.installingMissing = true;
    try {
      return await this.runInstallMissing();
    } finally {
      this.installingMissing = false;
    }
  }

  private async runInstallMissing(): Promise<CliUpdateState> {
    const override = this.deps.configuredCliPath?.().trim();
    if (override) {
      // cliPath pins the binary; installing elsewhere would leave the pinned
      // (broken) path in place, so refuse rather than silently do nothing.
      const why =
        "opencode2.cliPath is set, so this extension will not install a different CLI. Clear the setting or install that path yourself.";
      this.deps.log.warn(`CLI install skipped: ${why}`);
      this.deps.notify?.(why);
      return this.set({ installing: false, result: why, resultTone: "error" });
    }
    const commands = await this.installPlan().catch(() => []);
    if (commands.length === 0) {
      // Nothing already on the machine can install the CLI. Never install a
      // prerequisite (Node, bash): point at the OpenCode website instead.
      const why =
        "No supported install method was found on this machine. Install the OpenCode CLI from the OpenCode website, then try again.";
      this.deps.log.warn(`CLI install skipped: ${why}`);
      this.deps.openInstallGuide?.();
      this.deps.notify?.(why);
      return this.set({
        installing: false,
        problem: this.current.installed ? "unsupported" : "no-cli",
        installCommands: [],
        result: why,
        resultTone: "error",
      });
    }
    this.set({
      installing: true,
      result: undefined,
      resultTone: undefined,
      installCommands: commands,
    });
    this.deps.log.info(`installing OpenCode CLI (${commands.length} candidate method(s))`);
    const outcome = await this.runInstallChain((command, index, total) => {
      this.deps.log.info(`CLI install attempt ${index + 1}/${total}: ${command}`);
    });
    if (outcome.ok) {
      return this.reportInstallSuccess(outcome);
    }
    const base = `OpenCode CLI install failed: ${outcome.detail}`;
    this.deps.log.warn(`CLI install failed: ${outcome.detail}`);
    const problem = this.current.installed ? "unsupported" : "no-cli";
    if (outcome.needsTerminal && this.deps.installCli) {
      // Only the terminal can answer a sudo prompt, so offer that path with the
      // command that failed (the same candidate the chain stopped on).
      const summary = `${base} It needs an interactive terminal.`;
      this.deps.notify?.(summary, {
        label: "Install in terminal",
        run: () => this.deps.installCli?.(),
      });
      return this.set({
        installing: false,
        problem,
        installCommands: commands,
        result: summary,
        resultTone: "error",
      });
    }
    this.deps.notify?.(base);
    return this.set({
      installing: false,
      problem,
      installCommands: commands,
      result: base,
      resultTone: "error",
    });
  }

  /** Finish a landed fresh install: bring the service onto the new build. */
  private async reportInstallSuccess(outcome: CliInstallOutcome): Promise<CliUpdateState> {
    const installed = outcome.version;
    const r = await this.restartForNewBuild();
    const base = `OpenCode CLI installed${installed ? ` (${installed})` : ""}.`;
    const why = r.detail ?? r.error;
    const summary = r.restarted
      ? `${base} The background service was restarted, so it is running the new build.`
      : r.busy > 0
        ? `${base} ${r.busy} session${r.busy === 1 ? " is" : "s are"} still running, so the service was left alone; restart it yourself once they finish.`
        : `${base} The service was not restarted${why ? ` (${why})` : ""}, so it is still running the old build.`;
    this.deps.log.info(`CLI install finished: ${summary}`);
    if (r.restarted) {
      this.deps.notify?.(summary);
    } else {
      this.deps.notify?.(summary, {
        label: "Restart service",
        run: () => void this.deps.restartService?.(),
      });
    }
    return this.set({
      installing: false,
      installed,
      problem: undefined,
      installCommands: undefined,
      updateAvailable: false,
      result: summary,
      resultTone: "ok",
    });
  }

  /** Install the newer CLI by running the CLI's own upgrade. */
  async update(): Promise<CliUpdateState> {
    // Re-entrancy guard: an install is minutes long and the offer can be
    // re-triggered (auto-update + a click, or a click after the webview timed
    // out on the old blocking RPC). Two concurrent global installs of the same
    // package is exactly how a global install gets corrupted.
    if (this.installing || this.installingMissing) {
      this.deps.log.info("CLI update ignored: an update or install is already running");
      return this.current;
    }
    this.installing = true;
    try {
      return await this.runUpdate();
    } finally {
      this.installing = false;
    }
  }

  private async runUpdate(): Promise<CliUpdateState> {
    const state = this.current;
    if (!state.updateAvailable || !state.latest) {
      // Never a silent no-op. The UI can still render the button while the
      // offer has already been cleared by a later check, and "I clicked update
      // and nothing happened" is the worst possible answer.
      const why = "There is no newer OpenCode CLI to install right now.";
      this.deps.log.info(`CLI update ignored: ${why}`);
      this.deps.notify?.(why);
      return this.set({ result: why, resultTone: "error", updating: false });
    }
    const override = this.deps.configuredCliPath?.().trim();
    if (override) {
      // cliPath pins the binary, so an upgrade of the CLI's own install leaves
      // the pinned path exactly as it is: refuse rather than report a success
      // the extension would not be running.
      const why =
        "opencode2.cliPath is set, so the extension resolves a fixed binary. Clear the setting or update that path yourself.";
      this.deps.log.warn(`CLI update skipped: ${why}`);
      this.deps.notify?.(why);
      return this.set({ result: why, resultTone: "error", updating: false });
    }
    const cli = await this.deps.resolveCli().catch(() => undefined);
    if (!cli) {
      // The CLI upgrades itself, so a binary we cannot resolve is a dead end.
      const why = "The OpenCode CLI could not be resolved, so it cannot update itself.";
      this.deps.log.warn(`CLI update skipped: ${why}`);
      this.deps.notify?.(why);
      return this.set({ result: why, resultTone: "error", updating: false });
    }
    this.set({ updating: true, result: undefined, resultTone: undefined });
    const args = upgradeArgsFor();
    this.deps.log.info(`updating OpenCode CLI: ${cli.display} ${args.join(" ")}`);
    const previous = state.installed;
    // The CLI runs its own installer and probes the package manager that owns
    // the binary, so the extension no longer stops the service first: on Windows
    // the CLI keeps a second link to its running image before replacing it, and
    // POSIX unlinks a running binary anyway.
    let install = await this.runUpgrade(cli, args);
    if (!install.ok && METHOD_PROBE_FAILURE.test(install.detail)) {
      // Reached only when the CLI could not identify the installer at all, which
      // is a timing artifact of its own probe rather than a broken install. Not a
      // session retry (those are server-side by contract, and the client must
      // never add backoff of its own): this is one local command whose probe is
      // concurrent and timeout-bound, re-run once and never again.
      this.deps.log.warn(
        `CLI upgrade: the CLI could not detect the installation method; retrying once (${install.detail})`,
      );
      install = await this.runUpgrade(cli, args);
    }

    // A failure on the wire is not a broken install: the CLI's `curl` method
    // downloads from registry.npmjs.org, and its Bun fetch can also fail to
    // reach the release channel itself, a host that can be reset while this
    // extension's own lookup succeeds (measured 2026-10-27 on Windows:
    // `ECONNRESET ... fetch()` from the CLI, same URL fine from Node). Repair by
    // ownership: the installer's binary comes from the update service, an
    // npm-owned one goes back to npm, anything else is left to its own tool.
    let repaired = false;
    let freed = false;
    if (
      !install.ok &&
      (isNetworkFailure(install.detail) || isCurlInstallerBlocked(install.detail))
    ) {
      const ready = await this.freeForRepair(cli);
      freed = ready.stopped;
      if (ready.ready) {
        const fix = await this.deps.repairCli?.(cli, state.latest).catch(() => undefined);
        if (fix) {
          repaired = fix.ok;
          install = { ok: fix.ok, detail: fix.detail };
        }
      }
    }

    // The child has already returned, so the binary is on disk: re-resolve once,
    // and give a fresh PATH a moment in case the installer rewrote a shim. This
    // is also the only proof of success we have: the CLI exits 0 when it decides
    // there is nothing to do.
    let installed = previous;
    for (let attempt = 0; attempt < 3; attempt++) {
      const after = await this.deps.resolveCli().catch(() => undefined);
      const parsed = after?.version
        ? decideCliUpdate({ installed: after.version, latest: state.latest })
        : undefined;
      if (parsed && parsed.kind !== "unknown") {
        installed = parsed.installed;
        if (installed !== previous) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const changed = installed !== previous;
    const updated = install.ok && changed;
    let restarted = false;
    let restartError: string | undefined;
    let restartDetail: string | undefined;
    let busy = 0;
    if (updated) {
      // A restart ends whatever the old daemon is doing, so check first rather
      // than silently killing a run the user is watching.
      const outcome = await this.restartForNewBuild();
      restarted = outcome.restarted;
      busy = outcome.busy;
      restartDetail = outcome.detail;
      restartError = outcome.error;
    } else if (freed) {
      // A repair had to stop the service to unlock the binary on Windows. If it
      // did not land, put the daemon back rather than leaving it down; the
      // failure summary below is the one thing the user sees.
      const back = await this.restartForNewBuild().catch(() => undefined);
      this.deps.log.warn(
        `CLI update: the repair did not land, so the service was ${
          back?.restarted === true ? "restarted on the current build" : "left stopped"
        }`,
      );
    }

    if (repaired) {
      this.deps.log.info(
        "CLI update: the CLI's installer could not download it, so the same release came from the update service",
      );
    }
    // An exit of 0 with no version change is the CLI deciding there was nothing
    // to do (its target was already installed), not a failed update: upstream
    // pins failure to a nonzero exit. So it reports as done, and the pill goes
    // away instead of offering the same version forever.
    const base = install.ok
      ? changed
        ? `Updated the OpenCode CLI from ${previous ?? "?"} to ${installed}.`
        : `The upgrade finished and OpenCode CLI ${installed ?? "the resolved build"} is unchanged, so there was nothing to install.`
      : isNetworkFailure(install.detail)
        ? networkFailureMessage(install.detail)
        : `OpenCode CLI update failed: ${install.detail}`;
    const why = restartDetail ?? restartError;
    const summary = !updated
      ? base
      : restarted
        ? `${base} The background service was restarted, so it is running the new build.`
        : busy > 0
          ? `${base} ${busy} session${busy === 1 ? " is" : "s are"} still running, so the service was left alone; restart it yourself once they finish.`
          : `${base} The service was not restarted${why ? ` (${why})` : ""}, so it is still running the old build.`;
    this.deps.log.info(`CLI update finished: ${summary}`);
    // A hidden child cannot answer a sudo prompt, so a permission failure (a
    // root-owned global prefix, typical on Linux/macOS and Flatpak hosts) is
    // exactly the case where the interactive terminal does work. The CLI quotes
    // its installer's stderr, so npm's own words still match here.
    const needsPermission =
      !install.ok && /EACCES|EPERM|permission denied|access is denied/i.test(install.detail);
    // A restart is the only moment the user wants the manual affordance.
    if (needsPermission && this.deps.installCli) {
      this.deps.notify?.(summary, {
        label: "Install in terminal",
        run: () => this.deps.installCli?.(),
      });
    } else if (restarted || !updated) {
      this.deps.notify?.(summary);
    } else {
      this.deps.notify?.(summary, {
        label: "Restart service",
        run: () => void this.deps.restartService?.(),
      });
    }
    if (restartError) {
      this.deps.log.warn(`CLI update: restarting the service failed: ${restartError}`);
    } else if (restartDetail) {
      this.deps.log.info(`CLI update: service left alone (${restartDetail})`);
    }
    return this.set({
      updating: false,
      installed,
      result: summary,
      // "ok" when the install landed or there was nothing to do; red on failure.
      resultTone: install.ok ? "ok" : "error",
      // The CLI installed its own current release, so the version it landed IS
      // what the channel answers right now. Recording it keeps the pill from
      // re-advertising the number we checked hours ago (and the two can differ,
      // now that the CLI picks the target).
      latest: changed ? installed : state.latest,
      // Only a failure keeps the indicator up, so the user can retry.
      updateAvailable: !install.ok,
    });
  }

  private get isLocked(): (file: string) => boolean {
    return this.deps.isLocked ?? isExecutableLocked;
  }

  private get waitForFree(): (file: string) => Promise<boolean> {
    return this.deps.waitForFree ?? waitForExecutableFree;
  }

  /** The binary npm would have to replace. */
  private cliFile(cli: ResolvedCli | undefined): string | undefined {
    return cli?.realPath ?? cli?.program;
  }

  private ownsDaemon(): boolean {
    return this.deps.ownsDaemon?.() ?? this.deps.stopService !== undefined;
  }

  /**
   * Free the resolved binary so a repair can replace it.
   *
   * Windows keeps a running image locked, and on Windows the daemon usually *is*
   * that image, so a repair has to do what an install does: stop the service,
   * wait for the file, and let the normal post-update restart bring it back. It
   * never stops a service this extension does not own, and never over a live
   * session, because those are worse than a deferred update. POSIX needs none of
   * this: a running binary can be replaced in place.
   */
  private async freeForRepair(cli: ResolvedCli): Promise<{ ready: boolean; stopped: boolean }> {
    const file = this.cliFile(cli);
    if (!file || !this.isLocked(file)) return { ready: true, stopped: false };
    if (!this.ownsDaemon()) {
      this.deps.log.info(
        "CLI repair skipped: the binary is in use by a service this extension does not manage",
      );
      return { ready: false, stopped: false };
    }
    const busy = (await this.deps.runningSessions?.().catch(() => 0)) ?? 0;
    if (busy > 0) {
      this.deps.log.info(`CLI repair skipped: ${busy} session(s) still running`);
      return { ready: false, stopped: false };
    }
    const stop = await this.deps.stopService?.();
    if (stop && !stop.stopped) {
      this.deps.log.warn(
        `CLI repair skipped: the service could not be stopped (${stop.detail ?? "unknown reason"})`,
      );
      return { ready: false, stopped: false };
    }
    const free = await this.waitForFree(file);
    if (!free) {
      this.deps.log.warn(
        "CLI repair skipped: the binary is still locked after stopping the service",
      );
      return { ready: false, stopped: true };
    }
    return { ready: true, stopped: true };
  }

  /**
   * Decide and perform whatever must happen before an installer runs.
   *
   * Windows locks a running image, so an install over a live service needs that
   * service stopped first; POSIX needs nothing. The blocked cases (a service we
   * do not own, or live sessions) return a reason instead of touching anything,
   * because both stopping someone else's service and killing a live run are
   * worse than a deferred update.
   *
   * The UPDATE path no longer calls this: the CLI's own upgrade keeps a second
   * link to its running image before replacing it, so it works with the daemon
   * up. This guards the interactive Install CLI path, where no CLI exists yet
   * and the only real question is whether `cliPath` pins a binary we must not
   * step around.
   */
  async prepareInstall(): Promise<{ proceed: boolean; reason?: string; stopped?: boolean }> {
    const override = this.deps.configuredCliPath?.().trim();
    if (override) {
      return {
        proceed: false,
        reason:
          "opencode2.cliPath is set, so npm cannot change the CLI this extension resolves. Clear the setting or update that path yourself.",
      };
    }
    const cli = await this.deps.resolveCli().catch(() => undefined);
    const file = this.cliFile(cli);
    const locked = !!file && this.isLocked(file);
    const busy = (await this.deps.runningSessions?.().catch(() => 0)) ?? 0;
    const order = chooseUpdateOrder({
      locked,
      ownsDaemon: this.ownsDaemon(),
      runningSessions: busy,
    });
    if (order === "direct") return { proceed: true };
    if (order === "blocked") {
      if (!this.ownsDaemon()) {
        return {
          proceed: false,
          reason:
            "The OpenCode CLI is in use by a service this extension does not manage, so npm cannot replace it. Stop that service, then install again.",
        };
      }
      const sessions = `${busy} session${busy === 1 ? " is" : "s are"} still running`;
      return {
        proceed: false,
        reason: `Windows cannot replace the running OpenCode CLI while the service is up, and ${sessions}. Restart the service once they finish, then install again.`,
      };
    }
    const stop = await this.deps.stopService?.();
    if (stop && !stop.stopped) {
      return {
        proceed: false,
        reason: `The background service could not be stopped (${stop.detail ?? "unknown reason"}), so npm cannot replace the running CLI.`,
      };
    }
    const free = file ? await this.waitForFree(file) : true;
    if (!free) {
      // Another process runs the same binary - a terminal UI, or a second CLI
      // run - and it keeps the file locked no matter what the service does. We
      // already stopped the service to release its own handle, so put it back
      // rather than leaving the user with nothing.
      const back = await this.restartForNewBuild();
      return {
        proceed: false,
        reason: `Another process is still running the OpenCode CLI (${file}), so npm cannot replace it. Close it, then install again.${
          back.restarted ? " The background service has been restarted." : ""
        }`,
      };
    }
    return { proceed: true, stopped: true };
  }

  /**
   * Bring the service onto the CLI now on disk. Shared by the update bar and
   * the interactive Install CLI hand-off so the two cannot disagree, and never
   * over a live run.
   */
  async restartForNewBuild(): Promise<{
    restarted: boolean;
    busy: number;
    detail?: string;
    error?: string;
  }> {
    const busy = (await this.deps.runningSessions?.().catch(() => 0)) ?? 0;
    if (busy > 0 || !this.deps.restartService) return { restarted: false, busy };
    try {
      const outcome = await this.deps.restartService();
      return { restarted: outcome?.restarted === true, busy, detail: outcome?.detail };
    } catch (error) {
      return {
        restarted: false,
        busy,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Report the end of the interactive Install CLI flow and finish the job. */
  async finishInstall(outcome: "fresh" | "updated", version?: string): Promise<CliUpdateState> {
    const r = await this.restartForNewBuild();
    const at = version ? ` (${version})` : "";
    const base =
      outcome === "updated" ? `OpenCode CLI updated${at}.` : `OpenCode CLI installed${at}.`;
    const why = r.detail ?? r.error;
    const summary = r.restarted
      ? `${base} The background service was restarted, so it is running the new build.`
      : r.busy > 0
        ? `${base} ${r.busy} session${r.busy === 1 ? " is" : "s are"} still running, so the service was left alone; restart it yourself once they finish.`
        : `${base} The service was not restarted${why ? ` (${why})` : ""}, so it is still running the old build.`;
    this.deps.log.info(`CLI install finished: ${summary}`);
    if (r.restarted) this.deps.notify?.(summary);
    else
      this.deps.notify?.(summary, {
        label: "Restart service",
        run: () => void this.deps.restartService?.(),
      });
    return this.set({
      installed: version,
      updating: false,
      result: summary,
      resultTone: "ok",
      updateAvailable: false,
    });
  }

  /** The install never landed: put the service back on the current build. */
  async restoreAfterFailedInstall(): Promise<void> {
    const r = await this.restartForNewBuild();
    const summary = r.restarted
      ? "The CLI install did not finish, so the background service was restarted on the current build."
      : "The CLI install did not finish and the background service is stopped. Start it again once npm finishes.";
    this.deps.log.warn(summary);
    this.deps.notify?.(summary);
  }
}
