/**
 * Locating the opencode config document to OPEN in an editor.
 *
 * Authoring config (agents, providers, policies, plugins) has no write route in
 * the published client: `ConfigUpdateInput` carries only `shell`, and the
 * credential/plugin routes do not touch the document. So the extension's
 * authoring surface is deliberately "find the file the daemon actually loaded,
 * open it, and let VS Code do the editing". That keeps JSONC comments intact
 * and means the extension never rewrites a user's config.
 *
 * The decision of WHICH path is pure and unit-tested; the filesystem and editor
 * IO lives in `rpc.ts`.
 */
import * as path from "node:path";
import { isInside } from "./directory";

export { isInside };

export type ConfigScope = "global" | "project";

/** One `{type:"document"}` entry of `config.get()`. */
export interface ConfigDocumentRef {
  path: string;
  info: Record<string, unknown>;
}

/**
 * The config text to merge provider settings into, or undefined when the file
 * does not exist yet.
 *
 * Anything other than "absent" rethrows. Treating every read failure as "no
 * file" (the previous behaviour) turned a locked or unreadable
 * `opencode.json` into an empty base, and the merge then replaced the user's
 * whole config (agents, MCP servers, permission rules) with one provider's
 * settings.
 */
export async function readConfigForMerge(read: () => Promise<string>): Promise<string | undefined> {
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The document to open for a scope, chosen from the daemon's own list.
 *
 * - `project` picks the INNERMOST document inside the workspace, because the
 *   nearest file is the one that overrides the others.
 * - `global` picks a document OUTSIDE the workspace, preferring a file named
 *   `opencode.json`/`opencode.jsonc`, which is the user-level one.
 *
 * When nothing matches, the conventional path is returned with
 * `existing: false` so the caller can create it. Note the global fallback is
 * `~/.config/opencode/opencode.json` on every platform: that is where opencode
 * looks, and it is what the previous authoring path used.
 */
export function pickConfigPath(
  docs: ConfigDocumentRef[],
  scope: ConfigScope,
  workspace: string | readonly string[] | undefined,
  home: string,
): { path: string; existing: boolean } {
  const known = docs.filter((d) => typeof d.path === "string" && d.path.length > 0);
  const workspaces = typeof workspace === "string" ? [workspace] : (workspace ?? []);
  const insideAny = (file: string): boolean => workspaces.some((dir) => isInside(file, dir));

  if (scope === "project" && workspaces.length > 0) {
    const inside = known
      .filter((d) => insideAny(d.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (inside[0]) return { path: inside[0].path, existing: true };
    return { path: path.join(workspaces[0]!, ".opencode", "opencode.json"), existing: false };
  }

  // A folder in a multi-root window is still a project config, not global.
  const outside = known.filter((d) => !insideAny(d.path));
  const preferred = outside.find((d) => /opencode\.jsonc?$/i.test(d.path)) ?? outside[0];
  if (preferred) return { path: preferred.path, existing: true };
  return { path: path.join(home, ".config", "opencode", "opencode.json"), existing: false };
}
