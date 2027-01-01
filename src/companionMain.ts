/**
 * Standalone companion host process — `dist/companion.js`.
 *
 * Runs the same server as the extension (`./companionCore`) but as a detached
 * background process, so the companion URL keeps answering after every VS Code
 * window closes. The extension spawns this with `detached: true` +
 * `windowsHide: true` (the same proven pattern as the daemon spawn in
 * `./controller`) and then polls `/opencode2/health` for readiness.
 *
 * This file must never import `vscode`: it runs on plain node, outside the
 * extension host. Everything it needs (bind config, CLI paths, settings file
 * location) arrives through argv.
 *
 *   OC2_COMPANION_PASS=secret node dist/companion.js --host 0.0.0.0 --port 12421 \
 *     --user opencode --settings <path> --cli-program <path> [--cli-prefix <arg>...]
 *
 * The password comes from `OC2_COMPANION_PASS`, not argv: a command line is
 * readable by every local user (`ps`, `/proc/<pid>/cmdline`) while a child's
 * environment block is owner-only. `--pass` is still parsed for a payload an
 * older build wrote.
 *
 * `--autostart-dir` points at the start-at-login payload directory
 * (`~/.opencode2/autostart` by default) so the tray can show and toggle the
 * login item without shelling out to the registry.
 *
 * `--stop` writes a shutdown marker instead of killing a PID, because the
 * extension host must not have to guess whether a PID was recycled.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Service, type Endpoint } from "@opencode/client/service";
import { dictatePagePath, voicePagePath } from "./voice";
import { CompanionServer, hasLocalAddress, type CompanionLogger } from "./companionCore";
import { PairDeviceStore } from "./pairDevices";
import { copyToClipboard } from "./clipboard";
import {
  autostartDir as defaultAutostartDir,
  HOST_PASSWORD_ENV,
  readAutostartAttempt,
  readPayload,
  setPayloadEnabled,
} from "./companionAutostart";
import {
  COMPANION_STOP_FILE,
  hostConfigFingerprint,
  persistDisabled,
  runtimeFileOwnedBy,
} from "./companionSettings";
import { createTray, resolveTrayIcon, type TrayAutostart, type TrayHandle } from "./companionTray";
import { registrationFiles } from "./flatpak";
import { isLoopback, type ListenConfig } from "./listenConfig";
import { ensureLoopbackToken } from "./loopbackToken";
import { mergeServiceEnv, readServiceEnv, serviceConfigFiles } from "./serviceEnv";

/** Parsed argv. Unknown flags are ignored so older hosts tolerate new ones. */
interface Args {
  host: string;
  port: number;
  user: string;
  pass: string;
  cors: string[];
  settingsPath?: string;
  /** Payload directory of the start-at-login item (issue/read by the tray). */
  autostartDir?: string;
  cliProgram?: string;
  cliPrefix: string[];
  /** Publish the companion through a public `@opentunnel` hostname. */
  tunnel: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    host: "127.0.0.1",
    port: 12421,
    user: "opencode",
    // The password arrives in the environment (see `HOST_PASSWORD_ENV`), never
    // on the command line: argv is readable by every local user through `ps`
    // and `/proc/<pid>/cmdline`, and this password is the only gate in front of
    // the companion's file and terminal routes. `--pass` is still accepted for
    // a payload written by an older build.
    pass: process.env[HOST_PASSWORD_ENV] ?? "",
    cors: [],
    cliPrefix: [],
    tunnel: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = (): string => argv[++i] ?? "";
    switch (flag) {
      case "--host":
        out.host = next() || "127.0.0.1";
        break;
      case "--port": {
        const n = Number(next());
        out.port = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 12421;
        break;
      }
      case "--user":
        out.user = next() || "opencode";
        break;
      case "--pass":
        out.pass = next();
        break;
      case "--cors":
        out.cors = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--settings":
        out.settingsPath = next() || undefined;
        break;
      case "--autostart-dir":
        out.autostartDir = next() || undefined;
        break;
      case "--cli-program":
        out.cliProgram = next() || undefined;
        break;
      case "--cli-prefix":
        out.cliPrefix.push(next());
        break;
      case "--tunnel":
        out.tunnel = true;
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * Append-only file logger. The host has no VS Code output channel, so the
 * companion writes its own log next to its runtime file and the tray offers
 * "Open log". The file rotates to `<name>.1` once it passes 2 MB so a long-lived
 * host cannot grow it without bound, without adding a dependency.
 *
 * Writes are SYNCHRONOUS on purpose: the host exits with `process.exit(1)` when
 * it cannot bind, and a buffered stream loses exactly the lines that explain
 * why (a missing dependency or a taken port used to leave no log at all, i.e. a
 * silent no-tray-icon failure). Log volume is low — startup, shutdown, one line
 * per SSE open/close and errors — so the synchronous cost is irrelevant.
 */
class FileLog implements CompanionLogger {
  private size = 0;
  private readonly maxBytes = 2 * 1024 * 1024;
  constructor(
    private readonly file: string,
    private readonly debugEnabled: boolean,
  ) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.size = fs.statSync(file).size;
    } catch {
      /* no log yet */
    }
  }

