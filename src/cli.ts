import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { flatpakHost, isFlatpak, isPosix } from "./flatpak";
import { pathProbeCommand, wellKnownCliLocations } from "./locations";
import {
  CLI_PACKAGE,
  cliInstallProgress,
  decideCliPresence,
  installCommandsFor,
  isNetworkFailure,
  noInstallMethodMessage,
  npmInstallCommand,
  stripAnsi,
  type CliInstallOption,
  type InstallManager,
} from "./cliUpdate";
import { isExecutableLocked } from "./cliLock";
import {
  UPDATE_POLICY_FILES,
  resolveUpdatePolicy,
  updatePolicyConfigDirs,
  type UpdatePolicy,
} from "./updatePolicy";
import {
  artifactTarget,
  installArtifactCli,
  isCurlOwned,
  isUnderNpmGlobal,
  type ArtifactInstallResult,
} from "./opencodeDownload";
import { Log } from "./log";

/**
 * Resolves the OpenCode V2 CLI into something Node can actually spawn.
 *
 * Windows reality: npm installs `.cmd` shims that child_process refuses to
 * execute directly (EINVAL since the 2024 patch). We resolve the REAL binary
 * behind the shim and fall back to `cmd /c <shim>` only when no real binary
 * exists.
 *
 * Flatpak reality: VS Code running as a Flatpak is sandboxed — host binaries,
 * filesystem paths, and PATH are all isolated. We detect the sandbox and
 * escape it with `flatpak-spawn --host` so the CLI is found and runs on the
 * host system where it was installed.
 */
export interface ResolvedCli {
  /** Absolute program to spawn (an .exe, or cmd.exe for shim fallback). */
  readonly program: string;
  /** Arguments inserted before the service subcommand. */
  readonly prefixArgs: string[];
  /** Human-friendly command for terminals/status display. */
  readonly display: string;
  readonly version?: string;
  /**
   * `program` with symlinks resolved, when it differs. POSIX npm global
   * installs are reached through a bin symlink (`/usr/local/bin/opencode` ->
   * `../lib/node_modules/@opencode/cli/bin/opencode`), and only the real path
   * reveals that the install is npm-managed.
   */
  readonly realPath?: string;
}

const CANDIDATE_NAMES = ["opencode", "opencode2"] as const;

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function run(program: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 10_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

/** Wrapped/escaped run for host commands (Flatpak-aware). */
function runHost(program: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const [head = program, ...rest] = flatpakHost([program, ...args]);
  return run(head, rest);
}

function isRealExe(p: string): boolean {
  return /\.exe$/i.test(p);
}

/** All PATH hits for a command name (cross-platform, Flatpak-aware). */
function whereAll(name: string): Promise<string[]> {
  return new Promise((resolve) => {
    if (!isPosix()) {
      execFile("where.exe", [name], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
        if (error) return resolve([]);
        resolve(
          stdout
            .toString()
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0),
        );
      });
      return;
    }
    // POSIX: prefer host lookup when sandboxed; otherwise local shell. The
    // probe itself is `command -v <name>` (see `pathProbeCommand`): the old
    // `-a` flag made every POSIX shell fail the builtin, so this returned no
    // hits at all and the install chain saw an empty manager list.
    const probe = isFlatpak()
      ? ["flatpak-spawn", "--host", "sh", "-lc", pathProbeCommand(name)]
      : ["sh", "-lc", pathProbeCommand(name)];
    execFile(probe[0]!, probe.slice(1), { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) return resolve([]);
      resolve(
        stdout
          .toString()
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0),
      );
    });
  });
}

