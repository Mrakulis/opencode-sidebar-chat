/**
 * Companion host settings + status helpers — pure, dependency-free.
 *
 * Split out of `./companionMain` for one concrete reason: the host entry point
 * imports `@opencode/client/service`, whose `exports` map node's resolver
 * rejects outside an esbuild bundle. Keeping these helpers here means the
 * disable-persistence contract (the thing that makes the tray and the
 * extension checkbox agree) is unit-testable in plain node.
 *
 * Nothing here may import `vscode` or any runtime package.
 */

import { createHash } from "node:crypto";
import { compareVersions } from "./cliUpdate";
import type { ListenConfig } from "./listenConfig";

export interface MinimalLogger {
  info(message: string): void;
  debug(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

/**
 * Shutdown marker the host watches for. Written by the extension when global
 * mode is switched off while an *adopted* (not window-owned) host is serving —
 * the only way to stop a process we did not spawn, without guessing a PID.
 */
export const COMPANION_STOP_FILE = "companion.stop";

/**
 * When the tray disabled the companion (ms since epoch).
 *
 * The tray cannot edit VS Code's own settings; it writes the flat key below
 * into this profile's globalStorage `settings.json`, which VS Code never reads.
 * The extension reads it back at activation and adopts the choice, so the tray
 * control actually sticks instead of being undone by the next window.
 */
export const DISABLED_AT_KEY = "opencode2.companion.disabledAt";

/**
 * Evidence that the process answering `/opencode2/health` is our *detached*
 * host rather than an in-process listener inside some extension host.
 *
 * The detached host writes `companion.json` with its own pid right after it
 * binds; an in-process listener never does. Without this test, global mode
 * would "adopt" an in-process listener, never spawn the detached host, and the
 * user would get a working phone URL with no tray icon and no explanation.
 */
export interface DetachedHostEvidence {
  /** `pid` reported by `/opencode2/health`. */
  healthPid?: number;
  /** `pid` in the runtime file the detached host writes on startup. */
  runtimePid?: number;
  /** True when that pid is still a live process. */
  runtimeAlive: boolean;
  /**
   * Build version reported by `/opencode2/health`. Only a detached host sets
   * it (the in-process listener never does), so it proves detachment even when
   * the runtime file is missing — the state a sibling host's shutdown used to
   * leave behind (see `runtimeFileOwnedBy`).
   */
  healthVersion?: string;
}

export function isDetachedHost(evidence: DetachedHostEvidence): boolean {
  const { healthPid, runtimePid, runtimeAlive, healthVersion } = evidence;
  if (!healthPid || !runtimeAlive) return false;
  if (healthPid === runtimePid) return true;
  // No runtime file (or one whose pid disagrees): fall back to the build
  // version, which the in-process listener never reports. Without this a live
  // detached host became unrecognizable when its runtime file was cleared, and
  // the supervisor refused to replace it (bind/port/tunnel changes silently
  // did nothing; seen live 2026-10-09).
  return !!healthVersion;
}

/**
 * True when a runtime file read back may be cleared by `pid`.
 *
 * A host writes `companion.json` on startup and clears it on shutdown. Two
 * hosts share the profile directory during a replacement, so an exiting host's
 * unconditional `rm` deleted the incoming host's just-written file — leaving a
 * live detached host with no pid record. Only remove a file we wrote: a
 * corrupt or pid-less file is left for the next host to overwrite.
 */
export function runtimeFileOwnedBy(raw: string, pid: number): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return true;
    const filePid = (parsed as Record<string, unknown>).pid;
    return typeof filePid !== "number" || filePid === pid;
  } catch {
    return true;
  }
}

/**
 * True when a pid exists (signal 0 probe never touches the process).
 */
export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/**
 * The pid a runtime file says may be signalled, or undefined when there is no
 * safe candidate.
 *
 * This is the ONLY pid the extension will ever signal, and it is deliberately
 * narrow: the record must name a live process, that process must not be us, and
 * the port it recorded must be the port we are trying to free. A stale record
 * from another bind therefore cannot make us kill an unrelated process, and a
 * process we cannot name is never killed at all — the stop reports what blocked
 * it instead (see `CompanionHostSupervisor.requestStop`).
 *
 * It exists because gating every stop on an authenticated 200 from
 * `/opencode2/health` made Stop a silent no-op for a host whose baked password
 * no longer matched the setting (a host reads its argv once), leaving a
 * listener that no surface could end (seen live 2026-10-14).
 */