  private write(level: string, message: string, error?: unknown): void {
    const detail =
      error instanceof Error ? error.message : error === undefined ? "" : String(error);
    const line = `${new Date().toISOString()} [${level}] ${message}${detail ? `: ${detail}` : ""}\n`;
    try {
      if (this.size + line.length > this.maxBytes) {
        // Keep one previous log and start a fresh file instead of growing forever.
        try {
          fs.rmSync(`${this.file}.1`, { force: true });
          fs.renameSync(this.file, `${this.file}.1`);
        } catch {
          /* rotation is best effort */
        }
        this.size = 0;
      }
      fs.appendFileSync(this.file, line, "utf8");
      this.size += Buffer.byteLength(line, "utf8");
    } catch {
      /* logging must never take the server down */
    }
  }

  info(message: string): void {
    this.write("info", message);
  }

  debug(message: string, error?: unknown): void {
    if (!this.debugEnabled) return;
    this.write("debug", message, error);
  }

  error(message: string, error?: unknown): void {
    this.write("error", message, error);
  }
}

async function discoverEndpoint(log: CompanionLogger): Promise<Endpoint | undefined> {
  for (const file of registrationFiles()) {
    const found = await Service.discover({ file }).catch((error: unknown) => {
      log.debug(`companion discover ${file} failed`, error);
      return undefined;
    });
    if (found) return found;
  }
  return undefined;
}

/**
 * The daemon's child environment: the process env plus the env the CLI stores
 * for its service (`opencode service set env NAME value`), matching upstream's
 * `{ ...process.env, ...env }`. A bad config must not block the daemon; the log
 * carries the reason. Values are never logged — the block holds API keys.
 */
async function daemonChildEnv(log: CompanionLogger): Promise<NodeJS.ProcessEnv> {
  try {
    const extra = await readServiceEnv(serviceConfigFiles(), (file) =>
      fs.promises.readFile(file, "utf8"),
    );
    if (extra) {
      log.info(`service env: merging ${Object.keys(extra).length} key(s) from the CLI config`);
    }
    return mergeServiceEnv(process.env, extra);
  } catch (error) {
    log.error("service env: config read failed; spawning with process.env", error);
    return process.env;
  }
}

/**
 * Start the shared background daemon the same way the extension does: a
 * detached, hidden `<cli> serve --service`. Duplicated from `./controller`
 * because that module imports `vscode`; the argv contract keeps the two in
 * sync (the extension passes the CLI it already resolved).
 */
