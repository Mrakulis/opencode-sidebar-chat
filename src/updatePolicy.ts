/**
 * The CLI's own update policy, and what it means for this extension.
 *
 * The terminal UI does not decide anything about updates either: it reads the
 * policy out of the CLI's config (`packages/cli/src/services/updater.ts`,
 * `decodePolicy`) and acts on it. `disable` skips the automatic check,
 * `notify` (the default) only says a newer release exists, and `auto` installs
 * it; a manual `/update` in the TUI still asks the channel and offers the
 * install even when the policy is `disable`, because that is the user asking.
 *
 * This module mirrors that reading exactly, including the legacy `autoupdate`
 * key (`update` wins when both are present, and a present-but-invalid `update`
 * value means "no opinion" rather than falling through to `autoupdate`), and
 * adds the one decision the extension owns: our own auto-update setting can
 * turn `auto` on, but nothing can override `disable` for an automatic run.
 *
 * Pure and dependency-free, so the precedence rules are unit-testable without
 * touching a config file or VS Code.
 */
import * as os from "node:os";
import * as path from "node:path";

export type UpdatePolicy = "disable" | "notify" | "auto";

/** What an automatic check should do: nothing, offer, or install. */
export type UpdateMode = "off" | "notify" | "auto";

/**
 * The global config documents the CLI reads the policy from, in its own order.
 *
 * Upstream reads these three names out of `Global.config` and takes the last
 * one that answers, so a `config.json` and an `opencode.jsonc` both present is
 * resolved the same way here.
 */
export const UPDATE_POLICY_FILES = ["config.json", "opencode.json", "opencode.jsonc"] as const;

export function updatePolicyFiles(configDir: string): string[] {
  return UPDATE_POLICY_FILES.map((name) => path.join(configDir, name));
}

/**
 * The directories the CLI may keep its global config in, most specific first.
 *
 * Upstream resolves this as `OPENCODE_CONFIG_DIR ?? <XDG config>/opencode`, and
 * the extension already treats the user-level document as
 * `~/.config/opencode/opencode.json` on every platform (see `configDoc.ts`). The
 * Flatpak case needs the host's base directory: the daemon runs on the host and
 * reads the host's config, while `XDG_CONFIG_HOME` inside the sandbox is
 * redirected to the app's own directory. State has the same split, which is why
 * `registrationFiles` probes `HOST_XDG_STATE_HOME` too.
 */
export function updatePolicyConfigDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  sandboxed: boolean = false,
): string[] {
  const expand = (value: string): string => {
    if (value === "~") return home;
    if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
    return value;
  };
  const override = env.OPENCODE_CONFIG_DIR?.trim();
  // The override replaces the XDG config directory entirely, as upstream does.
  if (override) return [expand(override)];
  const out: string[] = [];
  const hostBase = env.HOST_XDG_CONFIG_HOME?.trim();
  if (sandboxed && hostBase) out.push(path.join(hostBase, "opencode"));
  const base = env.XDG_CONFIG_HOME?.trim();
  out.push(path.join(base ? expand(base) : path.join(home, ".config"), "opencode"));
  return [...new Set(out)];
}

/**
 * JSON with comments and trailing commas, which is what opencode config allows.
 *
 * The CLI parses its config with `jsonc-parser`; we do not ship a parser just
 * for two keys, so this strips the two constructs that matter outside strings
 * and leaves everything else to `JSON.parse`. Anything unparseable answers
 * undefined, which is the same as "no opinion" upstream.
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += char;
  }
  // Trailing commas: a comma followed only by whitespace and a closer.
  out = out.replace(/,(\s*[}\]])/g, "$1");
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/** The policy one config document states, or undefined when it says nothing. */
export function decodeUpdatePolicy(text: string): UpdatePolicy | undefined {
  const input = parseJsonc(text);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if ("update" in record) {
    const value = record.update;
    // A present but unrecognised value is "no opinion", exactly as upstream
    // treats it: it does not fall through to the legacy key below.
    return value === "disable" || value === "notify" || value === "auto" ? value : undefined;
  }
  if (!("autoupdate" in record)) return undefined;
  if (record.autoupdate === false) return "disable";
  if (record.autoupdate === "notify") return "notify";
  if (record.autoupdate === true) return "auto";
  return undefined;
}

/**
 * Resolve the policy from the documents in `UPDATE_POLICY_FILES` order.
 *
 * The last document that states one wins, which is upstream's `findLast`. An
 * absent file is undefined text; a file with no policy is undefined too.
 */
export function resolveUpdatePolicy(
  texts: readonly (string | undefined)[],
): UpdatePolicy | undefined {
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i];
    if (typeof text !== "string") continue;
    const policy = decodeUpdatePolicy(text);
    if (policy !== undefined) return policy;
  }
  return undefined;
}

/**
 * What an automatic check should do, given everything that has a say.
 *
 * `disable` is absolute for automatic runs: the user told the CLI not to update
 * itself, and a local setting must not silently overrule that. A manual check
 * (the command, or the header pill) is a request and bypasses this entirely.
 */
export function automaticUpdateMode(input: {
  policy?: UpdatePolicy;
  /** `opencode2.cli.checkForUpdates`. */
  checkForUpdates: boolean;
  /** `opencode2.cli.autoUpdate`. */
  autoUpdate: boolean;
}): UpdateMode {
  if (!input.checkForUpdates) return "off";
  if (input.policy === "disable") return "off";
  if (input.policy === "auto" || input.autoUpdate) return "auto";
  return "notify";
}
