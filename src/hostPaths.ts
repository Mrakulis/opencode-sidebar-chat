/**
 * Workspace-root containment for host file handlers (SEC-28).
 *
 * Paths are resolved (relative segments and `.` collapsed) before checking they
 * stay inside one of the allowed roots. On Windows the comparison is
 * case-insensitive, matching the filesystem.
 */
import * as path from "node:path";

export function pathWithinRoots(
  candidate: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  const posix = platform !== "win32";
  const paths = posix ? path.posix : path.win32;
  const caseFold = !posix;
  const norm = (value: string): string => {
    const resolved = paths.resolve(value);
    return caseFold ? resolved.toLowerCase() : resolved;
  };
  const target = norm(candidate);
  for (const root of roots) {
    if (!root || root.includes("\0")) continue;
    const base = norm(root);
    const rel = paths.relative(base, target);
    if (rel === "" || (!rel.startsWith("..") && !paths.isAbsolute(rel))) return true;
  }
  return false;
}
