import * as path from "node:path";
import type { VcsFileChange } from "./protocol";
import { folderLeaf } from "./sessionLabel";

/**
 * Planning for the working-tree changes editor.
 *
 * Deliberately vscode-free (like diffPatch.ts) so the path/status mapping is
 * unit-testable: rpc.ts turns the plan into `vscode.Uri`s and hands it to
 * WorkingDiffDocs.showChanges().
 *
 * Why a plan instead of the server's patch payload: `vcs.diff` returns one
 * FileDiffInfo per file, but the server stubs the patch for very large files
 * (header + `===` only, no hunks) while `vcs.status` still reports real
 * additions/deletions (verified live 2026-09-15 against a 20-file repo:
 * graph.json reported +28137/−33462 with a 157-byte patch). Rendering from
 * URIs — the file on disk vs its `git:` HEAD revision — sidesteps that
 * entirely and avoids moving megabytes of patch text across the RPC bridge.
 */

/** One row of the working-tree changes view. */
export interface WorkingChangeFile {
  /** Path exactly as the server reported it (repo-relative, forward slashes). */
  relative: string;
  /** Absolute on-disk path, resolved against the scoped workspace directory. */
  absPath: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
}

/**
 * Resolve a server-reported change path against the scoped directory.
 * Absolute paths win (both `C:\...` and `/...`); everything else is joined as
 * a POSIX-style relative path, which node normalizes for the host platform.
 */
export function resolveChangePath(directory: string, file: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(file) || file.startsWith("/") || file.startsWith("\\")) {
    return path.normalize(file);
  }
  return path.normalize(path.join(directory, ...file.split("/")));
}

/**
 * Map `vcs.status` rows to changes-view entries. Blank names are dropped and
 * duplicate paths collapse (a duplicate would render twice in the editor).
 * Server order is preserved — it already groups the repo sensibly.
 */
export function planWorkingChanges(
  directory: string,
  rows: readonly VcsFileChange[],
): WorkingChangeFile[] {
  const seen = new Set<string>();
  const out: WorkingChangeFile[] = [];
  for (const row of rows) {
    const relative = row.file.trim();
    if (!relative) continue;
    const absPath = resolveChangePath(directory, relative);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    out.push({
      relative,
      absPath,
      status: row.status,
      additions: row.additions,
      deletions: row.deletions,
    });
  }
  return out;
}

/** `+A −D` totals for the changes-view title. */
export function workingChangeTotals(rows: readonly VcsFileChange[]): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    added += row.additions;
    removed += row.deletions;
  }
  return { added, removed };
}

/** Tab title for the changes editor: repo · branch · file count · ± totals. */
export function workingChangesTitle(opts: {
  directory: string;
  branch?: string;
  fileCount: number;
  added: number;
  removed: number;
}): string {
  // `folderLeaf`, not `path.basename`: the server can report a Windows-style
  // directory to a host that uses the other separator (and vice versa), which
  // `basename` would leave as the full path. Same helper the session labels use.
  const repo = folderLeaf(opts.directory) ?? opts.directory;
  const parts = [repo];
  if (opts.branch) parts.push(opts.branch);
  parts.push(`${opts.fileCount} file${opts.fileCount === 1 ? "" : "s"}`);
  const total = opts.added + opts.removed;
  const counts = total > 0 ? ` (+${opts.added} −${opts.removed})` : "";
  return `OpenCode Changes — ${parts.join(" · ")}${counts}`;
}
