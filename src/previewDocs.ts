import * as vscode from "vscode";
import { BoundedTextStore } from "./previewStore";

/**
 * A bounded, in-memory text-document provider shared by the diff previews.
 *
 * It registers a private content-provider scheme and keeps only the newest
 * `limit` documents, pruning oldest-first, so a preview can never grow without
 * bound. Extracted from the two diff views so their memory rule cannot drift.
 */
export class BoundedTextProvider implements vscode.Disposable {
  private readonly entries: BoundedTextStore;
  private readonly provider: vscode.Disposable;

  constructor(
    scheme: string,
    private readonly keyPrefix: string,
    limit = 20,
  ) {
    this.entries = new BoundedTextStore(
      limit,
      (counter) => `${this.keyPrefix}-${Date.now()}-${counter}`,
    );
    this.provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: (uri: vscode.Uri): string => this.entries.get(uri.query) ?? "",
    });
  }

  /** Store content and return the query key that addresses it. */
  put(content: string): string {
    return this.entries.put(content);
  }

  dispose(): void {
    this.provider.dispose();
    this.entries.clear();
  }
}
