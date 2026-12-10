/**
 * Merge the CLI's service environment into the daemon we spawn.
 *
 * The extension spawns `<cli> serve --service` itself, in two places: the
 * window-owned daemon (`controller.startHiddenService`) and the detached
 * companion host (`companionMain.makeDaemonStarter`). Neither passed the env a
 * user sets with `opencode service set env NAME value`, so a proxy or provider
 * variable was silently ignored and the daemon ran unproxied. Upstream merges
 * that config file's `env` over the process environment
 * (`{ ...process.env, ...env }`); this module owns that rule.
 *
 * vscode-free so the detached node host can import it too, and so it stays
 * unit-testable in plain node (same pattern as serviceCompat.ts / flatpak.ts).
 */
import * as os from "node:os";
import * as path from "node:path";
import { isFlatpak } from "./flatpak";

/** Absolute service-config path for a config directory. */
export function serviceConfigFileForDir(configDir: string): string {
  return path.join(configDir, "opencode", "service.json");
}

/**
 * Service-config candidates, best first. Mirrors `flatpak.ts:registrationFiles`:
 * a Flatpak sandbox rewrites `XDG_CONFIG_HOME`, while the host-spawned service
 * writes to the real `~/.config`, so the host escape is tried first there.
 */
export function serviceConfigFiles(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  sandboxed: boolean = isFlatpak(),
): string[] {
  const canonical = serviceConfigFileForDir(path.join(home, ".config"));
  const envBased = serviceConfigFileForDir(env.XDG_CONFIG_HOME ?? path.join(home, ".config"));
  const out: string[] = [];
  if (sandboxed) {
    if (env.HOST_XDG_CONFIG_HOME) out.push(serviceConfigFileForDir(env.HOST_XDG_CONFIG_HOME));
    out.push(canonical);
    if (envBased !== canonical) out.push(envBased);
  } else {
    out.push(envBased);
    if (canonical !== envBased) out.push(canonical);
  }
  return [...new Set(out)];
}

/**
 * The `env` block of a service config, string values only.
 *
 * Values arrive as JSON, so a number, null or nested object must never reach
 * `spawn` (it throws or stringifies). Non-strings are dropped. Undefined when
 * there is no usable block, so callers keep the plain process env.
 */
export function parseServiceEnv(text: string | undefined): Record<string, string> | undefined {
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined; // half-written file (the CLI rewrites it)
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const block = (raw as Record<string, unknown>).env;
  if (!block || typeof block !== "object" || Array.isArray(block)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `{ ...base, ...extra }` — the file wins; `base` untouched when there is no extra. */
export function mergeServiceEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  if (!extra) return base;
  return { ...base, ...extra };
}

/**
 * Read the first candidate that carries an `env` block. A missing file is
 * normal (no config yet) and skipped; any other read failure propagates so the
 * caller surfaces it instead of silently starting the daemon unproxied.
 */
export async function readServiceEnv(
  files: string[],
  read: (file: string) => Promise<string>,
): Promise<Record<string, string> | undefined> {
  for (const file of files) {
    let text: string;
    try {
      text = await read(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw error;
    }
    const env = parseServiceEnv(text);
    if (env) return env;
  }
  return undefined;
}
