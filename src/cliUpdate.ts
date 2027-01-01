/**
 * Is the OpenCode CLI on this machine current?
 *
 * Pure and dependency-free apart from an injectable fetcher, so the comparison
 * and the "should we bother the user" rules stay unit-testable in plain node.
 * The caller (extension.ts) owns the VS Code prompt; this module only decides.
 */

/** npm package that ships the released OpenCode CLI (the channel's default). */
export const CLI_PACKAGE = "@opencode/cli";

/**
 * Where the Install button sends a machine with no supported install method.
 *
 * The docs page opens on the per-platform install tabs. It is only a pointer:
 * the extension never tries to supply a missing prerequisite (no Node, no bash).
 */
export const CLI_INSTALL_GUIDE_URL = "https://opencode.ai/docs/";

/**
 * Release channel we ask about, plus the artifact variant and distribution.
 *
 * These mirror what the CLI bakes into its own build (`packages/cli/src/version.ts`
 * on the v2 branch: `OPENCODE_CHANNEL` and `OPENCODE_ARTIFACT`, whose source
 * default is `"cli"`). The channel is a build-time choice upstream, not something
 * a client picks, and other channels exist (`dev`, `beta`, `next`, `prod`), but
 * every non-`latest` build of the v2 line is versioned `0.0.0-*`, which
 * `MIN_CLI_VERSION` already treats as unsupported, so the two can only agree here.
 *
 * The distribution is `npm` because that is the only view we need. The CLI asks
 * `homebrew` just for a brew-owned binary (`/Cellar/opencode-beta/` or
 * `/Cellar/opencode-v2/`) and `npm` for every other method, curl included, so this
 * URL is the one the CLI asks in every case but one. Both views are published by
 * the SAME CI run (measured 2026-10-01: identical `run_id` and sha), so their
 * versions cannot drift, and the pill only has to be roughly right in any case:
 * the CLI resolves the release itself when it runs.
 */
export const CLI_CHANNEL = "latest";
export const CLI_VARIANT = "cli";
export const CLI_DISTRIBUTION = "npm";

/**
 * The release-channel endpoint. VERIFIED LIVE 2026-09-22:
 *   GET .../latest/cli/npm?current=2.0.11
 *   -> { channel: "latest", name: "cli", distribution: "npm", version: "2.0.12",
 *        metadata: { package: "@opencode/cli" }, active: true, minimum: false }
 *
 * It answers with the version AND the package to install. We read only the
 * version: the package is what the CLI resolves for itself when it runs the
 * upgrade. `minimum`/`active` are deliberately ignored: their meaning is not
 * documented, and inventing a forced-update rule from them would be a guess.
 */
export function cliChannelUrl(current: string): string {
  return `https://opencode.ai/update/api/${CLI_CHANNEL}/${CLI_VARIANT}/${CLI_DISTRIBUTION}?current=${encodeURIComponent(current)}`;
}

/** Don't re-check more than once every four hours on automatic runs. */
export const CLI_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000;

export interface CliUpdateFetcher {
  (url: string): Promise<unknown>;
}

export type CliUpdateDecision =
  | { kind: "up-to-date"; installed: string; latest: string }
  | { kind: "update-available"; installed: string; latest: string }
  | { kind: "unknown"; reason: "no-installed" | "no-latest" };

/**
 * Pull a version out of whatever `--version` printed. The CLI answers
 * `opencode v2.0.1`, older builds answered `0.0.0-beta-19059`, and some
 * installers print the bare version.
 */
export function parseVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(raw);
  return match?.[0];
}