async function queryVersion(resolved: ResolvedCli): Promise<string | undefined> {
  try {
    const { stdout } = await runHost(resolved.program, [...resolved.prefixArgs, "--version"]);
    return stdout.trim().split(/\r?\n/, 1)[0] || undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort realpath: undefined when it cannot be resolved or is unchanged. */
function realPathOf(p: string): string | undefined {
  try {
    const real = fs.realpathSync(p);
    return real === p ? undefined : real;
  } catch {
    return undefined;
  }
}

/** Build a spawnable descriptor from any candidate file path. */
function describeCandidate(candidate: string): ResolvedCli | undefined {
  const expanded = expandHome(candidate);
  // In Flatpak we cannot stat host paths directly; existence was already
  // validated via the host `command -v`. Return the host path as-is and let
  // flatpak-spawn handle execution.
  if (isFlatpak()) {
    return expanded ? { program: expanded, prefixArgs: [], display: expanded } : undefined;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;

  if (isRealExe(expanded)) {
    return { program: expanded, prefixArgs: [], display: expanded };
  }
  // .cmd / .bat shim -> route through cmd.exe. Prefer a sibling .exe
  // when it exists — spawning node/.exe directly is truly hidden (CREATE_NO_WINDOW
  // fully suppresses conhost), while cmd.exe can still flash briefly. This
  // mirrors wellKnownCliLocations prioritization but also handles PATH hits.
  if (/\.cmd$/i.test(expanded) || /\.bat$/i.test(expanded)) {
    const siblingExe = expanded.replace(/\.(cmd|bat)$/i, ".exe");
    try {
      const s = fs.statSync(siblingExe);
      if (s.isFile()) {
        return { program: siblingExe, prefixArgs: [], display: siblingExe };
      }
    } catch {
      /* no sibling exe — fall through to cmd wrapper */
    }
    // No sibling exe — try to parse shim and spawn node directly to avoid
    // cmd.exe flash. npm shims are `@"%~dp0\node.exe" "%~dp0\node_modules\...\bin\..." %*`
    // Fallback to cmd.exe only if parsing fails.
    try {
      const content = fs.readFileSync(expanded, "utf8");
      // Extract quoted target like "%~dp0\node_modules\opencode-ai\bin\opencode"
      const m = content.match(/"%~dp0\\([^"]+)"/);
      if (m?.[1]) {
        const shimDir = path.dirname(expanded);
        const target = path.join(shimDir, m[1].replace(/\//g, path.sep));
        try {
          const ts = fs.statSync(target);
          if (ts.isFile()) {
            // Find node.exe that the shim would have used (%~dp0\node.exe)
            const nodeExe = path.join(shimDir, "node.exe");
            let nodeProg: string | undefined;
            try {
              if (fs.statSync(nodeExe).isFile()) nodeProg = nodeExe;
            } catch {
              /* no bundled node — use PATH node */
            }
            // If we have a JS file, spawn via node directly for true hidden start
            if (/\.js$/i.test(target) || !/\.exe$/i.test(target)) {
              const node = nodeProg ?? "node";
              return { program: node, prefixArgs: [target], display: expanded };
            }
            return { program: target, prefixArgs: [], display: expanded };
          }
        } catch {
          /* target not found */
        }
      }
    } catch {
      /* read failed — fall through */
    }
    return {
      program: "cmd.exe",
      // /d = no AutoRun, /s = handle quoted command correctly, /c = run then terminate
      // Quoting the shim path handles spaces in APPDATA; /s ensures the quotes are stripped correctly
      prefixArgs: ["/d", "/s", "/c", `"${expanded}"`],
      display: expanded,
    };
  }
  // POSIX: resolved binaries are extension-less (ELF or shebang script) and
  // node spawns them natively. Require the exec bit so random same-named
  // files don't pass; the old unconditional rejection here made CLI
  // resolution impossible everywhere off-Windows.
  if (isPosix()) {
    try {
      fs.accessSync(expanded, fs.constants.X_OK);
    } catch {
      return undefined;
    }
    return { program: expanded, prefixArgs: [], display: expanded };
  }
  // Windows leftovers that are neither exe nor cmd/bat shims: unusable.
  return undefined;
}

/**
 * Describe a candidate and attach its symlink-free path when it differs.
 *
 * POSIX package managers link their bin into a shared directory
 * (`/usr/local/bin/opencode` -> `../lib/node_modules/@opencode/cli/bin/...`),
 * so the symlink tells you nothing about how the CLI was installed; the real
 * path does. Windows npm shims are already resolved inside `describeCandidate`.
 */
function describe(candidate: string): ResolvedCli | undefined {
  const resolved = describeCandidate(candidate);
  if (!resolved) return undefined;
  const real = realPathOf(resolved.program);
  return real ? { ...resolved, realPath: real } : resolved;
}

/**
 * Resolve the OpenCode CLI. Order:
 *  1. explicit `opencode2.cliPath`
 *  2. PATH hits for `opencode` (the released CLI), real exes before shims
 *  3. well-known install locations (npm layout on Windows; `~/.local/bin`,
 *     `~/.npm-global/bin`, `~/.opencode/bin`, `~/bin`, `/usr/local/bin`,
 *     `/usr/bin` on POSIX — covers installs a GUI-launched editor's PATH
 *     never sees)
 *  4. PATH hits for legacy `opencode2`, the pre-GA beta binary name that
 *     installed side by side with V1
 */
/**
 * Under Flatpak the sandbox cannot stat host paths, so the symlink-free path
 * has to come from the host (`readlink -f`). Without it the npm-managed check
 * sees only `/usr/local/bin/opencode` and refuses to offer the update for a
 * perfectly normal npm install.
 */
async function withHostRealPath(cli: ResolvedCli): Promise<ResolvedCli> {
  if (!isFlatpak() || cli.realPath !== undefined) return cli;
  try {
    const { stdout } = await run("flatpak-spawn", ["--host", "readlink", "-f", cli.program]);
    const real = stdout.trim();
    return real.length > 0 && real !== cli.program ? { ...cli, realPath: real } : cli;
  } catch {
    return cli; // no host readlink available: fall back to the path we have
  }
}

export async function resolveCli(log: Log): Promise<ResolvedCli | undefined> {
  const configured = vscode.workspace
    .getConfiguration("opencode2")
    .get<string>("cliPath", "")
    .trim();
  const names: string[] = configured ? [configured] : [...new Set<string>([...CANDIDATE_NAMES])];

  // Explicit absolute/relative path: try it directly before PATH lookup.
  if (configured) {
    const direct = describe(expandHome(configured));
    if (direct) {
      const version = await queryVersion(direct);
      if (version !== undefined) {
        log.debug(`cli resolved (explicit): ${direct.program} (${version})`);
        return withHostRealPath({ ...direct, version });
      }
    }
  }

  for (const name of names) {
    const found = await whereAll(name);
    // prefer real exes over shims within PATH hits
    for (const hit of found.filter(isRealExe)) {
      const d = describe(hit);
      if (d) {
        const version = await queryVersion(d);
        if (version !== undefined) {
          log.debug(`cli resolved (exe): ${d.program} (${version})`);
          return withHostRealPath({ ...d, version });
        }
      }
    }
    for (const hit of found.filter((h) => !isRealExe(h))) {
      const d = describe(hit);
      if (d) {
        const version = await queryVersion(d);
        if (version !== undefined) {
          log.debug(`cli resolved (shim via ${d.program}): ${hit} (${version ?? "?"})`);
          return withHostRealPath({ ...d, version });
        }
      }
    }
    // well-known install locations the build may have dropped the CLI into
    for (const exe of wellKnownCliLocations(name)) {
      const d = describe(exe);
      if (d) {
        const version = await queryVersion(d);
        if (version !== undefined) {
          log.debug(`cli resolved (known location): ${d.program} (${version})`);
          return withHostRealPath({ ...d, version });
        }
      }
    }
    if (configured) break; // explicit path was tried; do not fall back silently
  }

  log.warn("no usable OpenCode CLI found");
  return undefined;
}

/** Spawn argv for an arbitrary CLI invocation, escaping Flatpak if needed. */
export function spawnArgvHost(cli: ResolvedCli, ...args: string[]): string[] {
  return flatpakHost([cli.program, ...cli.prefixArgs, ...args]);
}

/**
 * Run a shell command in a dedicated terminal. Flatpak needs the host shell:
 * the integrated terminal lives inside the sandbox, where a global npm install
 * would be invisible to our host-side resolution.
 */
export function runInTerminal(log: Log, command: string, name = "OpenCode: CLI install"): void {
  const terminal = vscode.window.createTerminal({ name });
  terminal.show();
  terminal.sendText(isFlatpak() ? `flatpak-spawn --host bash -lc '${command}'` : command, true);
  log.info(`started in terminal '${name}': ${command}`);
}

/** Global npm install/update command for the released CLI. */
export function globalInstallCommand(): string {
  return `npm install -g ${CLI_PACKAGE}@latest`;
}

/**
 * Can this machine fetch the standalone build from the update service?
 *
 * Needs `curl` and `tar`, both of which ship with Windows 10+ and every POSIX
 * we support, and a target the channel publishes. This is the path for a
 * machine with no package manager at all (a fresh Windows install has no Node),
 * and the repair path for a curl-owned CLI whose installer cannot reach the npm
 * registry. No shell is involved, so it cannot be broken by the user's shell.
 */
export async function artifactInstallAvailable(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!artifactTarget({ platform, arch: process.arch, avx2: true, musl: false })) return false;
  const [curl, tar] = await Promise.all([whereAll("curl"), whereAll("tar")]);
  return curl.length > 0 && tar.length > 0;
}

/**
 * Install the standalone build the update service publishes.
 *
 * Returns undefined when this machine cannot do it (no curl or tar), so callers
 * can tell "not applicable" from "tried and failed"; a failed attempt comes back
 * as an outcome whose detail is worth showing.
 */
async function tryArtifactInstall(
  log: Log,
  tried: string[],
  onAttempt?: (command: string, index: number, total: number) => void,
): Promise<CliInstallOutcome | undefined> {
  if (!(await artifactInstallAvailable().catch(() => false))) return undefined;
  const command = "download the standalone build from opencode.ai (curl + tar)";
  const index = tried.length;
  tried.push(command);
  onAttempt?.(command, index, index + 1);
  log.info(`installing the OpenCode CLI from the update service: ${command}`);
  const result: ArtifactInstallResult = await installArtifactCli().catch((error: unknown) => ({
    ok: false,
    detail: error instanceof Error ? error.message : String(error),
  }));
  const after = await resolveCli(log).catch(() => undefined);
  if (result.ok && after && decideCliPresence(after.version).kind === "ok") {
    log.info(`OpenCode CLI installed from the update service (${after.version ?? "?"})`);
    return {
      ok: true,
      command,
      detail: result.detail,
      needsTerminal: false,
      tried,
      version: after.version,
    };
  }
  log.warn(`the update-service download did not produce a usable CLI: ${result.detail}`);
  return {
    ok: false,
    command,
    detail: result.detail,
    needsTerminal: false,
    tried,
    version: after?.version,
  };
}

/**
 * Repair a CLI the official installer owns, using the same release from the
 * update service instead of the npm registry.
 *
 * This exists because the CLI's own `upgrade` cannot: when it detects the
 * `~/.opencode/bin` layout it runs the official script, which downloads its
 * platform package from registry.npmjs.org. Where that host is reset the update
 * fails while opencode.ai is fine, which is exactly the network this download
 * avoids. Only the installer's own layout is touched: an npm, bun, pnpm, yarn or
 * Homebrew install belongs to its package manager and is left alone. On Windows
 * a running image cannot be replaced, so a locked binary is refused rather than
 * half-written.
 */
export async function repairCurlOwnedCli(
  log: Log,
  cli: ResolvedCli,
): Promise<{ ok: boolean; detail: string; version?: string } | undefined> {
  if (!isCurlOwned(cli.program)) {
    log.debug(`CLI repair not applicable: ${cli.program} is not the installer's own binary`);
    return undefined;
  }
  if (process.platform === "win32" && isExecutableLocked(cli.program)) {
    log.info("CLI repair skipped: the installed binary is locked by a running process");
    return undefined;
  }
  if (!(await artifactInstallAvailable().catch(() => false))) {
    log.info("CLI repair skipped: curl and tar are not both available");
    return undefined;
  }
  log.warn(`CLI update: repairing ${cli.program} from the OpenCode update service`);
  const result = await installArtifactCli().catch((error: unknown) => ({
    ok: false,
    detail: error instanceof Error ? error.message : String(error),
  }));
  if (!result.ok) return { ok: false, detail: result.detail };
  const after = await resolveCli(log).catch(() => undefined);
  return { ok: after?.version !== undefined, detail: result.detail, version: after?.version };
}

/** `npm prefix -g`, through the shell so Windows' `npm.cmd` can run. */
async function runShellCapture(command: string): Promise<string | undefined> {
  const [program = "", ...args] = shellArgv(command);
  return new Promise((resolve) => {
    execFile(program, args, { timeout: 15_000, windowsHide: true }, (error, stdout) => {
      resolve(error ? undefined : stdout.toString());
    });
  });
}

let npmGlobalPrefixCache: string | undefined;

/** The npm global prefix, so we can tell whether npm owns the resolved CLI. */
async function npmGlobalPrefix(): Promise<string | undefined> {
  if (npmGlobalPrefixCache) return npmGlobalPrefixCache;
  const stdout = await runShellCapture("npm prefix -g");
  const prefix = stdout?.trim();
  if (!prefix) return undefined;
  npmGlobalPrefixCache = prefix;
  return prefix;
}

/**
 * Reinstall an npm-owned CLI at a known version.
 *
 * The fallback for a machine where the CLI cannot reach its own update service:
 * measured 2026-10-27 on Windows, where the CLI's Bun `fetch` answered
 * `ECONNRESET ... The socket connection was closed unexpectedly` for the release
 * channel while the extension's own Node lookup of the same URL worked. npm has
 * its own network stack and the user's configured registry or mirror, so it can
 * still land the release, and it replaces the same package rather than creating
 * a second copy. Only an install under the npm global prefix is ever touched;
 * pnpm, bun, yarn and Homebrew installs are left to their own tools.
 */
export async function repairNpmOwnedCli(
  log: Log,
  cli: ResolvedCli,
  target: string | undefined,
): Promise<{ ok: boolean; detail: string; version?: string } | undefined> {
  if (!target) {
    log.debug("CLI repair not applicable: no release version is known to pin");
    return undefined;
  }
  const prefix = await npmGlobalPrefix();
  // The resolved program may be node.exe or cmd.exe (a shim), so also check
  // the real path, display path and any absolute path carried in prefixArgs.
  const candidates = [cli.realPath, cli.program, cli.display, ...cli.prefixArgs].flatMap(
    (value) => {
      if (typeof value !== "string") return [];
      const cleaned = value
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .replace(/^'(.*)'$/, "$1");
      return path.isAbsolute(cleaned) ? [cleaned] : [];
    },
  );
  if (!isUnderNpmGlobal(cli.program, prefix, process.platform, candidates)) {
    log.debug(`CLI repair not applicable: ${cli.program} is not under the npm global prefix`);
    return undefined;
  }
  const command = npmInstallCommand(target);
  log.warn(
    `CLI update: the CLI could not reach its release channel, so npm installs ${target} instead (${command})`,
  );
  const run = await runHiddenCommand(command);
  if (!run.ok) return { ok: false, detail: run.detail };
  const after = await resolveCli(log).catch(() => undefined);
  return { ok: after?.version !== undefined, detail: run.detail, version: after?.version };
}

/**
 * Repair the CLI after its own updater failed on the wire.
 *
 * Ownership decides the route, never the reverse: the official installer's
 * binary is replaced from the update service, an npm-owned one is handed back to
 * npm, and anything else answers undefined so it keeps belonging to its own
 * tool. Reached only for a network-class failure (or the Windows "Git Bash is
 * required" one), and only after the caller has freed a locked binary.
 */
export async function repairCliForUpdate(
  log: Log,
  cli: ResolvedCli,
  target: string | undefined,
): Promise<{ ok: boolean; detail: string; version?: string } | undefined> {
  if (isCurlOwned(cli.program)) return repairCurlOwnedCli(log, cli);
  return repairNpmOwnedCli(log, cli, target);
}

/**
 * Which install methods exist on this machine, so a fresh install never tries
 * a package manager that is not there. Windows only ever has the Node
 * managers; the docs list no supported Windows package manager.
 */
export async function availableInstallManagers(
  platform: NodeJS.Platform = process.platform,
): Promise<InstallManager[]> {
  const names: InstallManager[] =
    platform === "win32"
      ? ["npm", "bun", "pnpm", "yarn"]
      : ["npm", "bun", "pnpm", "yarn", "brew", "curl"];
  const found: InstallManager[] = [];
  for (const name of names) {
    const hits = await whereAll(name);
    if (hits.length > 0) found.push(name);
  }
  return found;
}

/**
 * The directories the CLI may keep its global config in, most specific first.
 *
 * The location rules live in `updatePolicy.ts` (pure and unit-tested); this
 * wrapper only tells it whether we are inside a Flatpak sandbox.
 */
function updatePolicyDirs(): string[] {
  return updatePolicyConfigDirs(process.env, os.homedir(), isFlatpak());
}

/** One config document, read through the host shell under Flatpak. */
async function readConfigText(file: string): Promise<string | undefined> {
  if (isFlatpak()) {
    try {
      const { stdout } = await runHost("cat", [file]);
      return stdout;
    } catch {
      return undefined;
    }
  }
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch {
    // A missing or unreadable config is "no opinion", never an error: reading a
    // policy must not be able to break an update check.
    return undefined;
  }
}

/**
 * Read the CLI's own `update` policy, mirroring what its terminal UI does.
 *
 * Same three file names, same order, last one that answers wins, and `notify`
 * when none does (that default lives in `automaticUpdateMode`). An explicit
 * `OPENCODE_CONFIG_DIR` wins over the XDG default, exactly as upstream.
 */
export async function readUpdatePolicy(log: Log): Promise<UpdatePolicy | undefined> {
  const dirs = updatePolicyDirs();
  const texts: (string | undefined)[] = [];
  for (const name of UPDATE_POLICY_FILES) {
    let text: string | undefined;
    for (const dir of dirs) {
      text = await readConfigText(path.join(dir, name));
      if (text !== undefined) break;
    }
    texts.push(text);
  }
  const policy = resolveUpdatePolicy(texts);
  log.debug(`CLI update policy: ${policy ?? "unset (notify)"} (${dirs.join(", ")})`);
  return policy;
}

/** Last few non-empty output lines, prefixed for a one-line detail. */
function tailOf(output: string): string {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-6);
  return lines.length > 0 ? `: ${lines.join(" | ")}` : "";
}

/** The shell invocation for a command string, Flatpak-aware. */
function shellArgv(command: string): string[] {
  if (isFlatpak()) return ["flatpak-spawn", "--host", "bash", "-lc", command];
  if (process.platform === "win32") return ["cmd.exe", "/d", "/s", "/c", command];
  return ["sh", "-lc", command];
}

/**
 * Run an argv in a hidden child.
 *
 * Deliberately not a terminal: an install runs while the sidebar is open, so
 * this must not steal focus or flash a console window. Flatpak must escape the
 * sandbox for the same reason terminal installs do - a global install inside it
 * lands where host-side CLI resolution will never see it. Detached so the
 * install survives a window reload, and unref'd so host teardown never waits on
 * it.
 *
 * No shell sits between us and the program, which is what the CLI's own
 * `upgrade` needs: its arguments must reach the binary unquoted, and the Flatpak
 * escape is already applied to the argv by `spawnArgvHost`.
 */
export function runHiddenArgv(argv: string[]): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const [program = "", ...args] = argv;
    const child = spawn(program, args, { windowsHide: true, detached: true });
    child.unref();
    let output = "";
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString()).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error: Error) =>
      resolve({ ok: false, detail: `could not run the installer: ${error.message}` }),
    );
    child.on("close", (code: number | null) =>
      resolve({
        ok: code === 0,
        detail:
          code === 0 ? "install finished" : `exited with code ${code ?? "?"}${tailOf(output)}`,
      }),
    );
  });
}