function makeDaemonStarter(args: Args, log: CompanionLogger): (() => Promise<void>) | undefined {
  const program = args.cliProgram;
  if (!program) return undefined;
  let lastSpawnAt = 0;
  return async () => {
    const existing = await discoverEndpoint(log);
    if (existing) {
      log.info(`daemon already running at ${existing.url}; not starting another`);
      return;
    }
    // Rapid repeat taps must not stack daemons: give the spawn below time to
    // register before launching another. The caller polls discovery afterwards
    // and reports the failure it actually observes (a 503 on the start route),
    // so this never turns a failed start into a silent success.
    const since = Date.now() - lastSpawnAt;
    if (lastSpawnAt > 0 && since < DAEMON_START_COOLDOWN_MS) {
      log.info(
        `daemon start requested ${since}ms after the last spawn; waiting for it to register`,
      );
      return;
    }
    lastSpawnAt = Date.now();
    const childEnv = await daemonChildEnv(log);
    log.info(`starting daemon: ${program} ${[...args.cliPrefix, "serve", "--service"].join(" ")}`);
    await new Promise<void>((resolve, reject) => {
      try {
        const child = spawn(program, [...args.cliPrefix, "serve", "--service"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          shell: false,
          env: childEnv,
        });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
}

/** How long the *detached* host keeps waiting for a bind address that does not
 * exist yet (mesh/VPN addresses are routinely assigned well after the login
 * item runs; the tray/panel say what it is waiting for meanwhile). */
const BIND_WAIT_MS = 300_000;

/**
 * Window after a daemon spawn during which another start request will not
 * spawn again. Covers a phone tapping "Start Daemon" repeatedly while the
 * first process is still coming up.
 */
const DAEMON_START_COOLDOWN_MS = 15_000;

/**
 * Version of the build this bundle belongs to: `<ext>/dist/companion.js` sits
 * next to `<ext>/package.json`.
 */
function hostVersion(): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof raw.version === "string" ? raw.version : undefined;
  } catch {
    return undefined;
  }
}

function configFromArgs(
  args: Args,
  password: string = args.pass,
  generatedPassword = false,
): ListenConfig {
  return {
    enabled: true,
    hostname: args.host,
    port: args.port,
    username: args.user,
    password,
    ...(generatedPassword ? { generatedPassword: true } : {}),
    cors: args.cors,
    tunnel: args.tunnel,
  };
}

function runtimeDir(settingsPath: string | undefined): string {
  return settingsPath ? path.dirname(settingsPath) : path.join(os.homedir(), ".opencode2");
}

/**
 * Start-at-login state for the tray.
 *
 * Read from the payload the extension writes — the tray cannot write VS Code
 * settings, so it must never claim a state it cannot produce. It *can* flip the
 * payload, which the extension adopts on the next activation (the documented
 * reconciliation rule in `./companionAutostart`).
 */
function autostartTrayState(dir: string): TrayAutostart {
  const file = readPayload(dir);
  if (!file) {
    return {
      available: false,
      enabled: false,
      tooltip: "Set this up in VS Code: OpenCode companion settings",
    };
  }
  if (!file.enabled) {
    return {
      available: true,
      enabled: false,
      tooltip: "The companion does not start at login — click to enable",
    };
  }
  const attempt = readAutostartAttempt(dir);
  const failed = attempt && !attempt.ok && attempt.reason !== "disabled";
  return {
    available: true,
    enabled: true,
    tooltip: failed
      ? `Starts at login, but the last launch failed (${attempt?.reason ?? "unknown"})`
      : "The companion starts at login — click to disable",
  };
}

function writeRuntimeFile(dir: string, payload: Record<string, unknown>): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "companion.json"), JSON.stringify(payload, null, 2), "utf8");
  } catch {
    /* status file is a convenience; never fatal */
  }
}

function clearRuntimeFile(dir: string, pid: number): void {
  const file = path.join(dir, "companion.json");
  try {
    const raw = fs.readFileSync(file, "utf8");
    // Only remove the file we wrote: a host being replaced clears its own
    // record, never the pid file a freshly spawned sibling just wrote.
    if (!runtimeFileOwnedBy(raw, pid)) return;
    fs.rmSync(file, { force: true });
  } catch {
    /* nothing to clear */
  }
}

