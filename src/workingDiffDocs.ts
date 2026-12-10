import * as vscode from "vscode";
import type { WorkingChangeFile } from "./workingDiffPlan";
import { BoundedTextProvider } from "./previewDocs";

/**
 * Working-tree changes viewer.
 *
 * Primary path is VS Code's native multi-file changes editor (the same one
 * Source Control uses) opened via `vscode.changes`: file tree, per-file badges,
 * side-by-side diffs, syntax highlighting and change navigation — all built
 * from URIs (the file on disk vs its `git:` HEAD revision), so the server's
 * patch payload is never involved. That matters twice over: `vcs.diff` stubs
 * the patch for very large files (header only, no hunks) while `vcs.status`
 * keeps reporting real counts, and shipping that patch would move megabytes of
 * text across the RPC bridge in both directions on every click.
 *
 * Fallback (no built-in Git extension, or a non-git VCS): the raw unified
 * diff, served read-only over `opencode-working-diff:` — an untitled
 * `openTextDocument({content})` prompts to save on close, this does not.
 */

/** Cap for the fallback blob so one click cannot freeze the editor. */
const BLOB_LIMIT = 2_000_000;

export class WorkingDiffDocs implements vscode.Disposable {
  private readonly store = new BoundedTextProvider("opencode-working-diff", "wd", 20);

  /**
   * Open the native multi-file changes editor. Returns false when it could not
   * be opened (caller falls back to the raw patch); an empty change set is
   * reported as a notification, not an empty editor.
   *
   * `opts.leftRef` selects what the left side is compared from (default
   * `HEAD`), and `opts.rightRef` replaces the right side's on-disk file with a
   * `git:` blob. Branch review needs only the first (base ref vs working tree);
   * committed review needs both (a ref vs a ref). The `git:` scheme resolves any
   * ref, so neither mode needs a patch renderer of its own.
   */
  async showChanges(
    files: readonly WorkingChangeFile[],
    title: string,
    opts: { leftRef?: string; rightRef?: string } = {},
  ): Promise<boolean> {
    if (files.length === 0) {
      void vscode.window.showInformationMessage(
        "OpenCode: no uncommitted changes in this workspace.",
      );
      return true;
    }
    const refUri = (absPath: string, ref: string): vscode.Uri =>
      vscode.Uri.file(absPath).with({
        scheme: "git",
        query: JSON.stringify({ path: absPath, ref }),
      });
    // [label, original, modified] — Git's SCM view uses the same triples, and
    // `vscode.changes` accepts an absent side for added/deleted files.
    const triples: Array<[vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined]> = files.map(
      (f) => {
        const diskUri = vscode.Uri.file(f.absPath);
        const leftUri = refUri(f.absPath, opts.leftRef ?? "HEAD");
        const rightUri = opts.rightRef ? refUri(f.absPath, opts.rightRef) : diskUri;
        return [
          diskUri,
          f.status === "added" ? undefined : leftUri,
          f.status === "deleted" ? undefined : rightUri,
        ];
      },
    );
    try {
      await vscode.commands.executeCommand("vscode.changes", title, triples);
      return true;
    } catch {
      // No built-in Git provider (or a non-git repo server-side) — fall back.
      return false;
    }
  }

  /** Fallback: the raw unified diff as a read-only document. */
  async show(diff: string, title = "OpenCode Working Diff"): Promise<boolean> {
    const key = this.store.put(this.withHeader(diff, title));
    const uri = vscode.Uri.from({
      scheme: "opencode-working-diff",
      path: "/working-diff.diff",
      query: key,
    });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, {
      preview: true,
      viewColumn: vscode.ViewColumn.Active,
    });
    return true;
  }

  /**
   * Header comment so the tab is self-describing (the document is otherwise an
   * unattributed wall of hunks) plus an explicit truncation note.
   */
  private withHeader(diff: string, title: string): string {
    const body = diff || "(no changes)";
    const truncated = body.length > BLOB_LIMIT;
    const size = `${body.length.toLocaleString("en-US")} chars`;
    return [
      `# ${title}`,
      `# Raw unified diff (${size}).`,
      "# The native changes editor was unavailable, so this is the server's patch text.",
      "# Files the server considers too large are stubbed to their header line.",
      ...(truncated
        ? [`# TRUNCATED to the first ${BLOB_LIMIT.toLocaleString("en-US")} chars.`]
        : []),
      "",
      "",
      truncated ? body.slice(0, BLOB_LIMIT) : body,
    ].join("\n");
  }

  dispose(): void {
    this.store.dispose();
  }
}