/**
 * Run an install command string in a hidden child (see `runHiddenArgv`).
 *
 * The fresh-install chain needs a shell because it runs one command line per
 * package manager; the update path does not, and calls `runHiddenArgv` directly.
 */
export function runHiddenCommand(command: string): Promise<{ ok: boolean; detail: string }> {
  return runHiddenArgv(shellArgv(command));
}

export interface CliInstallOutcome {
  ok: boolean;
  /** The command that produced this outcome (the last one tried on failure). */
  command?: string;
  detail: string;
  /** A permission failure only an interactive terminal can answer. */
  needsTerminal: boolean;
  /** Every command attempted, in order. */
  tried: string[];
  version?: string;
}

/**
 * Install the released CLI from scratch, trying each package manager this
 * machine has until one lands a supported binary. A manager that is present
 * but fails falls through to the next; a permission failure stops the chain,
 * because no other manager fixes a root-owned prefix and the interactive
 * terminal is the one path that can answer a sudo prompt.
 */
export async function installCliHidden(
  log: Log,
  onAttempt?: (option: CliInstallOption, index: number, total: number) => void,
): Promise<CliInstallOutcome> {
  const managers = await availableInstallManagers();
  const options = installCommandsFor(process.platform, managers);
  const tried: string[] = [];
  let lastDetail = "no install method succeeded";
  let sawNetworkFailure = false;
  for (let i = 0; i < options.length; i++) {
    const option = options[i]!;
    onAttempt?.(option, i, options.length);
    tried.push(option.command);
    log.info(`installing OpenCode CLI (${option.label}): ${option.command}`);
    const run = await runHiddenCommand(option.command);
    lastDetail = run.detail;
    const after = await resolveCli(log).catch(() => undefined);
    if (run.ok && after && decideCliPresence(after.version).kind === "ok") {
      log.info(`OpenCode CLI installed via ${option.label} (${after.version ?? "?"})`);
      return {
        ok: true,
        command: option.command,
        detail: run.detail,
        needsTerminal: false,
        tried,
        version: after.version,
      };
    }
    if (/EACCES|EPERM|permission denied|access is denied/i.test(run.detail)) {
      log.warn(`OpenCode CLI install needs a terminal (${option.label}): ${run.detail}`);
      return {
        ok: false,
        command: option.command,
        detail: run.detail,
        needsTerminal: true,
        tried,
        version: after?.version,
      };
    }
    if (isNetworkFailure(run.detail)) sawNetworkFailure = true;
    log.warn(`OpenCode CLI install via ${option.label} did not land: ${run.detail}`);
  }
  // Nothing to run at all (a fresh Windows install has no Node, and the
  // official script is bash-only), or every manager that exists failed on the
  // wire: the standalone build needs only curl and tar, which the OS ships.
  let attempted = options[options.length - 1]?.command;
  if (options.length === 0 || sawNetworkFailure) {
    const artifact = await tryArtifactInstall(log, tried, (command, index, total) =>
      onAttempt?.({ manager: "curl", label: "the standalone build", command }, index, total),
    );
    if (artifact?.ok) return artifact;
    if (artifact) {
      lastDetail = artifact.detail;
      attempted = artifact.command ?? attempted;
    }
  }
  return {
    ok: false,
    command: attempted,
    detail:
      options.length === 0 && lastDetail === "no install method succeeded"
        ? noInstallMethodMessage()
        : lastDetail,
    needsTerminal: false,
    tried,
  };
}