interface ParsedVersion {
  readonly numbers: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

function parseParts(version: string): ParsedVersion | undefined {
  // Build metadata (`+abc`) is ignored, not a prerelease: only `-` starts one.
  const withoutBuild = version.split("+", 1)[0] ?? "";
  const dash = withoutBuild.indexOf("-");
  const core = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
  const prerel = dash >= 0 ? withoutBuild.slice(dash + 1) : undefined;
  const nums = core.split(".");
  if (nums.length !== 3) return undefined;
  const numbers = nums.map((n) => (/^\d+$/.test(n) ? Number(n) : Number.NaN));
  if (numbers.some((n) => Number.isNaN(n))) return undefined;
  return {
    numbers: [numbers[0]!, numbers[1]!, numbers[2]!],
    prerelease: prerel === undefined || prerel.length === 0 ? [] : prerel.split("."),
  };
}

/**
 * Semver ordering: -1 / 0 / 1. Build metadata is ignored, a prerelease sorts
 * below its release, and an unparseable version sorts lowest so a malformed
 * `--version` can never claim to be newer than the registry.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseParts(a);
  const pb = parseParts(b);
  if (!pa || !pb) {
    if (!pa && !pb) return 0;
    return !pa ? -1 : 1;
  }
  for (let i = 0; i < 3; i++) {
    const diff = pa.numbers[i]! - pb.numbers[i]!;
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1; // release > prerelease
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1; // shorter prerelease sorts lower
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1; // numeric identifiers sort below alphanumeric
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Decide from the installed and registry versions. Latest wins on a tie. */
export function decideCliUpdate(input: { installed?: string; latest?: string }): CliUpdateDecision {
  const installed = parseVersion(input.installed);
  const latest = parseVersion(input.latest);
  if (!installed) return { kind: "unknown", reason: "no-installed" };
  if (!latest) return { kind: "unknown", reason: "no-latest" };
  return compareVersions(installed, latest) < 0
    ? { kind: "update-available", installed, latest }
    : { kind: "up-to-date", installed, latest };
}

/**
 * Oldest CLI this extension can drive.
 *
 * A V1 `opencode` resolves and prints a version, so without this gate it would
 * read as a normal "update available" rather than "you are on the wrong
 * major". Anything below this is treated as not-installed: the sidebar offers
 * the install button, and the update path stays out of the way.
 */
export const MIN_CLI_VERSION = "2.0.0";

export type CliPresence =
  | { kind: "missing" }
  | { kind: "unsupported"; installed: string }
  | { kind: "ok"; installed: string };

/**
 * Is a supported CLI on this machine? `missing` covers "no binary resolved at
 * all"; `unsupported` is a real binary older than `MIN_CLI_VERSION`.
 */
export function decideCliPresence(installed: string | undefined): CliPresence {
  const parsed = parseVersion(installed);
  if (!parsed) return { kind: "missing" };
  if (compareVersions(parsed, MIN_CLI_VERSION) < 0) {
    return { kind: "unsupported", installed: parsed };
  }
  return { kind: "ok", installed: parsed };
}

/**
 * Automatic checks are rate limited; a manual "Check CLI Updates" always runs.
 */
export function shouldCheckCliUpdate(
  lastCheckAt: number | undefined,
  now: number,
  intervalMs: number = CLI_UPDATE_INTERVAL_MS,
): boolean {
  if (typeof lastCheckAt !== "number" || !Number.isFinite(lastCheckAt)) return true;
  if (lastCheckAt > now) return true; // clock moved backwards: re-check once
  return now - lastCheckAt >= intervalMs;
}

/**
 * What a post-install poll should conclude.
 *
 * A terminal-hosted `npm install` gives no completion signal, so the extension
 * re-resolves the CLI and compares snapshots. `keep-waiting` covers both
 * "nothing resolved yet" and "the same version is still there" (npm has not
 * replaced it yet); only the first-ever resolve or a version change is a real
 * signal that the command finished.
 */
export function cliInstallProgress(
  before: { version?: string } | undefined,
  after: { version?: string } | undefined,
): "keep-waiting" | "fresh" | "updated" {
  if (!after) return "keep-waiting";
  if (before === undefined) return "fresh";
  // Both versions must be readable to prove npm replaced anything; a missing
  // version on either side is not evidence of a change.
  if (
    before.version !== undefined &&
    after.version !== undefined &&
    after.version !== before.version
  ) {
    return "updated";
  }
  return "keep-waiting";
}

/**
 * Which order an npm install of the CLI needs around a running service.
 *
 * Windows keeps a running image locked, and the daemon executes the
 * package-internal `opencode.exe` that npm has to replace, so npm fails with
 * EBUSY/EPERM unless the service stops first. POSIX can unlink a running binary
 * and needs nothing. A service we do not own cannot be stopped, and a restart
 * would end live runs, so both are `blocked` - the caller says why.
 */
export function chooseUpdateOrder(input: {
  /** The resolved CLI binary is locked by a running process right now. */
  locked: boolean;
  /** This extension may stop and start the service. */
  ownsDaemon: boolean;
  runningSessions: number;
}): "direct" | "stop-first" | "blocked" {
  if (!input.locked) return "direct";
  if (!input.ownsDaemon) return "blocked";
  if (input.runningSessions > 0) return "blocked";
  return "stop-first";
}

/**
 * Arguments for the CLI's own upgrade: `opencode upgrade`, with no target.
 *
 * The CLI owns both halves. `Updater.method()` probes which package manager owns
 * the binary, and a missing target makes it resolve the release itself through
 * the SAME channel endpoint this extension asks (`Updater.latest()`), so the two
 * can only disagree by a release published between our check and the click. That
 * is deliberate: the version in the pill is advisory, and what lands is what the
 * channel says when the CLI asks. `--method` is deliberately absent: our own
 * guess was coarser than the CLI's probe, and it exits with a clear "pass
 * --method" error when it genuinely cannot tell. READ THE V2 BRANCH before
 * changing this: the pre-GA line's `upgrade` is a different command that prompts
 * on stdin and installs the wrong package (see docs/MEMORY.md).
 */
export function upgradeArgsFor(): string[] {
  return ["upgrade"];
}

/**
 * Drop VT control sequences and carriage returns from captured CLI output.
 *
 * The CLI renders its own upgrade with clack, so a captured failure arrives as
 * spinner frames and colour codes. Without this, the last lines we quote back to
 * the user are unreadable. Pairs with the plain-punctuation rule in the docs:
 * nothing that reaches a notice bar may carry escapes.
 */
export function stripAnsi(value: string): string {
  return value
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

/**
 * Install methods this machine can actually run, in the order we try them.
 *
 * npm is first because it is what the extension itself uses everywhere else.
 * bun/pnpm/yarn cover Node users on every platform, with Vite+ (`vp`) as the
 * other Node manager the CLI's own updater supports. AUR (`paru`) and `mise`
 * from the website are not offered in-app: `opencode upgrade` does not support
 * them, so a binary installed that way could not keep itself updated here.
 * brew and the official curl script are POSIX-only, and the curl script is only
 * offered when bash is also present (it is a `curl | bash` pipe). WinGet is the
 * Windows-native method the
 * OpenCode site itself recommends, and the CLI's own updater detects a WinGet
 * install (`%LOCALAPPDATA%\Microsoft\WinGet\Packages\Anomaly.OpenCode_*`) and
 * upgrades it through `winget upgrade`. Every command installs the current
 * release, so a fresh install can never drift from the channel.
 */
export type InstallManager = "npm" | "bun" | "pnpm" | "yarn" | "vp" | "winget" | "brew" | "curl";

export interface CliInstallOption {
  manager: InstallManager;
  /** What to call the method in a tooltip ("npm", "Homebrew", ...). */
  label: string;
  command: string;
}

/**
 * The npm command that installs one known release.
 *
 * Pinned rather than `@latest` because this is the fallback used when the CLI
 * could not ask its own channel: the extension already knows the version from
 * its own lookup, so npm only has to fetch that tarball. `--force` mirrors what
 * the CLI's own updater passes for this artifact (`Updater.upgrade` on the v2
 * branch), so the package's postinstall can replace the existing binary.
 */
export function npmInstallCommand(version: string): string {
  // Validate here too, not only at the call site: this string goes to a
  // terminal/shell, and the helper is exported.
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`npmInstallCommand: invalid version '${version}'`);
  }
  return `npm install -g --force ${CLI_PACKAGE}@${version}`;
}

