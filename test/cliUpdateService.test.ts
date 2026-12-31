import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CliUpdateService } from "../src/cliUpdateService";
import type { CliInstallOutcome, ResolvedCli } from "../src/cli";
import type { Log } from "../src/log";
import type { CliUpdateState } from "../src/protocol";

/** Minimal Memento: the service only gets/updates three keys. */
class FakeMemento {
  private readonly map = new Map<string, unknown>();
  constructor(seed: Record<string, unknown> = {}) {
    for (const [k, v] of Object.entries(seed)) this.map.set(k, v);
  }
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
}

const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Log;

/** The npm-layout program the resolver normally returns on POSIX. */
const DEFAULT_PROGRAM = "/usr/local/lib/node_modules/@opencode/cli/bin/opencode";

const cliAt = (version: string, program = DEFAULT_PROGRAM): ResolvedCli => ({
  program,
  prefixArgs: [],
  display: program,
  version,
});

function makeService(
  over: {
    /** `null` means "no CLI found on this machine". */
    version?: string | null;
    program?: string;
    registry?: string | Error;
    autoUpdate?: boolean;
    state?: Record<string, unknown>;
    install?: { ok: boolean; detail: string };
    versions?: string[];
    /** Sessions running right now; the restart guard must respect it. */
    runningSessions?: () => Promise<number>;
    /** What the restart reports back (a non-own mode cannot restart the daemon). */
    restartOutcome?: { restarted: boolean; detail?: string };
    /** The resolved binary is locked by a running process (Windows). */
    locked?: boolean;
    /** This extension may stop/start the service. */
    ownsDaemon?: boolean;
    /** `opencode2.cliPath`, when pinned. */
    configuredCliPath?: string;
    /** What stopping the service reports. */
    stop?: { stopped: boolean; detail?: string };
    /** Override the "binary is free again" wait (false = still locked). */
    waitForFreeOverride?: boolean;
    /** Ordered install commands the fresh-install path would try. */
    installPlan?: string[];
    /** What the hidden install chain reports. */
    installOutcome?: CliInstallOutcome;
    /** Interactive install command available (the `Install in terminal` fallback). */
    hasTerminalInstall?: boolean;
    /** What the update-service repair reports; null means "not ours to replace". */
    repair?: { ok: boolean; detail: string; version?: string } | null;
    /** The CLI's own `update` policy, when its config states one. */
    policy?: "disable" | "notify" | "auto";
    /** Defer the upgrade completion so a concurrent call can be tested. */
    upgradeGate?: Promise<void>;
  } = {},
) {
  const events: CliUpdateState[] = [];
  const toasts: string[] = [];
  const actions: Array<{ label: string; run: () => void }> = [];
  const restarts: string[] = [];
  /** Every upgrade the service ran, as the argv it spawned. */
  const upgrades: string[][] = [];
  const stops: string[] = [];
  /** Every update-service repair the service asked for. */
  const repairs: string[] = [];
  let resolveCalls = 0;
  let fetches = 0;
  let chainCalls = 0;
  let guideOpens = 0;
  const versions = over.versions ? [...over.versions] : [];
  const memento = new FakeMemento(over.state);
  const service = new CliUpdateService({
    log,
    globalState: memento as unknown as import("vscode").Memento,
    resolveCli: async () => {
      resolveCalls++;
      const next = versions.length > 1 ? versions.shift() : undefined;
      const version = next ?? versions[0] ?? over.version;
      if (version === null || version === undefined) return undefined;
      return cliAt(version, over.program);
    },
    autoUpdate: () => over.autoUpdate === true,
    updatePolicy: async () => over.policy,
    onChange: (state) => events.push(state),
    notify: (message, action) => {
      toasts.push(message);
      if (action) actions.push(action);
    },
    restartService: async () => {
      restarts.push("restart");
      return over.restartOutcome ?? { restarted: true };
    },
    runningSessions: over.runningSessions ?? (async () => 0),
    stopService: async () => {
      stops.push("stop");
      return over.stop ?? { stopped: true };
    },
    ownsDaemon: () => over.ownsDaemon !== false,
    configuredCliPath: () => over.configuredCliPath ?? "",
    isLocked: () => over.locked === true,
    waitForFree: async () => over.waitForFreeOverride ?? true,
    fetchLatest: async () => {
      fetches++;
      if (over.registry instanceof Error) throw over.registry;
      return { version: over.registry ?? "2.0.5", metadata: { package: "@opencode/cli" } };
    },
    runUpgrade: async (cli, args) => {
      upgrades.push([cli.program, ...args]);
      if (over.upgradeGate) await over.upgradeGate;
      return over.install ?? { ok: true, detail: "upgrade finished" };
    },
    installPlan: async () => over.installPlan ?? ["npm install -g @opencode/cli@latest"],
    runInstallChain: async (onAttempt) => {
      chainCalls++;
      const commands = over.installPlan ?? ["npm install -g @opencode/cli@latest"];
      commands.forEach((command, index) => onAttempt?.(command, index, commands.length));
      return (
        over.installOutcome ?? {
          ok: true,
          detail: "install finished",
          needsTerminal: false,
          tried: commands,
          version: "2.0.5",
        }
      );
    },
    installCli: over.hasTerminalInstall ? () => undefined : undefined,
    openInstallGuide: () => {
      guideOpens++;
    },
    repairCli: async () => {
      repairs.push("repair");
      return over.repair ?? undefined;
    },
  });
  return {
    service,
    events,
    toasts,
    actions,
    restarts,
    upgrades,
    stops,
    repairs,
    memento,
    resolveCalls: () => resolveCalls,
    fetches: () => fetches,
    chainCalls: () => chainCalls,
    guideOpens: () => guideOpens,
  };
}