export function signalableHostPid(
  runtime: { pid?: number; port?: number } | undefined,
  port: number,
  selfPid: number = process.pid,
  alive: (pid: number) => boolean = isProcessAlive,
): number | undefined {
  const pid = runtime?.pid;
  if (!pid || pid === selfPid || !alive(pid)) return undefined;
  if (runtime?.port !== undefined && runtime.port !== port) return undefined;
  return pid;
}

/**
 * What identifies a running companion build.
 *
 * `script` is the absolute path of the `companion.js` the host launched from,
 * recorded by the host itself in its runtime file. Version alone cannot prove
 * currency: a host from an old extension folder can carry the same version
 * string as the installed build.
 */
export interface HostBuild {
  /** Build version, or undefined on a host older than the version field. */
  version?: string;
  /** Absolute path of the launched `companion.js`, when the host reported it. */
  script?: string;
  /**
   * Fingerprint of the launch config the host was started with (see
   * `hostConfigFingerprint`). Absent on hosts older than this field.
   */
  config?: string;
}

/**
 * Stable fingerprint of everything a host bakes in at launch.
 *
 * The host reads its bind/auth/tunnel config from argv once and never re-reads
 * it, so a settings change cannot reach a running host on its own. Recording
 * this hash in the host's runtime file lets the supervisor notice the drift and
 * replace the host, instead of showing a control that changed nothing.
 *
 * The password is hashed, never stored: the runtime file is not a secret store.
 * The CLI is deliberately excluded so a transient resolution difference cannot
 * churn the host.
 */
