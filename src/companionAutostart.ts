/**
 * Start-at-login artifacts for the detached companion host.
 *
 * One user-level login entry per account points at a tiny boot bundle in
 * `~/.opencode2/autostart/`, which launches the same detached host
 * (`dist/companion.js`) the extension spawns — so the phone keeps working
 * after a reboot with no VS Code window ever opened.
 *
 * Three rules this module exists to enforce:
 *  - The payload directory is **profile-independent**. `globalStorage` is
 *    per-profile (VS Code derives it from the profile location) while a login
 *    entry is per-user, so storing the payload there would let one profile
 *    silently repoint another profile's entry. `~/.opencode2` is also the
 *    host's documented fallback runtime dir (`companionMain.runtimeDir`).
 *  - **Ambiguity means "do nothing".** A missing payload, `enabled:false`, an
 *    unreadable schema or a missing bundle are all silent no-ops with a
 *    recorded reason — never "start something unexpected", never an orphan.
 *  - **Identifiers are frozen.** Entry names/value names/paths are constants
 *    plus an explicit legacy list, so a future rename can't leave an old entry
 *    behind that double-starts hosts.
 *
 * Nothing here may import `vscode` or any runtime package: the copied boot
 * bundle runs on plain node outside the extension host, and the whole module
 * is unit-tested in plain node.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ListenConfig } from "./listenConfig";

/** Schema of the payload file. Bump only for a breaking field change. */
export const AUTOSTART_SCHEMA = 1;

/** Frozen artifact base names (never rename in place — add to LEGACY_*). */
export const AUTOSTART_ARGS_FILE = "companion.args.json";
export const AUTOSTART_BOOT_FILE = "companion-boot.js";
export const AUTOSTART_VBS_FILE = "companion-boot.vbs";
export const AUTOSTART_ATTEMPT_FILE = "last-attempt.json";

/** Windows: `HKCU\...\CurrentVersion\Run` value name. */
export const AUTOSTART_WIN_RUN_VALUE = "OpenCode2Companion";
/** Windows: names older installs may have left behind (swept on enable/disable). */
export const AUTOSTART_LEGACY_WIN_RUN_VALUES: readonly string[] = [];

/** macOS: LaunchAgent label + file name (`~/Library/LaunchAgents`). */
export const AUTOSTART_LAUNCH_AGENT_LABEL = "com.opencode2.companion";
/** Linux: `~/.config/autostart` entry file name. */
export const AUTOSTART_DESKTOP_FILE = "opencode2-companion.desktop";

/** Directory holding every autostart artifact for this user. */
export function autostartDir(home: string = os.homedir()): string {
  return path.join(home, ".opencode2", "autostart");
}

export interface AutostartPaths {
  dir: string;
  args: string;
  boot: string;
  vbs: string;
  attempt: string;
}

export function autostartPaths(dir: string = autostartDir()): AutostartPaths {
  return {
    dir,
    args: path.join(dir, AUTOSTART_ARGS_FILE),
    boot: path.join(dir, AUTOSTART_BOOT_FILE),
    vbs: path.join(dir, AUTOSTART_VBS_FILE),
    attempt: path.join(dir, AUTOSTART_ATTEMPT_FILE),
  };
}

/**
 * The path a login entry must name on a platform.
 *
 * Windows needs the `.vbs` shim in between (silent launch + env), everywhere
 * else the registration carries program + env itself so it names the boot
 * bundle. One definition, used both when registering and when checking that an
 * existing entry still points at *this* payload — they drifted apart once and
 * the entry ran the wrong file.
 */
export function autostartEntryRef(
  env: Pick<AutostartEnv, "platform">,
  paths: AutostartPaths,
): string {
  return env.platform === "win32" ? paths.vbs : paths.boot;
}

/** Who last wrote the payload — decides which side wins a disagreement. */
export type AutostartWriter = "extension" | "tray";