/** How often the post-install watcher re-resolves the CLI. */
const CLI_INSTALL_POLL_MS = 3000;
/**
 * How long to watch. npm can be slow on a cold cache or a slow link, and the
 * user is watching the terminal meanwhile; nothing depends on the outcome.
 */
const CLI_INSTALL_WAIT_MS = 180_000;

export interface InstallCliOptions {
  /**
   * Called before the terminal runs. The caller decides whether the service
   * must stop first (Windows locks the running binary) and returns
   * `proceed: false` with a reason to abort.
   */
  prepare?: () => Promise<{ proceed: boolean; reason?: string; stopped?: boolean }>;
  /**
   * Called once the install changed the CLI on disk, so the caller can bring
   * the service onto the new build. One path for a first install (no service
   * existed) and an update (the service may need a real restart).
   */
  onReady?: (outcome: "fresh" | "updated", version?: string) => Promise<void>;
  /**
   * Called when the install window expires and `prepare` had stopped the
   * service: leaving it stopped would be worse than the failed install.
   */
  onGiveUp?: () => Promise<void>;
}

/**
 * Wait for the CLI that `npm install -g` just started to appear (or change
 * version), then hand off.
 *
 * A terminal gives no exit signal, so this polls `resolveCli` instead. The
 * point is that the user does nothing after the install: the caller starts the
 * service and reveals the sidebar as soon as the binary lands.
 */
