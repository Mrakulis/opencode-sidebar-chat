/**
 * Asking the HOST what is running, from inside a Flatpak sandbox.
 *
 * A Flatpak sandbox hides the real `~/.local/state` (home is a tmpfs there
 * except the app-private directory), so a daemon started outside the sandbox
 * registers into a file the extension cannot read and discovery reports "no
 * service" while one is plainly running and healthy. The escape hatch is the
 * one we already use to spawn: `flatpak-spawn --host`. This module turns "did
 * the host see a service?" into data, with all IO injected so it stays
 * unit-testable in plain node.
 *
 * Read-only: `cat` for the registration, `ps` for the process list. The
 * registration carries the service password, so nothing here logs a raw body or
 * an unredacted command line.
 */
import { parseRegistration } from "./serviceCompat";

/** Runs one command on the host. `ok: false` means it did not run or exited non-zero. */
export type HostRun = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

/** A registration file the host could read. */
export interface HostRegistration {
  /** The candidate path that answered. */
  file: string;
  /** Its raw body, for the route-tolerant adoption probe. */
  text: string;
}

/**
 * The first registration file the host can read and parse.
 *
 * The sandbox's own candidate order is reused, because on the host those same
 * absolute paths resolve to the real directories: the `HOST_XDG_STATE_HOME`
 * escape hatch, the canonical `~/.local/state`, then the app-private state dir.
 * An unparseable body is skipped: the CLI rewrites that file on start, so a
 * half-written read is normal and must not decide anything.
 */
export async function readHostRegistration(
  files: string[],
  run: HostRun,
): Promise<HostRegistration | undefined> {
  for (const file of files) {
    const result = await run(["cat", file]).catch(() => ({ ok: false, stdout: "" }));
    if (!result.ok) continue;
    if (!parseRegistration(result.stdout)) continue;
    return { file, text: result.stdout };
  }
  return undefined;
}

/**
 * Command lines on the host that look like an OpenCode service.
 *
 * `serve --service` is the documented service mode, so it is the anchor. The
 * wrapper we spawn with (`flatpak-spawn --host opencode serve --service`)
 * carries those same tokens and is excluded. This never feeds a connection
 * decision; it exists so the gate can say "a service is running" instead of the
 * false "no service found".
 */
export function matchServiceProcesses(psOutput: string, limit = 5): string[] {
  const out: string[] = [];
  for (const raw of psOutput.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.includes("flatpak-spawn")) continue;
    const tokens = line.split(/\s+/);
    if (!tokens.includes("serve") || !tokens.includes("--service")) continue;
    if (!line.includes("opencode")) continue;
    out.push(redactCommandLine(line));
    if (out.length >= limit) break;
  }
  return out;
}

/** A command line safe to log: a password argument is masked. */
export function redactCommandLine(line: string): string {
  return line.replace(/(--password[= ]|password[= ])(\S+)/gi, "$1***");
}

/** Process-list commands to try, most informative first. */
export const PS_COMMANDS: readonly string[][] = [
  ["ps", "-eo", "pid=,args="],
  ["ps", "ax"],
];

/** Command lines of any OpenCode service running on the host (empty when none). */
export async function findHostServiceProcesses(run: HostRun): Promise<string[]> {
  for (const command of PS_COMMANDS) {
    const result = await run(command).catch(() => ({ ok: false, stdout: "" }));
    if (!result.ok) continue;
    return matchServiceProcesses(result.stdout);
  }
  return [];
}