export function installCommandsFor(
  platform: NodeJS.Platform,
  available: readonly InstallManager[],
): CliInstallOption[] {
  const has = (m: InstallManager): boolean => available.includes(m);
  const out: CliInstallOption[] = [];
  if (has("npm")) {
    out.push({ manager: "npm", label: "npm", command: `npm install -g ${CLI_PACKAGE}@latest` });
  }
  if (has("bun")) {
    out.push({
      manager: "bun",
      label: "bun",
      command: `bun install -g --trust ${CLI_PACKAGE}@latest`,
    });
  }
  if (has("pnpm")) {
    out.push({
      manager: "pnpm",
      label: "pnpm",
      command: `pnpm add -g --allow-build=${CLI_PACKAGE} ${CLI_PACKAGE}@latest`,
    });
  }
  if (has("yarn")) {
    out.push({ manager: "yarn", label: "yarn", command: `yarn global add ${CLI_PACKAGE}@latest` });
  }
  if (has("vp")) {
    out.push({ manager: "vp", label: "Vite+", command: `vp install -g ${CLI_PACKAGE}` });
  }
  if (platform === "win32" && has("winget")) {
    out.push({
      manager: "winget",
      label: "WinGet",
      command:
        "winget install --id Anomaly.OpenCode --exact --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity",
    });
  }
  if (platform !== "win32" && has("brew")) {
    out.push({
      manager: "brew",
      label: "Homebrew",
      command: "brew install anomalyco/tap/opencode-v2",
    });
  }
  if (platform !== "win32" && has("curl")) {
    out.push({
      manager: "curl",
      label: "the install script",
      command: "curl -fsSL https://opencode.ai/v2/install | bash",
    });
  }
  return out;
}