export function hostConfigFingerprint(cfg: ListenConfig): string {
  const material = JSON.stringify([
    cfg.hostname,
    cfg.port,
    cfg.username,
    cfg.password,
    [...cfg.cors].sort(),
    cfg.tunnel === true,
  ]);
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/**
 * True when a running background companion must be replaced by the installed
 * build.
 *
 * Ordering, not equality: an OLDER window must never replace a NEWER host, or a
 * still-running 1.3.0 window would stop a 1.4.0 host and spawn its own 1.3.0
 * build on the next sync. A host that reports no version predates this check, so
 * it is replaced. Equal versions are still replaced when the host launched from
 * a different `companion.js` than the installed one, which is what makes "the
 * background host is up to date" provable instead of assumed.
 *
 * Equal versions and the same bundle are ALSO replaced when the launch config
 * drifted (`config`), because a running host never re-reads its argv: toggling
 * the tunnel or changing the bind would otherwise change the setting while the
 * host kept serving the old one.
 *
 * Seen live 2026-09-15: 0.6.83 installed, a 0.6.82 host still advertising a
 * dead address.
 */
export function shouldReplaceHost(host: HostBuild, installed: HostBuild): boolean {
  if (!installed.version) return false;
  if (!host.version) return true;
  const order = compareVersions(host.version, installed.version);
  if (order < 0) return true;
  if (order > 0) return false;
  if (host.script && installed.script && host.script !== installed.script) return true;
  // Only compare when both sides know the config: a host too old to report one
  // is left to the version/script rules rather than replaced on every sync.
  if (host.config && installed.config && host.config !== installed.config) return true;
  return false;
}

/**
 * Abort an adoption older than the last explicit VS Code change.
 */
export function readDisabledMarker(
  settingsPath: string,
  fs: { existsSync(p: string): boolean; readFileSync(p: string, enc: "utf8"): string },
  lastSeenAt = 0,
): number | undefined {
  try {
    if (!fs.existsSync(settingsPath)) return undefined;
    const raw = fs.readFileSync(settingsPath, "utf8");
    const match = new RegExp(`"${DISABLED_AT_KEY.replace(/\./g, "\\.")}"\\s*:\\s*(\\d+)`).exec(raw);
    if (!match) return undefined;
    const at = Number(match[1]);
    return Number.isFinite(at) && at > lastSeenAt ? at : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn companion mode OFF in the user's settings by rewriting the JSON entry.
 *
 * The setting is the single source of truth, so the tray must persist this —
 * otherwise the icon would vanish while the extension still believed the
 * companion should run, and the next VS Code window would silently restart it.
 *
 * VS Code writes settings as JSONC (comments + trailing commas allowed); a
 * naive `JSON.parse` round-trip would destroy user comments and formatting.
 * We only ever flip a boolean inside the `opencode2.server` block with a
 * targeted regex, which is far safer than reparsing the whole file.
 *
 * Returns false only when the file exists but cannot be rewritten.
 */
/** Range of the `"opencode2.server": { ... }` object body, if present. */
function serverBlockRange(raw: string): { start: number; end: number } | undefined {
  const key = /"opencode2\.server"\s*:\s*\{/.exec(raw);
  if (!key) return undefined;
  const start = key.index + key[0].length;
  let depth = 1;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const char = raw[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return { start, end: i };
    }
  }
  return undefined;
}

export function persistDisabled(
  settingsPath: string,
  log: MinimalLogger,
  fs: {
    existsSync(p: string): boolean;
    readFileSync(p: string, enc: "utf8"): string;
    writeFileSync(p: string, data: string, enc: "utf8"): void;
    mkdirSync(p: string, opts: { recursive: boolean }): unknown;
  },
  now: number = Date.now(),
): boolean {
  const marker = `"${DISABLED_AT_KEY}": ${now}`;
  try {
    if (!fs.existsSync(settingsPath)) {
      // No user settings yet: create one carrying just our switch. VS Code
      // merges this with defaults on next read.
      const slash = Math.max(settingsPath.lastIndexOf("/"), settingsPath.lastIndexOf("\\"));
      if (slash > 0) fs.mkdirSync(settingsPath.slice(0, slash), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(
          { "opencode2.server.listenEnabled": false, [DISABLED_AT_KEY]: now },
          null,
          2,
        ),
        "utf8",
      );
      log.info(`wrote ${settingsPath} with companion disabled`);
      return true;
    }
    const raw = fs.readFileSync(settingsPath, "utf8");
    // Match the flat or nested spelling of the key, preserving surrounding
    // formatting. Only the value is replaced; comments and indentation survive.
    // The nested spelling is scoped to the `opencode2.server` object so an
    // unrelated `"listenEnabled"` elsewhere in settings.json is never flipped.
    const flat = /("opencode2\.server\.listenEnabled"\s*:\s*)(true|false)/;
    const nested = /("listenEnabled"\s*:\s*)(true|false)/;
    let next: string;
    const block = serverBlockRange(raw);
    if (flat.test(raw)) next = raw.replace(flat, "$1false");
    else if (block && nested.test(raw.slice(block.start, block.end))) {
      const body = raw.slice(block.start, block.end).replace(nested, "$1false");
      next = raw.slice(0, block.start) + body + raw.slice(block.end);
    } else {
      // Key absent: insert it before the final closing brace of the top level.
      const idx = raw.lastIndexOf("}");
      if (idx === -1) {
        log.error("could not locate JSON object end in settings; disabling not persisted");
        return false;
      }
      next = raw.slice(0, idx) + `\n  "opencode2.server.listenEnabled": false\n` + raw.slice(idx);
    }
    // Stamp *when* (the extension adopts only a newer-than-lastSeen choice, so a
    // stale disable can never override a later re-enable).
    const stamped = new RegExp(`("${DISABLED_AT_KEY.replace(/\./g, "\\.")}"\\s*:\\s*)\\d+`);
    if (stamped.test(next)) next = next.replace(stamped, `$1${now}`);
    else {
      const idx = next.lastIndexOf("}");
      if (idx === -1) {
        log.error("could not locate JSON object end in settings; disable not stamped");
        return false;
      }
      next = next.slice(0, idx) + `\n  ${marker}\n` + next.slice(idx);
    }
    if (next === raw) return true;
    fs.writeFileSync(settingsPath, next, "utf8");
    log.info("persisted companion disabled in settings");
    return true;
  } catch (error) {
    log.error("failed to persist companion disabled", error);
    return false;
  }
}