describe("CliUpdateService.check", () => {
  it("reports an available update", async () => {
    const { service, events } = makeService({ version: "2.0.1", registry: "2.0.5" });
    const state = await service.check({ manual: true });
    assert.equal(state.updateAvailable, true);
    assert.equal(state.installed, "2.0.1");
    assert.equal(state.latest, "2.0.5");
    assert.ok(events.length > 0, "state changes are pushed to the UI");
  });

  it("reports up to date without offering an update", async () => {
    const { service, toasts } = makeService({ version: "2.0.5", registry: "2.0.5" });
    const state = await service.check({ manual: true });
    assert.equal(state.updateAvailable, false);
    assert.deepEqual(toasts, ["OpenCode CLI 2.0.5 is up to date."]);
  });

  it("reports the update for an install npm did not create", async () => {
    // The CLI probes which installer owns the binary, so a standalone or
    // Homebrew install is updatable too; the extension no longer decides.
    const { service } = makeService({
      version: "2.0.1",
      program: "/home/me/.opencode/bin/opencode",
    });
    const state = await service.check({ manual: true });
    assert.equal(state.updateAvailable, true);
    assert.equal(state.latest, "2.0.5");
  });

  it("stays quiet on an automatic check and rate-limits the next one", async () => {
    const { service, toasts, fetches } = makeService({ version: "2.0.1" });
    await service.check();
    assert.deepEqual(toasts, []);
    assert.equal(fetches(), 1);
    // Inside the window the channel is NOT asked again. The CLI is still
    // resolved locally, because a verdict is only offered for a binary we can
    // actually spawn, and that costs no network.
    await service.check();
    assert.equal(fetches(), 1);
  });

  it("reruns an automatic check once the stamp is old", async () => {
    const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const { service, resolveCalls } = makeService({
      version: "2.0.1",
      state: { "cli.update.lastCheckAt": twoDaysAgo },
    });
    await service.check();
    assert.equal(resolveCalls(), 1);
  });

  it("does not re-probe while a manual check re-offers (it always asks)", async () => {
    const { service, fetches } = makeService({ version: "2.0.1" });
    await service.check({ manual: true });
    const state = await service.check({ manual: true });
    assert.equal(state.latest, "2.0.5");
    assert.equal(fetches(), 2, "a manual check must actually ask the channel again");
  });

  it("does not re-query the channel on every activation after a failed check", async () => {
    const { service, fetches } = makeService({ version: "2.0.1", registry: new Error("offline") });
    await service.check();
    assert.equal(fetches(), 1);
    await service.check();
    assert.equal(fetches(), 1, "a remembered failed verdict is still inside the rate limit");
  });

  it("reports a missing CLI instead of pretending", async () => {
    const { service } = makeService({ version: null });
    const state = await service.check({ manual: true });
    assert.equal(state.problem, "no-cli");
    assert.equal(state.updateAvailable, false);
  });

  it("degrades when the registry cannot be reached", async () => {
    const { service, toasts } = makeService({ version: "2.0.1", registry: new Error("offline") });
    const state = await service.check({ manual: true });
    assert.equal(state.problem, "unknown");
    assert.equal(state.updateAvailable, false);
    assert.equal(toasts.length, 1);
  });
});

