/**
 * Keep only the newest few packaged `.vsix` files in `vsix/`.
 *
 * This repo keeps the newest five builds, overridable with `OC2_KEEP_VSIX`.
 * The rule lives here rather than in a habit so the folder does not drift.
 * Runs at the end of `npm run package`.
 *
 * Only files matching our own vsix naming are touched, so anything else in
 * `vsix/` is left alone.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rawKeep = process.env.OC2_KEEP_VSIX;
const parsedKeep = rawKeep === undefined ? 5 : Number(rawKeep);
if (!Number.isInteger(parsedKeep)) {
  console.error(`[prune-vsix] OC2_KEEP_VSIX must be an integer, got ${JSON.stringify(rawKeep)}`);
  process.exit(1);
}
const keep = Math.max(1, parsedKeep);
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** `opencode2-vscode-gui-<major>.<minor>.<patch>.vsix` -> [major, minor, patch]. */
function versionOf(name) {
  const match = /^opencode2-vscode-gui-(\d+)\.(\d+)\.(\d+)\.vsix$/.exec(name);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Newest first. */
function byVersionDesc(a, b) {
  return b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2];
}

function prune(dir, label) {
  if (!existsSync(dir)) {
    console.log(`[prune-vsix] ${label}: ${dir} not present, skipping`);
    return;
  }
  const rows = readdirSync(dir)
    .map((name) => ({ name, version: versionOf(name) }))
    .filter((row) => row.version !== undefined && statSync(join(dir, row.name)).isFile())
    .sort(byVersionDesc);
  for (const row of rows.slice(keep)) {
    try {
      rmSync(join(dir, row.name), { force: true });
      console.log(`[prune-vsix] ${label}: removed ${row.name}`);
    } catch (error) {
      console.warn(`[prune-vsix] ${label}: could not remove ${row.name}: ${error.message}`);
    }
  }
  console.log(`[prune-vsix] ${label}: kept ${Math.min(rows.length, keep)} of ${rows.length}`);
}

prune(join(projectRoot, "vsix"), "local");
