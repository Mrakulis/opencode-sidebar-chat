import * as vscode from "vscode";

/**
 * The artifact preview panel.
 *
 * Core editor API only (`window.createWebviewPanel`), because this extension
 * ships to forks as well as VS Code: no Simple Browser, no `git:` scheme, no
 * built-in-extension command that a fork may not bundle. A webview panel exists
 * everywhere VS Code's API exists.
 *
 * One panel is reused: an artifact preview is a look, not a document you edit,
 * and a new panel per click would fill the tab bar with stale copies of
 * generated output. `enableScripts: false` is the load-bearing security choice -
 * the document also carries `script-src 'none'`, but a browser without scripts
 * enabled cannot be talked out of it by the HTML itself.
 */
export class ArtifactPreviewPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  /**
   * Show `html` under `title`. Reuses the open panel when there is one, so the
   * tab does not multiply.
   */
  show(title: string, html: string): void {
    if (this.panel) {
      this.panel.title = title;
      this.panel.webview.html = html;
      this.panel.reveal(vscode.ViewColumn.Active, false);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "opencode2.artifact",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        // Scripts never run in a preview: see the class comment.
        enableScripts: false,
        // The document is self-contained (styles inlined, images as data URIs),
        // so it needs no resource root and cannot read the workspace.
        localResourceRoots: [],
        retainContextWhenHidden: false,
      },
    );
    panel.webview.html = html;
    panel.onDidDispose(
      () => {
        this.panel = undefined;
      },
      undefined,
      this.disposables,
    );
    this.panel = panel;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    for (const item of this.disposables.splice(0)) item.dispose();
  }
}
