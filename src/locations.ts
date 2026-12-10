import * as os from "node:os";
import * as path from "node:path";

/**
 * Well-known install locations for the OpenCode CLI binary, per platform.
 *
 * PATH search (`command -v`) misses CLI's installed in user-prefix or
 * script-installer directories that a GUI-launched editor never inherits
 * (launchers give the app a minimal PATH; shell profile exports don't apply).
 * These fallbacks cover the common Linux/macOS locations in addition to the
 * Windows npm layout.
 *
 * Kept free of the `vscode` import so it stays unit-testable in plain node.
 * The platform is injectable so every branch is testable on any machine.
 */
export function wellKnownCliLocations(
  name: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (name !== "opencode2" && name !== "opencode") return [];
  const bin = platform === "win32" ? `${name}.exe` : name;
  const out: string[] = [];

  if (platform === "win32") {
    // The official installer's directory, and where this extension's own
    // standalone download puts the binary (`src/opencodeDownload.ts`). A Git
    // Bash `curl -fsSL https://opencode.ai/v2/install | bash` on Windows lands
    // here too, so this is not only our own copy. USERPROFILE is what the
    // installer's $HOME means on Windows; homedir() covers a stripped env.
    const home = env.USERPROFILE ?? os.homedir();
    out.push(
      path.join(home, ".opencode", "bin", `${name}.exe`),
      path.join(home, ".opencode", "bin", `${name}.cmd`),
    );
    // npm layout under %APPDATA%\npm - where `npm i -g @opencode/cli` drops
    // the real binaries next to the cmd shims. GUI-launched VS Code
    // often has a minimal PATH without %APPDATA%\npm, so we must probe
    // both the real binaries and the shim fallback. Prefer real exes — the
    // shim path via cmd.exe can still flash a conhost window despite
    // windowsHide (see src/controller.ts startHiddenService).
    // When APPDATA is unset there is no npm root — probe nothing rather
    // than resolving a bogus relative "npm" dir.
    const appData = env.APPDATA;
    const npmRoot = appData ? path.join(appData, "npm") : undefined;
    if (npmRoot === undefined) return [...new Set(out)];
    out.push(
      // Direct npm bin (real exe when npm creates it, or shim-adjacent)
      path.join(npmRoot, `${name}.exe`),
      path.join(npmRoot, `${name}.cmd`),
      // Package-internal binaries (both package names, both exe + extensionless)
      path.join(npmRoot, "node_modules", "@opencode", "cli", "bin", `${name}.exe`),
      path.join(npmRoot, "node_modules", "@opencode", "cli", "bin", name),
      path.join(npmRoot, "node_modules", "opencode-ai", "bin", `${name}.exe`),
      path.join(npmRoot, "node_modules", "opencode-ai", "bin", name),
      // Legacy/alternate exe names at package roots (covers different npm versions)
      path.join(npmRoot, "node_modules", "@opencode", "cli", "bin", bin),
      path.join(npmRoot, "node_modules", "opencode-ai", "bin", bin),
    );
    // Deduplicate while preserving order
    return [...new Set(out)];
  }

  // POSIX: user installs (bare ~/bin, XDG ~/.local/bin, npm user prefix
  // ~/.npm-global, the opencode installer's ~/.opencode) then system dirs.
  const home = os.homedir();
  out.push(
    path.join(home, ".local", "bin", bin),
    path.join(home, ".npm-global", "bin", bin),
    path.join(home, ".opencode", "bin", bin),
    path.join(home, "bin", bin),
    path.join("/usr/local/bin", bin),
    path.join("/usr/bin", bin),
  );
  return out;
}

/**
 * The POSIX command that reports where a name on PATH lives.
 *
 * `command -v <name>` and NOTHING else, deliberately. The `command` builtin
 * accepts only `-p`, `-v` and `-V` in POSIX shells, so the `-a` this used to
 * carry (an "all hits" idea borrowed from `type -a`) makes the whole builtin
 * fail with "invalid option" or "illegal option" and produce no output at all.
 *
 * Measured 2026-09-30 on a fresh Raspberry Pi OS (aarch64, curl present):
 * `sh -lc 'command -v -a curl'` exits 2 on bash and prints
 * "illegal option -a" on busybox ash, so `availableInstallManagers()` came
 * back empty on EVERY POSIX host. The Install button could therefore never
 * install the CLI on Linux or macOS, and the only message a user ever saw was
 * "none of npm, bun, pnpm, yarn, brew or curl is on PATH". Existing installs
 * were unaffected because `resolveCli` also probes `wellKnownCliLocations`,
 * which is why the failure went unnoticed.
 *
 * Any flag added here must be re-measured against dash, bash and ash first,
 * and it must keep working through `flatpak-spawn --host`, which runs this in
 * the host's own shell.
 */
export function pathProbeCommand(name: string): string {
  return `command -v ${name}`;
}