/** The payload file: the artifact truth the login entry executes. */
export interface AutostartPayload {
  schema: number;
  /** Off means the entry is a no-op (artifacts kept for a cheap re-enable). */
  enabled: boolean;
  updatedBy: AutostartWriter;
  updatedAt: number;
  /** Absolute path to the detached host bundle to execute. */
  script: string;
  /** Runtime that executes `script` (VS Code's electron binary, or node). */
  program: string;
  /** Host argv (see `buildHostArgs`). */
  args: string[];
  /**
   * Environment the boot bundle adds when it spawns the host (see `hostEnv`).
   * This is where the companion password travels: argv is readable by every
   * local user through `ps` / `/proc/<pid>/cmdline`, and this payload file is
   * written owner-only (`0600`).
   */
  env?: Record<string, string>;
  /** Extension install dir for `script` (tray icon + `node_modules`). */
  extensionRoot: string;
  /** Directory node resolves `systray` from (`NODE_PATH`). */
  nodePath: string;
  /** Parent of the versioned extension dirs — recovers after an update. */
  extensionsRoot: string;
}

export function encodePayload(payload: AutostartPayload): string {
  return JSON.stringify(payload, null, 2);
}

/**
 * Parse a payload defensively. Unknown fields are ignored (forward
 * compatibility); an unknown schema or a malformed field means "no payload",
 * which the boot bundle treats as a silent no-op.
 */
export function decodePayload(raw: string): AutostartPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const p = parsed as Record<string, unknown>;
  if (p.schema !== AUTOSTART_SCHEMA) return undefined;
  if (typeof p.enabled !== "boolean") return undefined;
  const script = str(p.script);
  const program = str(p.program);
  const extensionRoot = str(p.extensionRoot);
  const nodePath = str(p.nodePath);
  const extensionsRoot = str(p.extensionsRoot);
  if (!script || !program || !extensionRoot || !nodePath || !extensionsRoot) return undefined;
  const args = Array.isArray(p.args)
    ? p.args.filter((a): a is string => typeof a === "string")
    : [];
  const env = envRecord(p.env);
  return {
    schema: AUTOSTART_SCHEMA,
    enabled: p.enabled,
    updatedBy: p.updatedBy === "tray" ? "tray" : "extension",
    updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : 0,
    script,
    program,
    args,
    ...(env ? { env } : {}),
    extensionRoot,
    nodePath,
    extensionsRoot,
  };
}

/** A `Record<string,string>` from an untrusted value; undefined when unusable. */
function envRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string" && key) out[key] = raw;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function readPayload(dir: string = autostartDir()): AutostartPayload | undefined {
  try {
    const raw = fs.readFileSync(autostartPaths(dir).args, "utf8");
    return decodePayload(raw);
  } catch {
    return undefined;
  }
}

/**
 * Restrict a secret-bearing file to the current user (plus SYSTEM and
 * Administrators on Windows). POSIX uses 0600; Windows needs an explicit ACL
 * because Node's `mode` does not change NTFS inheritance.
 */
export function lockPrivateFilePermissions(file: string): void {
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    return;
  }
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {
    return;
  }
  if (!user) return;
  try {
    execFileSync(
      "icacls",
      [
        file,
        "/inheritance:r",
        "/grant:r",
        `${user}:(F)`,
        "/grant:r",
        "*S-1-5-18:(F)",
        "/grant:r",
        "*S-1-5-32-544:(F)",
      ],
      { windowsHide: true, stdio: "ignore", timeout: 10_000 },
    );
  } catch {
    /* best effort: a locked-down failure must not break the extension */
  }
}