/**
 * Turn companion mode OFF in the user's settings via the shared, unit-tested
 * helper (see `./companionSettings` for why this cannot use JSON.parse).
 */
function persistCompanionOff(settingsPath: string, log: CompanionLogger): boolean {
  return persistDisabled(settingsPath, log, fs);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dir = runtimeDir(args.settingsPath);
  const log = new FileLog(path.join(dir, "companion.log"), true);
  const version = hostVersion();
  // The config this process bakes in at launch. Recorded in the runtime file so
  // the supervisor can replace a host whose settings have since changed (a host
  // never re-reads its argv).
  // A no-password loopback host uses the same private local token as the
  // extension host, read from the shared runtime directory (never env/payload).
  let effectivePass = args.pass;
  let generatedPassword = false;
  if (!effectivePass && isLoopback(args.host) && !args.tunnel) {
    const token = ensureLoopbackToken(dir);
    if (token) {
      effectivePass = token;
      generatedPassword = true;
    }
  }
  const launchConfig = configFromArgs(args, effectivePass, generatedPassword);
  const fingerprint = hostConfigFingerprint(launchConfig);

  const server = new CompanionServer({
    log,
    discoverEndpoint: () => discoverEndpoint(log),
    endpointHeaders: (endpoint) => Service.headers(endpoint as Endpoint),
    startDaemon: makeDaemonStarter(args, log),
    pairDeviceStore: new PairDeviceStore(path.join(dir, "pairing-devices.json")),
    // The optional voice page: a static asset of the extension, resolved from
    // this bundle's directory so both host modes serve the same file.
    voicePagePath: voicePagePath(__dirname),
    dictatePagePath: dictatePagePath(__dirname),
    notify: (message) => log.error(`notify: ${message}`),
    // At logon a mesh/VPN address may not exist yet (Tailscale et al.); the
    // login item has nobody to report to, so wait it out instead of dying.
    waitForAddressMs: BIND_WAIT_MS,
    hostVersion: version,
    // The bundle path this process is running from. The extension compares it
    // against its installed path so "up to date" is provable, not inferred from
    // a version string an old folder could also carry.
    hostScript: __filename,
    // Read at request time, never captured: the tray is created after the server
    // starts (it must not appear before the port answers), so a captured value
    // would report "no tray" for a host that has one.
    trayActive: () => tray?.active === true,
    // The tunnel (when enabled) keeps its token/key/cert beside the host's
    // runtime files, never in the user's home.
    tunnelHome: dir,
  });

  let tray: TrayHandle | undefined;
  let shuttingDown = false;
  const shutdown = (reason: string, persistOff: boolean): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`shutting down (${reason})`);
    tray?.kill();
    if (persistOff && args.settingsPath) persistCompanionOff(args.settingsPath, log);
    void server.stop().finally(() => {
      clearRuntimeFile(dir, process.pid);
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT", false));
  process.on("SIGTERM", () => shutdown("SIGTERM", false));
  // A detached process on Windows can lose its parent silently; the marker
  // file lets the tray/extension ask for a clean stop without PID guessing.
  try {
    fs.watch(dir, (_event, filename) => {
      if (filename === COMPANION_STOP_FILE) {
        try {
          fs.rmSync(path.join(dir, COMPANION_STOP_FILE), { force: true });
        } catch {}
        shutdown("stop-marker", false);
      }
    });
  } catch {
    /* watch is best-effort; SIGTERM still works */
  }

  // A configured address that is not on the machine yet (mesh/VPN still coming
  // up) is worth publishing before the wait: the extension uses `state` to tell
  // "still starting, waiting for the tunnel" from "nothing is running", and to
  // avoid spawning a second host that would fight for the port later.
  const missing = hasLocalAddress(args.host) ? undefined : args.host;
  if (missing) {
    log.info(`waiting for ${missing} to be assigned (mesh/VPN not up yet)`);
    writeRuntimeFile(dir, {
      state: "waiting",
      pid: process.pid,
      version,
      script: __filename,
      config: fingerprint,
      bind: args.host,
      port: args.port,
      waitingFor: missing,
      checkedAt: Date.now(),
    });
  }

  await server.start(launchConfig);
  if (!server.isRunning) {
    log.error("companion host failed to start; exiting");
    process.exit(1);
  }
  // A host that did not bind is a DUPLICATE, not a server. `doStart` treats
  // `EADDRINUSE` (and a probe that finds a live companion) as a silent reuse,
  // which is right for an in-process window listener and wrong here: this
  // process would own no socket while still writing its own pid into
  // `companion.json` and creating a second tray icon, so the real host becomes
  // unnameable for stop/replace and the user sees the companion "open" twice.
  // Measured live 2026-11-03: three hosts per burst, one bind, three trays.
  if (!server.ownsPort) {
    log.info(
      `another companion already serves ${server.url ?? `port ${args.port}`}; ` +
        `exiting as a duplicate (pid ${process.pid})`,
    );
    process.exit(0);
  }

  writeRuntimeFile(dir, {
    state: "ready",
    pid: process.pid,
    version,
    script: __filename,
    bind: args.host,
    port: args.port,
    startedAt: server.startedAtMs ?? Date.now(),
    dialUrls: server.dialUrls,
    dialReachable: server.dialReachable,
    tunnel: server.tunnelState,
    config: fingerprint,
  });
  log.info(
    `companion host ready (pid ${process.pid}) at ${server.url ?? "?"}; ` +
      `dial: ${server.dialUrls.map((d) => `${d.url} (${d.label})`).join(", ") || "none"}`,
  );

  // Tray last: the icon must never appear before the server is actually
  // listening, or clicking it would report a URL that is not up yet.
  const autostartDirPath = args.autostartDir ?? defaultAutostartDir();
  // Resolved when asked, never cached: an address that was valid at startup can
  // be gone by the time someone copies it (and the tray no longer displays any
  // address at all — that display is what users copied from).
  const resolvePhoneUrl = (): string | undefined => {
    const urls = server.refreshDialAddresses();
    return urls[0]?.url;
  };
  tray = createTray({
    bind: args.host,
    port: args.port,
    copyDir: dir,
    resolvePhoneUrl,
    onCopyPhoneUrl: (url) => {
      void copyToClipboard(url, { spawn, log }).then((copied) => {
        if (copied) log.info(`tray: copied ${url}`);
      });
    },
    autostart: autostartTrayState(autostartDirPath),
    onToggleAutostart: () => {
      const current = readPayload(autostartDirPath);
      if (!current) return;
      const next = !current.enabled;
      setPayloadEnabled(autostartDirPath, next, "tray");
      log.info(`tray: start at login ${next ? "enabled" : "disabled"}`);
      tray?.setAutostart(next, autostartTrayState(autostartDirPath).tooltip);
    },
    iconPath: resolveTrayIcon(process.env.OC2_EXTENSION_ROOT ?? path.resolve(__dirname, "..")),
    onDisable: (reason) => shutdown(`tray-${reason}`, true),
    onOpenLog: () => {
      const logFile = path.join(dir, "companion.log");
      // `start` is the most portable "open with the OS default app" without
      // pulling in an `open`/`xdg-open` dependency.
      try {
        const cmd =
          process.platform === "win32"
            ? ["cmd.exe", ["/c", "start", "", logFile]]
            : process.platform === "darwin"
              ? ["open", [logFile]]
              : ["xdg-open", [logFile]];
        const child = spawn(cmd[0] as string, cmd[1] as string[], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.once("error", (err) => log.error("open log failed", err));
        child.unref();
      } catch (error) {
        log.error("open log threw", error);
      }
    },
    log,
  });
  if (!tray.active) log.error("tray icon unavailable; companion still serving");
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  try {
    process.stderr.write(`companion host fatal: ${message}\n`);
  } catch {}
  process.exit(1);
});
