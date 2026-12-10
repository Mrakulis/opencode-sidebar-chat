import * as vscode from "vscode";

/**
 * A bounded, in-memory text-document provider shared by the diff previews.
 *
 * It registers a private content-provider scheme and keeps only the newest
 * `limit` documents, pruning oldest-first, so a preview can never grow without
 * bound. Extracted from the two diff views so their memory rule cannot drift.
 */
export class BoundedTextProvider implements vscode.Disposable {
  private readonly entries = new Map<string, string>();
  private counter = 0;
  private readonly provider: vscode.Disposable;

  constructor(
    scheme: string,
    private readonly keyPrefix: string,
    private readonly limit = 20,
  ) {
    this.provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: (uri: vscode.Uri): string => this.entries.get(uri.query) ?? "",
    });
  }

  /** Store content and return the query key that addresses it. */
  put(content: string): string {
    while (this.entries.size >= this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const key = `${this.keyPrefix}-${Date.now()}-${this.counter++}`;
    this.entries.set(key, content);
    return key;
  }

  dispose(): void {
    this.provider.dispose();
    this.entries.clear();
  }
}