/** Write the payload atomically (tmp + rename) — two windows may race. */
export function writePayload(dir: string, payload: AutostartPayload): void {
  const { args } = autostartPaths(dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${args}.${process.pid}.tmp`;
  // The payload carries the companion password in `args`; keep it owner-only.
  fs.writeFileSync(tmp, encodePayload(payload), { encoding: "utf8", mode: 0o600 });
  lockPrivateFilePermissions(tmp);
  fs.renameSync(tmp, args);
}

/** Flip only the enable flag, preserving the rest of the payload. */
export function setPayloadEnabled(
  dir: string,
  enabled: boolean,
  updatedBy: AutostartWriter,
  now: number = Date.now(),
): AutostartPayload | undefined {
  const current = readPayload(dir);
  if (!current) return undefined;
  const next: AutostartPayload = { ...current, enabled, updatedBy, updatedAt: now };
  writePayload(dir, next);
  return next;
}

/** Remove every artifact (payload, boot bundle, shim, attempt log). */
export function removeAutostartArtifacts(dir: string = autostartDir()): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort — a leftover directory is inert */
  }
}

import type {
  AutostartAction,
  AutostartAttempt,
  AutostartState,
  AutostartStatus,
} from "./protocol";

/**
 * The wire-facing shapes live in `./protocol` (the single contract shared with
 * the webview) and are re-exported here so the pure logic and its callers use
 * one name. Importing them is type-only, so this module stays runtime-free.
 */
export type { AutostartAction, AutostartAttempt, AutostartState, AutostartStatus };

export function writeAutostartAttempt(
  dir: string,
  attempt: AutostartAttempt | Omit<AutostartAttempt, "at">,
): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const payload: AutostartAttempt = { at: Date.now(), ...attempt };
    fs.writeFileSync(autostartPaths(dir).attempt, JSON.stringify(payload, null, 2), "utf8");
  } catch {
    /* the log is a convenience; never fatal */
  }
}

export function readAutostartAttempt(dir: string = autostartDir()): AutostartAttempt | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(autostartPaths(dir).attempt, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const a = parsed as Record<string, unknown>;
    if (typeof a.ok !== "boolean") return undefined;
    return {
      at: typeof a.at === "number" ? a.at : 0,
      ok: a.ok,
      reason: typeof a.reason === "string" ? (a.reason as AutostartAttempt["reason"]) : undefined,
      detail: typeof a.detail === "string" ? a.detail : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Minimal CLI shape the host argv needs (`ResolvedCli` satisfies it). */
export interface HostLaunchCli {
  program: string;
  prefixArgs: string[];
}

/**
 * Environment variable carrying the companion password to the host.
 *
 * Not argv: `ps` and `/proc/<pid>/cmdline` expose a command line to every local
 * user, and this password is the only gate in front of the companion's
 * file/terminal routes. A child's environment block is owner-readable only.
 */
export const HOST_PASSWORD_ENV = "OC2_COMPANION_PASS";

/** The environment the host needs that must not appear on its command line. */
export function hostEnv(cfg: ListenConfig): Record<string, string> {
  // The generated loopback token is never copied into the payload/environment;
  // the detached host reads it from the shared private runtime file instead.
  return cfg.password && !cfg.generatedPassword ? { [HOST_PASSWORD_ENV]: cfg.password } : {};
}

/**
 * Host argv without the program/script prefix — the single source of truth for
 * both the live spawn (`CompanionHostSupervisor`) and the login payload, so the
 * two can never drift apart.
 *
 * The password is deliberately absent: it travels through `hostEnv`, which both
 * callers add to the child's environment.
 */
export function buildHostArgs(
  cfg: ListenConfig,
  cli: HostLaunchCli | undefined,
  settingsPath: string,
  autostartDirPath: string = autostartDir(),
): string[] {
  const args = [
    "--host",
    cfg.hostname,
    "--port",
    String(cfg.port),
    "--user",
    cfg.username,
    "--settings",
    settingsPath,
    "--autostart-dir",
    autostartDirPath,
  ];
  if (cfg.cors.length) args.push("--cors", cfg.cors.join(","));
  if (cfg.tunnel) args.push("--tunnel");
  if (cli) {
    args.push("--cli-program", cli.program);
    for (const prefix of cli.prefixArgs) args.push("--cli-prefix", prefix);
  }
  return args;
}

/* ------------------------------------------------------------------ *
 * Login registration (one implementation per OS, all behind one shape)
 * ------------------------------------------------------------------ */

export interface AutostartEnv {
  platform: NodeJS.Platform;
  home: string;
  /** Inside a Flatpak sandbox the host-side entry could never run our bundle. */
  flatpak: boolean;
  /** Remote/WSL/SSH window: the entry would land on the *remote* login session. */
  remote: boolean;
}

export interface AutostartSupport {
  supported: boolean;
  /** Plain-language reason shown verbatim in the UI. */
  reason?: string;
}

/** Capability gate — the UI must not offer what the platform cannot honour. */
export function autostartSupport(env: AutostartEnv): AutostartSupport {
  if (env.remote) {
    return {
      supported: false,
      reason: "VS Code is connected to a remote machine, so autostart would run there instead",
    };
  }
  if (env.platform !== "win32" && env.flatpak) {
    return {
      supported: false,
      reason: "VS Code runs inside a Flatpak sandbox, so it cannot add a login item on the host",
    };
  }
  if (env.platform === "win32" || env.platform === "darwin" || env.platform === "linux") {
    return { supported: true };
  }
  return { supported: false, reason: `Not supported on ${env.platform}` };
}

/** What the login entry needs to launch. */
export interface AutostartLaunch {
  /** Runtime that executes the boot bundle (electron-as-node, or node). */
  program: string;
  /** Absolute path to the copied boot bundle. */
  boot: string;
  /**
   * Absolute path the *registration itself* must name. On Windows that is the
   * `.vbs` shim (the OS launches the shim, the shim launches the bundle);
   * elsewhere the registration carries env + program directly, so it names the
   * boot bundle. One field with one meaning — registering the bundle path on
   * Windows silently produced a login item that did nothing.
   */
  entryRef: string;
  /** Directory node resolves `systray` from. */
  nodePath: string;
  /** Payload directory (also the boot bundle's cwd/`__dirname`). */
  dir: string;
}

export interface AutostartRegistration {
  /**
   * Raw text of the entry — registry query output or file body. `undefined`
   * when nothing is registered. Used both for "is it there?" and for checking
   * that it still points at *this* payload.
   */
  read(): string | undefined;
  enable(launch: AutostartLaunch): void;
  disable(): void;
}

/** How a registration executes commands (`reg.exe` on Windows). */
export interface RegistrationRunner {
  (program: string, args: string[]): { ok: boolean; stdout: string };
}

export interface RegistrationOptions {
  /** Override the Windows Run value name (probe/tests only). */
  winRunValue?: string;
  /** Override `XDG_CONFIG_HOME` (defaults to `~/.config`). */
  xdgConfigHome?: string;
}

function defaultRunner(program: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync(program, args, {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch (error) {
    const stdout =
      typeof error === "object" && error !== null && "stdout" in error
        ? String((error as { stdout?: unknown }).stdout ?? "")
        : "";
    return { ok: false, stdout };
  }
}

export function createRegistration(
  env: AutostartEnv,
  run: RegistrationRunner = defaultRunner,
  opts: RegistrationOptions = {},
): AutostartRegistration {
  if (env.platform === "win32") {
    return windowsRegistration(run, opts.winRunValue ?? AUTOSTART_WIN_RUN_VALUE);
  }
  if (env.platform === "darwin") return launchAgentRegistration(env.home);
  return desktopEntryRegistration(env, opts.xdgConfigHome);
}

/** `HKCU\...\CurrentVersion\Run` — per-user, no elevation, no console window. */
function windowsRegistration(run: RegistrationRunner, valueName: string): AutostartRegistration {
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const legacy = AUTOSTART_LEGACY_WIN_RUN_VALUES.filter((n) => n !== valueName);
  return {
    read() {
      const res = run("reg.exe", ["query", key, "/v", valueName]);
      return res.ok ? res.stdout : undefined;
    },
    enable(launch) {
      // `wscript //B` runs the shim with no console window; the shim sets the
      // env the host needs (see renderWindowsShim). The value must name the
      // SHIM, never the boot bundle — the OS cannot run the .js directly.
      const data = `wscript.exe //B //Nologo "${launch.entryRef.replace(/"/g, "")}"`;
      run("reg.exe", ["add", key, "/v", valueName, "/t", "REG_SZ", "/d", data, "/f"]);
      for (const old of legacy) run("reg.exe", ["delete", key, "/v", old, "/f"]);
    },
    disable() {
      run("reg.exe", ["delete", key, "/v", valueName, "/f"]);
      for (const old of legacy) run("reg.exe", ["delete", key, "/v", old, "/f"]);
    },
  };
}