describe("CliUpdateService verdict memory", () => {
  it("renders the remembered verdict without asking the channel again", async () => {
    // A fresh host inside the rate-limit window, with the channel unreachable
    // if asked: the state must still show the update (this is the bug where a
    // reload blanked the pill for hours).
    const { service, fetches } = makeService({
      version: "2.0.1",
      registry: new Error("should not be asked"),
      state: {
        "cli.update.lastCheckAt": Date.now(),
        "cli.update.verdict": { installed: "2.0.1", latest: "2.0.5" },
      },
    });
    const state = await service.check();
    assert.equal(fetches(), 0);
    assert.equal(state.updateAvailable, true);
    assert.equal(state.latest, "2.0.5");
  });

  it("asks the channel when no verdict has been remembered yet", async () => {
    const { service, fetches } = makeService({
      version: "2.0.1",
      registry: "2.0.5",
      state: { "cli.update.lastCheckAt": Date.now() },
    });
    const state = await service.check();
    assert.equal(fetches(), 1);
    assert.equal(state.updateAvailable, true);
  });
});

describe("CliUpdateService.update", () => {
  it("runs the CLI's own upgrade and reports the new version", async () => {
    const { service, upgrades, toasts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(upgrades, [[DEFAULT_PROGRAM, "upgrade"]]);
    assert.equal(state.updating, false);
    assert.equal(state.installed, "2.0.5");
    assert.equal(state.updateAvailable, false);
    assert.match(state.result ?? "", /Updated the OpenCode CLI from 2\.0\.1 to 2\.0\.5/);
    assert.equal(toasts.length, 1);
  });

  it("upgrades the CLI the extension itself resolved", async () => {
    // The whole point of running the CLI's own command: whatever binary we would
    // spawn is the one that upgrades itself.
    const { service, upgrades } = makeService({
      version: "2.0.1",
      program: "/home/me/.opencode/bin/opencode",
      versions: ["2.0.1", "2.0.5"],
    });
    await service.check({ manual: true });
    await service.update();
    assert.deepEqual(upgrades, [["/home/me/.opencode/bin/opencode", "upgrade"]]);
  });

  it("ignores a second update while the first is still in flight", async () => {
    let release: () => void = () => undefined;
    const upgradeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, upgrades, restarts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      upgradeGate,
    });
    await service.check({ manual: true });
    const first = service.update();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await service.update();
    assert.equal(upgrades.length, 1, "concurrent update must not spawn a second upgrade");
    assert.equal(second.updating, true);
    release();
    const final = await first;
    assert.equal(upgrades.length, 1);
    assert.equal(restarts.length, 1);
    assert.equal(final.updateAvailable, false);
  });

  it("never stops the service to update, even when the binary is locked", async () => {
    // The CLI keeps a second link to its running image before replacing it, so
    // the stop-first dance is not needed on the update path any more.
    const { service, stops, upgrades } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      locked: true,
    });
    await service.check({ manual: true });
    await service.update();
    assert.deepEqual(stops, []);
    assert.equal(upgrades.length, 1);
  });

  it("refuses when cliPath pins the CLI elsewhere", async () => {
    const { service, upgrades } = makeService({
      version: "2.0.1",
      configuredCliPath: "C:/tools/opencode.exe",
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(upgrades, []);
    assert.match(state.result ?? "", /cliPath is set/);
  });

  it("restarts the service itself once the CLI is updated", async () => {
    const { service, actions, restarts, toasts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(restarts.length, 1);
    assert.equal(actions.length, 0); // nothing left for the user to do
    assert.equal(state.updateAvailable, false);
    assert.match(state.result ?? "", /restarted/);
    assert.match(toasts[0] ?? "", /running the new build/);
  });

  it("leaves a busy service alone and offers the restart instead", async () => {
    const { service, actions, restarts, toasts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      runningSessions: async () => 2,
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(restarts.length, 0); // never kills a live run
    assert.equal(state.updateAvailable, false); // the install itself worked
    assert.match(state.result ?? "", /2 sessions are still running/);
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.label, "Restart service");
    actions[0]!.run();
    assert.equal(restarts.length, 1);
    assert.match(toasts[0] ?? "", /left alone/);
  });

  it("says so when the daemon is not ours to restart", async () => {
    const { service, restarts, toasts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      restartOutcome: { restarted: false, detail: "a fixed server URL is configured" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(restarts.length, 1); // it asked…
    assert.match(state.result ?? "", /The service was not restarted/);
    assert.match(state.result ?? "", /a fixed server URL is configured/);
    assert.doesNotMatch(state.result ?? "", /was restarted, so it is running/);
    assert.match(toasts[0] ?? "", /still running the old build/);
  });

  it("keeps the indicator up when the upgrade fails", async () => {
    const { service } = makeService({
      version: "2.0.1",
      install: { ok: false, detail: "exited with code 1: npm ERR! EPERM" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(state.updateAvailable, true);
    assert.match(state.result ?? "", /failed/);
  });

  it("treats an exit-0 no-op as a skip, not a failure", async () => {
    // `opencode upgrade` exits 0 when its target is already installed, and
    // upstream pins failure to a nonzero exit, so this clears the pill instead
    // of offering the same version forever.
    const { service, restarts, actions } = makeService({ version: "2.0.1" });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(state.updateAvailable, false);
    assert.equal(state.resultTone, "ok");
    assert.equal(restarts.length, 0);
    assert.equal(actions.length, 0);
    assert.match(state.result ?? "", /nothing to install/);
  });

  it("reports the version the CLI actually landed, and records it as latest", async () => {
    // The pill advertised 2.0.5 and the CLI installed 2.0.6: the target is the
    // CLI's to choose now, so both the report and the state follow what landed.
    const { service } = makeService({
      version: "2.0.1",
      registry: "2.0.5",
      versions: ["2.0.1", "2.0.6"],
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.match(state.result ?? "", /from 2\.0\.1 to 2\.0\.6/);
    assert.equal(state.installed, "2.0.6");
    assert.equal(state.latest, "2.0.6");
    assert.equal(state.updateAvailable, false);
  });

  it("retries once when the CLI cannot detect the installation method", async () => {
    // Its own probe is concurrent and timeout-bounded, so under load it reports
    // this instead of installing. One re-run, and a second failure still means
    // failure.
    const { service, upgrades } = makeService({
      version: "2.0.1",
      install: {
        ok: false,
        detail:
          "exited with code 1: ■ Could not detect the installation method. Pass --method to choose how to upgrade OpenCode.",
      },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(upgrades.length, 2);
    assert.equal(state.updateAvailable, true);
    assert.match(state.result ?? "", /failed/);
  });

  it("does not retry a real installer failure", async () => {
    const { service, upgrades } = makeService({
      version: "2.0.1",
      install: { ok: false, detail: "exited with code 1: npm ERR! EPERM" },
    });
    await service.check({ manual: true });
    await service.update();
    assert.equal(upgrades.length, 1);
  });

  it("repairs a reset download from the update service", async () => {
    // Measured 2026-10-27: the CLI's curl installer downloads from
    // registry.npmjs.org and that host can be reset while opencode.ai is fine.
    // The same release is published there, so the update lands instead of
    // leaving the pill up.
    const { service, repairs, upgrades, restarts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      install: {
        ok: false,
        detail:
          "exited with code 1: curl: (35) Recv failure: Connection reset by peer | The OpenCode installer failed",
      },
      repair: { ok: true, detail: "installed opencode-linux-x64.tar.gz", version: "2.0.5" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(repairs, ["repair"]);
    assert.equal(upgrades.length, 1); // the repair replaces the install, not the command
    assert.equal(restarts.length, 1);
    assert.equal(state.updateAvailable, false);
    assert.equal(state.resultTone, "ok");
    assert.match(state.result ?? "", /from 2\.0\.1 to 2\.0\.5/);
  });

  it("explains a reset download when the install is not ours to replace", async () => {
    // An npm, bun, pnpm, yarn or Homebrew install belongs to its package
    // manager, so nothing is overwritten and the message names the real cause
    // instead of quoting curl.
    const { service, repairs } = makeService({
      version: "2.0.1",
      install: {
        ok: false,
        detail: "exited with code 1: curl: (35) Recv failure: Connection reset by peer",
      },
      repair: null,
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(repairs, ["repair"]);
    assert.equal(state.updateAvailable, true);
    assert.match(state.result ?? "", /network or proxy problem/);
  });

  it("repairs a Windows install the CLI refuses without Git Bash", async () => {
    const { service, repairs } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      install: {
        ok: false,
        detail:
          "exited with code 1: Git Bash is required to update OpenCode | Install Git for Windows or set OPENCODE_GIT_BASH_PATH",
      },
      repair: { ok: true, detail: "installed opencode-windows-x64.zip", version: "2.0.5" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(repairs, ["repair"]);
    assert.match(state.result ?? "", /from 2\.0\.1 to 2\.0\.5/);
  });

  it("stops the service so a locked Windows binary can be repaired", async () => {
    // The daemon runs the same exe, so Windows refuses to replace it while the
    // service is up. A repair therefore does what an install does: stop, wait
    // for the file, replace, restart.
    const { service, repairs, stops, restarts } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      locked: true,
      install: {
        ok: false,
        detail:
          "exited with code 1: ECONNRESET: The socket connection was closed unexpectedly | Retry Check your network",
      },
      repair: { ok: true, detail: "installed opencode-windows-x64.zip", version: "2.0.5" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(stops, ["stop"]);
    assert.deepEqual(repairs, ["repair"]);
    assert.equal(restarts.length, 1);
    assert.match(state.result ?? "", /from 2\.0\.1 to 2\.0\.5/);
    assert.equal(state.updateAvailable, false);
  });

  it("does not unlock the binary while sessions are running", async () => {
    const { service, repairs, stops } = makeService({
      version: "2.0.1",
      locked: true,
      runningSessions: async () => 2,
      install: {
        ok: false,
        detail: "exited with code 1: ECONNRESET: The socket connection was closed unexpectedly",
      },
      repair: { ok: true, detail: "installed", version: "2.0.5" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(stops, []);
    assert.deepEqual(repairs, []);
    assert.equal(state.updateAvailable, true);
    assert.match(state.result ?? "", /network or proxy problem/);
  });

  it("does not stop a service it does not own to repair", async () => {
    const { service, repairs, stops } = makeService({
      version: "2.0.1",
      locked: true,
      ownsDaemon: false,
      install: {
        ok: false,
        detail: "exited with code 1: ECONNRESET: The socket connection was closed unexpectedly",
      },
      repair: { ok: true, detail: "installed", version: "2.0.5" },
    });
    await service.check({ manual: true });
    await service.update();
    assert.deepEqual(stops, []);
    assert.deepEqual(repairs, []);
  });

  it("puts the service back when a repair that needed a stop does not land", async () => {
    const { service, restarts } = makeService({
      version: "2.0.1",
      locked: true,
      install: {
        ok: false,
        detail: "exited with code 1: ECONNRESET: The socket connection was closed unexpectedly",
      },
      repair: { ok: false, detail: "npm ERR! code EACCES" },
    });
    await service.check({ manual: true });
    const state = await service.update();
    assert.equal(restarts.length, 1);
    assert.equal(state.updateAvailable, true);
    assert.match(state.result ?? "", /failed/);
  });

  it("does nothing when there is no available update", async () => {
    const { service, upgrades } = makeService({ version: "2.0.5" });
    await service.check({ manual: true });
    const state = await service.update();
    assert.deepEqual(upgrades, []);
    assert.equal(state.updateAvailable, false);
  });
});

describe("CliUpdateService.prepareInstall (Windows lock)", () => {
  it("stops the service when the binary is locked and nothing is running", async () => {
    const { service, stops } = makeService({ version: "2.0.1", locked: true });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, ["stop"]);
    assert.equal(prep.proceed, true);
    assert.equal(prep.stopped, true);
  });

  it("installs directly when nothing holds the binary", async () => {
    const { service, stops } = makeService({ version: "2.0.1" });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, []);
    assert.equal(prep.proceed, true);
    assert.equal(prep.stopped, undefined);
  });

  it("refuses to stop while sessions are running", async () => {
    const { service, stops } = makeService({
      version: "2.0.1",
      locked: true,
      runningSessions: async () => 2,
    });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, []);
    assert.equal(prep.proceed, false);
    assert.match(prep.reason ?? "", /cannot replace the running OpenCode CLI/);
  });

  it("refuses when the service is not ours to stop", async () => {
    const { service, stops } = makeService({
      version: "2.0.1",
      locked: true,
      ownsDaemon: false,
    });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, []);
    assert.equal(prep.proceed, false);
    assert.match(prep.reason ?? "", /does not manage/);
  });

  it("refuses when cliPath pins the CLI elsewhere", async () => {
    const { service, stops } = makeService({
      version: "2.0.1",
      configuredCliPath: "C:/tools/opencode.exe",
    });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, []);
    assert.equal(prep.proceed, false);
    assert.match(prep.reason ?? "", /cliPath is set/);
  });

  it("says so when the service cannot be stopped", async () => {
    const { service, stops } = makeService({
      version: "2.0.1",
      locked: true,
      stop: { stopped: false, detail: "discovery mode leaves the service to someone else" },
    });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, ["stop"]);
    assert.equal(prep.proceed, false);
    assert.match(prep.reason ?? "", /could not be stopped/);
  });

  it("puts the service back when another process keeps the binary locked", async () => {
    // A terminal UI running the same exe holds the lock no matter what the
    // service does; stopping and then abandoning the daemon would be worse.
    const { service, stops, restarts } = makeService({
      version: "2.0.1",
      locked: true,
      waitForFreeOverride: false,
    });
    const prep = await service.prepareInstall();
    assert.deepEqual(stops, ["stop"]);
    assert.equal(prep.proceed, false);
    assert.equal(restarts.length, 1); // put back, not left down
    assert.match(prep.reason ?? "", /Another process is still running/);
  });
});

describe("CliUpdateService.finishInstall", () => {
  it("reports the service running the new build", async () => {
    const { service, restarts, toasts } = makeService({ version: "2.0.5" });
    const state = await service.finishInstall("updated", "2.0.5");
    assert.equal(restarts.length, 1);
    assert.match(state.result ?? "", /running the new build/);
    assert.match(toasts[0] ?? "", /OpenCode CLI updated \(2\.0\.5\)/);
  });

  it("leaves a busy service alone and offers the restart", async () => {
    const { service, restarts, actions, toasts } = makeService({
      version: "2.0.5",
      runningSessions: async () => 3,
    });
    const state = await service.finishInstall("fresh", "2.0.5");
    assert.equal(restarts.length, 0); // never kills a live run
    assert.match(state.result ?? "", /3 sessions are still running/);
    assert.equal(actions[0]?.label, "Restart service");
    assert.match(toasts[0] ?? "", /left alone/);
  });

  it("restores the service after an install that never landed", async () => {
    const { service, restarts, toasts } = makeService({ version: "2.0.5" });
    await service.restoreAfterFailedInstall();
    assert.equal(restarts.length, 1);
    assert.match(toasts[0] ?? "", /restarted on the current build/);
  });
});

describe("CliUpdateService auto update", () => {
  it("upgrades without asking when the setting is on", async () => {
    const { service, upgrades } = makeService({
      version: "2.0.1",
      autoUpdate: true,
      versions: ["2.0.1", "2.0.5"],
    });
    const state = await service.check();
    assert.deepEqual(upgrades, [[DEFAULT_PROGRAM, "upgrade"]]);
    assert.equal(state.installed, "2.0.5");
  });

  it("upgrades an install npm did not create, because the CLI owns the choice", async () => {
    const { service, upgrades } = makeService({
      version: "2.0.1",
      autoUpdate: true,
      program: "/home/me/.opencode/bin/opencode",
      versions: ["2.0.1", "2.0.5"],
    });
    const state = await service.check();
    assert.deepEqual(upgrades, [["/home/me/.opencode/bin/opencode", "upgrade"]]);
    assert.equal(state.updateAvailable, false);
  });

  it("obeys the CLI's own update policy, not just our setting", async () => {
    // The terminal UI reads `update` from the CLI config, so the extension
    // reads the same thing: `auto` installs with our setting off.
    const { service, upgrades } = makeService({
      version: "2.0.1",
      versions: ["2.0.1", "2.0.5"],
      policy: "auto",
    });
    const state = await service.check();
    assert.equal(upgrades.length, 1);
    assert.equal(state.installed, "2.0.5");
    assert.equal(state.updateAvailable, false);
  });

  it("does not even ask the channel when the policy is disable", async () => {
    const { service, fetches, upgrades } = makeService({
      version: "2.0.1",
      policy: "disable",
    });
    const state = await service.check();
    assert.equal(fetches(), 0);
    assert.equal(upgrades.length, 0);
    assert.equal(state.updateAvailable, false);
  });

  it("lets disable beat our own auto-update setting", async () => {
    const { service, fetches, upgrades } = makeService({
      version: "2.0.1",
      autoUpdate: true,
      policy: "disable",
    });
    await service.check();
    assert.equal(fetches(), 0);
    assert.equal(upgrades.length, 0);
  });

  it("still answers a manual check under disable, because that is the user asking", async () => {
    const { service, fetches } = makeService({ version: "2.0.1", policy: "disable" });
    const state = await service.check({ manual: true });
    assert.equal(fetches(), 1);
    assert.equal(state.updateAvailable, true);
    assert.equal(state.latest, "2.0.5");
  });
});

describe("CliUpdateService presence", () => {
  it("offers the install commands and never asks the channel when no CLI exists", async () => {
    const { service, fetches, toasts } = makeService({ version: null });
    const state = await service.check({ manual: true });
    assert.equal(state.problem, "no-cli");
    assert.equal(state.updateAvailable, false);
    assert.equal(fetches(), 0); // no installed version: nothing to compare against
    assert.deepEqual(state.installCommands, ["npm install -g @opencode/cli@latest"]);
    assert.equal(toasts.length, 1);
  });

  it("flags a pre-2.0 CLI as unsupported instead of updatable", async () => {
    const { service, fetches } = makeService({ version: "1.18.31" });
    const state = await service.check({ manual: true });
    assert.equal(state.problem, "unsupported");
    assert.equal(state.installed, "1.18.31");
    assert.equal(state.updateAvailable, false);
    assert.equal(fetches(), 0);
  });

  it("probePresence seeds no-cli without touching the network", async () => {
    const { service, fetches } = makeService({ version: null });
    const state = await service.probePresence();
    assert.equal(state.problem, "no-cli");
    assert.equal(fetches(), 0);
    assert.deepEqual(state.installCommands, ["npm install -g @opencode/cli@latest"]);
  });

  it("probePresence leaves a supported CLI alone", async () => {
    const { service, fetches } = makeService({ version: "2.0.5" });
    const state = await service.probePresence();
    assert.equal(state.problem, undefined);
    assert.equal(fetches(), 0);
  });
});

describe("CliUpdateService.install", () => {
  it("runs the chain and brings the service onto the new build", async () => {
    const { service, restarts, chainCalls } = makeService({ version: null });
    const state = await service.install();
    assert.equal(chainCalls(), 1);
    assert.equal(state.installing, false);
    assert.equal(state.problem, undefined);
    assert.equal(state.installed, "2.0.5");
    assert.equal(state.updateAvailable, false);
    assert.equal(state.resultTone, "ok");
    assert.equal(restarts.length, 1);
    assert.match(state.result ?? "", /installed/);
  });

  it("offers the terminal when the installer needs permission", async () => {
    const { service, actions, toasts } = makeService({
      version: null,
      hasTerminalInstall: true,
      installOutcome: {
        ok: false,
        detail: "exited with code 1: EACCES",
        needsTerminal: true,
        tried: ["npm install -g @opencode/cli@latest"],
      },
    });
    const state = await service.install();
    assert.equal(state.problem, "no-cli");
    assert.equal(state.resultTone, "error");
    assert.match(state.result ?? "", /terminal/);
    assert.equal(actions[0]?.label, "Install in terminal");
    assert.match(toasts[0] ?? "", /terminal/);
  });

  it("keeps the install commands up after a failure so the button can retry", async () => {
    const { service } = makeService({
      version: null,
      installOutcome: {
        ok: false,
        detail: "exited with code 1",
        needsTerminal: false,
        tried: ["npm install -g @opencode/cli@latest"],
      },
    });
    const state = await service.install();
    assert.equal(state.problem, "no-cli");
    assert.deepEqual(state.installCommands, ["npm install -g @opencode/cli@latest"]);
    assert.equal(state.installing, false);
  });

  it("opens the website instead of installing when no method exists", async () => {
    const { service, chainCalls, guideOpens, toasts } = makeService({
      version: null,
      installPlan: [],
    });
    const state = await service.install();
    assert.equal(chainCalls(), 0);
    assert.equal(guideOpens(), 1);
    assert.deepEqual(state.installCommands, []);
    assert.equal(state.installing, false);
    assert.equal(state.problem, "no-cli");
    assert.match(state.result ?? "", /OpenCode website/);
    assert.match(toasts[0] ?? "", /OpenCode website/);
  });

  it("refuses when cliPath pins the CLI elsewhere", async () => {
    const { service, chainCalls } = makeService({
      version: null,
      configuredCliPath: "C:/tools/opencode.exe",
    });
    const state = await service.install();
    assert.equal(chainCalls(), 0);
    assert.match(state.result ?? "", /cliPath is set/);
  });
});