async function watchForCliInstall(
  log: Log,
  before: ResolvedCli | undefined,
  stoppedBefore: boolean,
  onReady?: (outcome: "fresh" | "updated", version?: string) => Promise<void>,
  onGiveUp?: () => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + CLI_INSTALL_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CLI_INSTALL_POLL_MS));
    const after = await resolveCli(log).catch(() => undefined);
    const progress = cliInstallProgress(before, after);
    if (progress === "keep-waiting" || !after) continue;
    log.info(`cli install: resolved ${after.display} (${after.version ?? "?"})`);
    if (!onReady) {
      void vscode.window.showInformationMessage(
        progress === "updated"
          ? `OpenCode CLI updated${after.version ? ` (${after.version})` : ""}.`
          : `OpenCode CLI installed${after.version ? ` (${after.version})` : ""}. Starting the background service...`,
      );
      return;
    }
    try {
      await onReady(progress, after.version);
      log.info("cli install: hand-off complete");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log.error("cli install: automatic start failed", error);
      void vscode.window.showErrorMessage(
        `OpenCode CLI is installed, but bringing the service up failed: ${msg}`,
      );
    }
    return;
  }
  log.warn("cli install: no CLI change observed after the install window");
  if (stoppedBefore) {
    if (onGiveUp) await onGiveUp().catch(() => undefined);
    return;
  }
  // Only a fresh install needs a nudge: a user who already had a CLI saw the
  // install result in the terminal they are watching.
  if (before === undefined) {
    void vscode.window.showWarningMessage(
      "Still no OpenCode CLI found. Check the terminal output for install errors.",
    );
  }
}