/** `~/Library/LaunchAgents/<label>.plist` — loaded by launchd at login. */
function launchAgentRegistration(home: string): AutostartRegistration {
  const file = path.join(home, "Library", "LaunchAgents", `${AUTOSTART_LAUNCH_AGENT_LABEL}.plist`);
  return {
    read() {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    enable(launch) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderLaunchAgent(launch), "utf8");
    },
    disable() {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* already gone */
      }
    },
  };
}

/** `~/.config/autostart/<file>.desktop` — the XDG autostart contract. */
function desktopEntryRegistration(
  env: AutostartEnv,
  xdgConfigHome?: string,
): AutostartRegistration {
  const configHome = xdgConfigHome ?? path.join(env.home, ".config");
  const file = path.join(configHome, "autostart", AUTOSTART_DESKTOP_FILE);
  return {
    read() {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    enable(launch) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderDesktopEntry(launch), "utf8");
    },
    disable() {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* already gone */
      }
    },
  };
}

/**
 * Windows shim: five stable lines that only set the env the host needs and run
 * the boot bundle hidden. All *logic* lives in `companionBoot.ts` so it stays
 * testable and identical across platforms.
 */
export function renderWindowsShim(launch: AutostartLaunch): string {
  /** Embed an arbitrary value as a VBScript string literal (`""` = one quote). */
  const vbs = (value: string): string => `"${value.replace(/"/g, '""')}"`;
  // Each path is quoted for CreateProcess (paths may contain spaces) and the
  // whole command line is then embedded as one VBS string literal.
  const commandLine = `"${launch.program}" "${launch.boot}"`;
  return [
    "' Generated by the OpenCode extension - do not edit; it is rewritten",
    "' whenever the companion settings change (see src/companionAutostart).",
    "' Sets the env the detached host needs, then launches it with no window.",
    // ASCII only: WSH reads .vbs as ANSI, so a non-ASCII comment would be
    // mojibake at best. (A non-ASCII *install path* is a known limitation.)
    "Option Explicit",
    "Dim shell, fso",
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'shell.Environment("Process")("ELECTRON_RUN_AS_NODE") = "1"',
    `shell.Environment("Process")("NODE_PATH") = ${vbs(launch.nodePath)}`,
    // Fail safe: a deleted bundle must be a silent no-op, not an error dialog.
    `If Not fso.FileExists(${vbs(launch.boot)}) Then WScript.Quit 0`,
    `shell.Run ${vbs(commandLine)}, 0, False`,
    "WScript.Quit 0",
    "",
  ].join("\r\n");
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * macOS LaunchAgent. Environment variables are native here, so no shim is
 * needed; `RunAtLoad` starts it at login and `KeepAlive` stays false so a
 * deliberate quit is respected.
 */
export function renderLaunchAgent(launch: AutostartLaunch): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AUTOSTART_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(launch.program)}</string>
    <string>${xmlEscape(launch.boot)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    <string>1</string>
    <key>NODE_PATH</key>
    <string>${xmlEscape(launch.nodePath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
}

/** Quote a path for a `.desktop` `Exec=` line (desktop-entry spec rules). */
function desktopQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")}"`;
}

/**
 * Linux autostart entry. `Exec` cannot set env itself, so it goes through
 * `/usr/bin/env` (absolute, as the spec requires).
 */
export function renderDesktopEntry(launch: AutostartLaunch): string {
  const exec = [
    "/usr/bin/env",
    "ELECTRON_RUN_AS_NODE=1",
    `NODE_PATH=${desktopQuote(launch.nodePath)}`,
    desktopQuote(launch.program),
    desktopQuote(launch.boot),
  ].join(" ");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=OpenCode Companion",
    "Comment=Keeps the OpenCode companion reachable after VS Code closes",
    `Exec=${exec}`,
    "Terminal=false",
    "NoDisplay=false",
    "X-GNOME-Autostart-enabled=true",
    "Hidden=false",
    "",
  ].join("\n");
}

/* ------------------------------------------------------------------ *
 * Boot-time resolution + user-facing state
 * ------------------------------------------------------------------ */

/** Injected filesystem probes so the boot decision is unit-testable. */
export interface LaunchProbe {
  exists(candidate: string): boolean;
  /** Modification time in ms; 0 when the path is missing. */
  mtime(candidate: string): number;
  /** Newest extension install dir still holding `dist/companion.js`. */
  newestExtensionDir(extensionsRoot: string): string | undefined;
}

export interface ResolvedLaunch {
  script: string;
  extensionRoot: string;
  nodePath: string;
  /** True when the recorded path was gone and a newer install was found. */
  recovered: boolean;
}

/**
 * Decide what to launch at login, in preference order.
 *
 * Candidates:
 *  - the install the extension recorded (it had a reason to choose it), and
 *  - the newest install under the recorded root. An extension update can land
 *    while VS Code is closed, so the payload may name a build that has since
 *    been replaced: preferring the newer one means a reboot right after an
 *    update still starts the *installed* companion instead of a stale bundle.
 *
 * Both are returned when both exist, so the boot bundle can fall back to the
 * other one if the first dies on startup — a bundle that cannot load otherwise
 * fails at every logon, silently.
 */
export function resolveBootCandidates(
  payload: AutostartPayload,
  probe: LaunchProbe,
): ResolvedLaunch[] {
  const recordedOk = probe.exists(payload.script);
  const recorded: ResolvedLaunch = {
    script: payload.script,
    extensionRoot: payload.extensionRoot,
    nodePath: payload.nodePath,
    recovered: false,
  };
  const freshDir = probe.newestExtensionDir(payload.extensionsRoot);
  const freshScript = freshDir ? path.join(freshDir, "dist", "companion.js") : undefined;
  const fresh: ResolvedLaunch | undefined =
    freshDir && freshScript && probe.exists(freshScript)
      ? {
          script: freshScript,
          extensionRoot: freshDir,
          // All three move together: the tray icon and `systray` live in the
          // same versioned install dir as the bundle.
          nodePath: path.join(freshDir, "node_modules"),
          recovered: true,
        }
      : undefined;

  if (!recordedOk) return fresh ? [fresh] : [];
  if (!fresh) return [recorded];
  const freshIsNewer = probe.mtime(fresh.script) > probe.mtime(recorded.script);
  return freshIsNewer ? [fresh, recorded] : [recorded, fresh];
}

/** The preferred candidate — see `resolveBootCandidates`. */
export function resolveBootLaunch(
  payload: AutostartPayload,
  probe: LaunchProbe,
): ResolvedLaunch | undefined {
  return resolveBootCandidates(payload, probe)[0];
}

/** Filesystem-backed probe used by the boot bundle and the manager. */
export function createLaunchProbe(): LaunchProbe {
  return {
    exists(candidate) {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    },
    mtime(candidate) {
      try {
        return fs.statSync(candidate).mtimeMs;
      } catch {
        return 0;
      }
    },
    newestExtensionDir(extensionsRoot) {
      let entries: string[];
      try {
        entries = fs.readdirSync(extensionsRoot);
      } catch {
        return undefined;
      }
      let best: { dir: string; mtime: number } | undefined;
      for (const entry of entries) {
        if (!/opencode2/i.test(entry)) continue;
        const dir = path.join(extensionsRoot, entry);
        const script = path.join(dir, "dist", "companion.js");
        // Rank by the *bundle's* mtime — the same key `resolveBootCandidates`
        // compares, or "which install is newest" and "which one runs first"
        // can disagree.
        let mtime = 0;
        try {
          mtime = fs.statSync(script).mtimeMs;
        } catch {
          continue;
        }
        if (!best || mtime > best.mtime) best = { dir, mtime };
      }
      return best?.dir;
    },
  };
}

/** Facts the state machine reads — all injected, so it stays pure. */
export interface AutostartFacts {
  support: AutostartSupport;
  /** Payload file present. */
  installed: boolean;
  /** Payload says enabled. */
  wanted: boolean;
  /** An entry exists *and* still points at this payload. */
  registered: boolean;
  lastAttempt?: AutostartAttempt;
  /**
   * Set when the login item cannot exist because the companion it launches is
   * not going to run (server switched off, or background mode off). The row must
   * say so rather than showing a checked box that means nothing.
   */
  blockedBy?: string;
}

/**
 * Collapse the facts into the four user-facing states. `disabled` attempts are
 * expected and never reported as a fault.
 */
export function autostartStatus(facts: AutostartFacts): AutostartStatus {
  const { support, installed, wanted, registered, lastAttempt, blockedBy } = facts;
  const base = { installed, lastAttempt };
  if (!support.supported) {
    return { state: "unavailable", ...base, reason: support.reason };
  }
  // The companion it would launch is not running: there is nothing to start at
  // login, whatever the artifacts say.
  if (blockedBy) {
    return { state: "off", ...base, blockedBy };
  }
  const failed = lastAttempt && !lastAttempt.ok && lastAttempt.reason !== "disabled";
  if (!wanted || !installed || !registered) {
    // Registered-but-wanted or wanted-but-missing both mean "not honouring the
    // request": surface the fault instead of a cheerful "off".
    if (wanted && installed) {
      return { state: "broken", ...base, reason: describeFailure(lastAttempt) };
    }
    return { state: "off", ...base };
  }
  if (failed) return { state: "broken", ...base, reason: describeFailure(lastAttempt) };
  return { state: "on", ...base };
}

function describeFailure(attempt: AutostartAttempt | undefined): string {
  if (!attempt) {
    return "the startup entry is missing or no longer points at this install";
  }
  switch (attempt.reason) {
    case "bundle-missing":
      return "the companion files could not be found at startup";
    case "spawn-failed":
      return attempt.detail ?? "the companion could not be launched at startup";
    case "no-payload":
      return "the startup configuration file is missing";
    default:
      return attempt.detail ?? "the launch at startup failed";
  }
}

/** The one sentence both the drawer and the tray show for a state. */
export function describeAutostart(status: AutostartStatus): string {
  switch (status.state) {
    case "on":
      return "Starts automatically when you log in";
    case "off":
      return status.blockedBy ? `Off — ${status.blockedBy}` : "Only runs while VS Code is open";
    case "broken":
      return `Was set to start at login, but the launch failed — ${status.reason ?? "unknown reason"}`;
    case "unavailable":
      return `Not available: ${status.reason ?? "unsupported on this platform"}`;
  }
}

/**
 * Resolve the start-at-login intent against the companion it depends on.
 *
 * A login item launches the *detached* companion, so it cannot exist without
 * one. Two rules, both learned the hard way:
 *  - It must never **resurrect** a companion the user switched off (that is the
 *    "I turned it off and it came back at every logon" bug), so the setting is
 *    cleared and the UI explains why.
 *  - Enabling the login item may therefore only *cause* the companion to be
 *    enabled as part of the same explicit action, never as a side effect of
 *    reconciling.
 */
export function resolveAutostartIntent(
  startAtLogin: boolean,
  deps: { companionOn: boolean; backgroundOn: boolean },
): { wanted: boolean; clearSetting: boolean; blockedBy?: string } {
  if (!startAtLogin) return { wanted: false, clearSetting: false };
  if (!deps.companionOn) {
    return { wanted: false, clearSetting: true, blockedBy: "the companion server is switched off" };
  }
  if (!deps.backgroundOn) {
    return { wanted: false, clearSetting: true, blockedBy: "background mode is switched off" };
  }
  return { wanted: true, clearSetting: false };
}

/** Actions the UI should offer for a state — derived, never hand-listed. */
export function autostartActions(status: AutostartStatus): AutostartAction[] {
  switch (status.state) {
    case "unavailable":
      return status.installed ? ["remove"] : [];
    case "off":
      return status.installed ? ["on", "remove"] : ["on"];
    case "on":
      return ["off", "remove"];
    case "broken":
      return ["retry", "remove"];
  }
}

/** What reconciling the setting with the payload should do next. */
export interface AutostartPlan {
  /** Effective on/off after merging the two writers. */
  want: boolean;
  /** Always re-assert the payload (idempotent self-heal). */
  writePayload: boolean;
  registration: "enable" | "disable";
  /** Set the VS Code setting to this when it disagrees (mirror) — else undefined. */
  setting?: boolean;
  /** True when the payload (not the setting) won. */
  adoptedFromTray: boolean;
}

/**
 * Reconcile the VS Code setting (intent) with the payload file (artifact
 * truth).
 *
 * The tray cannot write VS Code settings, so it writes the payload. A tray
 * write newer than the last observed setting change is adopted and mirrored
 * back into the setting; an older one is ignored (the user's explicit toggle
 * always wins). `lastSeenAt` is stamped whenever the setting itself changes.
 */
export function planAutostart(
  intent: boolean,
  lastSeenAt: number,
  file?: Pick<AutostartPayload, "enabled" | "updatedBy" | "updatedAt">,
): AutostartPlan {
  // The tray's own write wins only when it is newer than the user's last
  // explicit change; narrow it once so the rest of the plan needs no assertion.
  const trayValue =
    file !== undefined && file.updatedBy === "tray" && file.updatedAt > lastSeenAt
      ? file
      : undefined;
  const trayWins = trayValue !== undefined;
  const want = trayValue ? trayValue.enabled : intent;
  return {
    want,
    writePayload: true,
    registration: want ? "enable" : "disable",
    setting: trayWins && want !== intent ? want : undefined,
    adoptedFromTray: trayWins,
  };
}
