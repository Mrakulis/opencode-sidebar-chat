import * as vscode from "vscode";
import * as path from "node:path";

/**
 * Explorer badges for the files the current turn wrote to.
 *
 * The IDE's own tree is the browser, so this annotates it rather than replacing
 * it: a short badge plus a tooltip, and nothing else. No colour is set on
 * purpose, because the built-in Git extension already owns the foreground of
 * modified files and how two providers resolve on one URI is not something we
 * want to depend on.
 *
 * Scope is deliberately one turn. The webview reports the set whenever it
 * changes, and an empty set clears every badge, so a badge can never outlive
 * the turn that caused it.
 */

/** Windows and macOS (APFS default) paths are case-insensitive; fold them. */
function keyOf(target: string): string {
  const normalized = path.normalize(target);
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

export class AgentFileDecorations implements vscode.FileDecorationProvider {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.changeEmitter.event;

  private files = new Set<string>();
  private enabled = true;

  /** Turn the badges on or off without losing the current set. */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.changeEmitter.fire(undefined);
  }

  /** Absolute paths of the files the current turn touched. Empty clears. */
  setFiles(paths: readonly string[]): void {
    const next = new Set(paths.map(keyOf));
    if (next.size === this.files.size && [...next].every((p) => this.files.has(p))) return;
    this.files = next;
    // `undefined` means "every decoration may have changed", which is what a
    // wholesale set replacement is.
    this.changeEmitter.fire(undefined);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!this.enabled || this.files.size === 0) return undefined;
    if (uri.scheme !== "file") return undefined;
    if (!this.files.has(keyOf(uri.fsPath))) return undefined;
    return { badge: "OC", tooltip: "Written by OpenCode in this turn" };
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }
}