/**
 * Install/update the OpenCode CLI in a terminal, then bring the service onto the
 * new build.
 *
 * The install runs in the integrated terminal (not a hidden child) because it
 * must stay interactive: the user can watch progress, answer a sudo prompt and
 * retry, none of which a hidden child can do. The method comes from the same
 * plan the hidden chain uses (npm -> bun -> pnpm -> yarn -> brew -> install
 * script), so a machine with no npm still gets a command that can work: on a
 * fresh Raspberry Pi OS that is the official install script, which needs only
 * curl and tar. A terminal gives no completion signal, so the watcher above
 * detects the result by re-resolving the CLI.
 */
export async function installCli(log: Log, options: InstallCliOptions = {}): Promise<void> {
  const managers = await availableInstallManagers().catch(() => []);
  const planned = installCommandsFor(process.platform, managers);
  // With no package manager at all there is no terminal command worth running
  // on Windows (the official script is bash-only, and npm does not exist). The
  // standalone build from the update service needs only curl and tar, so it is
  // downloaded here instead of asking the user to install Node first.
  const download = planned.length === 0 && (await artifactInstallAvailable().catch(() => false));
  if (planned.length === 0 && !download) {
    log.warn("CLI install: nothing on this machine can install it");
    void vscode.window.showErrorMessage(`OpenCode CLI install failed: ${noInstallMethodMessage()}`);
    return;
  }
  const method: CliInstallOption = planned[0] ?? {
    manager: "curl",
    label: "the standalone build",
    command: "download from opencode.ai",
  };
  const command = method.command;
  const how = download
    ? "from the standalone build on opencode.ai"
    : method.manager === "curl"
      ? "with the official install script"
      : `globally via ${method.label} (${CLI_PACKAGE}@latest)`;
  const choice = await vscode.window.showInformationMessage(
    `Install the OpenCode CLI ${how}?`,
    "Install",
    "Cancel",
  );
  if (choice !== "Install") return;
  // Snapshot before the terminal runs: only a version change proves the command
  // finished, and only a first-ever resolve is a fresh install.
  const before = await resolveCli(log).catch(() => undefined);
  let stopped = false;
  if (options.prepare) {
    const prep = await options.prepare().catch((error: unknown) => ({
      proceed: false,
      stopped: false,
      reason: error instanceof Error ? error.message : String(error),
    }));
    if (!prep.proceed) {
      if (prep.reason) void vscode.window.showWarningMessage(prep.reason);
      return;
    }
    stopped = prep.stopped === true;
  }
  if (download) {
    void vscode.window.showInformationMessage(
      "Downloading the OpenCode CLI from opencode.ai. The extension brings the service up on its own when it finishes.",
    );
    const artifact = await tryArtifactInstall(log, []);
    if (!artifact?.ok) {
      const why = artifact?.detail ?? "the download could not start";
      log.warn(`OpenCode CLI standalone download failed: ${why}`);
      if (stopped && options.onGiveUp) await options.onGiveUp().catch(() => undefined);
      void vscode.window.showErrorMessage(`OpenCode CLI install failed: ${why}`);
      return;
    }
    void watchForCliInstall(log, before, stopped, options.onReady, options.onGiveUp);
    return;
  }
  runInTerminal(log, command);
  void vscode.window.showInformationMessage(
    `${method.manager === "curl" ? "The install script" : method.label} is running in the terminal below. Answer any prompt it shows; the extension brings the service up on its own when the install finishes.`,
  );
  void watchForCliInstall(log, before, stopped, options.onReady, options.onGiveUp);
}