/**
 * A failure that happened on the wire, not on this machine.
 *
 * The CLI's `curl` installer downloads the platform package from
 * `registry.npmjs.org` with plain curl (see `Updater.upgrade` on the v2 branch),
 * so a proxy, VPN, firewall or a filtered network turns a normal update into a
 * TLS reset while `opencode.ai` stays reachable. Measured 2026-10-27 as
 * `curl: (35) Recv failure: Connection reset by peer` on Linux, and reproduced
 * in-house against the same host. Worth recognising because it is the one class
 * of failure that a different download source fixes, and because telling the
 * user their install is broken would be wrong.
 *
 * Matched against the tail we already strip and quote, so the curl exit codes
 * are the primary signal and the wording is the fallback for other tools.
 */
const NETWORK_FAILURE =
  /curl: \((?:5|6|7|16|18|28|35|52|55|56|92)\)|connection reset by peer|connection was reset|recv failure|could not resolve host|name or service not known|operation timed out|network is unreachable|ssl connect error|unexpected eof|ec(?:onnreset|onnrefused|ontimedout)|enotfound|eai_again|\btimed? ?out\b|socket hang up/i;

export function isNetworkFailure(detail: string): boolean {
  return NETWORK_FAILURE.test(detail);
}

/**
 * What a network-class update failure says, instead of quoting curl at the user.
 *
 * Deliberately does not name one host: measured failures now cover both the
 * release channel itself (the CLI's Bun fetch answering `ECONNRESET`, Windows,
 * 2026-10-28) and the npm registry the `curl` installer downloads from, so a
 * message that blamed the registry was wrong for half of them.
 */
export function networkFailureMessage(detail: string): string {
  return `OpenCode CLI update failed: the CLI could not finish its download, which is a network or proxy problem rather than a broken install. Retry when the network allows it (${detail}).`;
}

/**
 * The CLI refusing to update a `curl`-owned binary on Windows without Git Bash.
 *
 * Its `installerBash()` looks for `bash` (or Git's), and fails outright when
 * there is none, because the official installer is a shell script. Our own
 * download needs no shell at all, so this is repairable in exactly the same way
 * as a reset connection.
 */
export function isCurlInstallerBlocked(detail: string): boolean {
  return /Git Bash is required/i.test(detail);
}

/**
 * Ask the release channel which version is current for `current`.
 *
 * Returns the version, or undefined when the channel cannot be reached or
 * answers something unusable: an update check is never worth an error. The
 * `metadata.package` the channel also sends is deliberately not returned: it
 * named what an npm install would install, and that judgement belongs to the
 * CLI now (`upgradeArgsFor`). Requiring a field we do not act on could only
 * reject an answer we could have used.
 */
export async function fetchChannelRelease(
  fetcher: CliUpdateFetcher,
  current: string,
  url: string = cliChannelUrl(current),
): Promise<string | undefined> {
  try {
    const body = (await fetcher(url)) as { version?: unknown } | null | undefined;
    const version = body?.version;
    if (typeof version !== "string" || version.length === 0) return undefined;
    return version;
  } catch {
    return undefined;
  }
}
