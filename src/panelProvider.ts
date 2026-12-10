import * as vscode from "vscode";
import type { OpenCodeController } from "./controller";
import type { CliUpdateState } from "./protocol";
import type { RpcDispatcher } from "./rpc";
import { preferredDirectory } from "./rpc";
import type { PtyBridge } from "./ptyBridge";
import { WebviewHost } from "./webviewHost";

export const PANEL_VIEW_TYPE = "opencode2.panel";

/**
 * Hosts the same React chat UI in a WebviewPanel (editor tab). This is the
 * "eject" surface: the panel can be maximized, split, or moved into a new
 * VS Code window via the native `Move into New Window` command.
 *
 * The panel is a clone of the sidebar app, not a relocation of the sidebar
 * instance. Both can be open simultaneously; each maintains its own UI state
 * (drafts, scroll position, drawers) while sessions and messages come from
 * the shared server.
 */
export class PanelProvider extends WebviewHost {
  private panel?: vscode.WebviewPanel;

  constructor(
    extensionUri: vscode.Uri,
    controller: OpenCodeController,
    rpc: RpcDispatcher,
    cliState: () => CliUpdateState,
    pty?: PtyBridge,
  ) {
    super(extensionUri, controller, rpc, cliState, pty);
  }

  protected getWebviews(): vscode.Webview[] {
    return this.panel ? [this.panel.webview] : [];
  }

  /**
   * Create (or reveal) the panel. Resolves the workspace directory BEFORE
   * the panel takes focus so multi-root workspaces scope identically to the
   * sidebar — once the panel is focused, `activeTextEditor` is undefined and
   * `preferredDirectory()` falls back to the first folder.
   */
  createPanel(): vscode.WebviewPanel {
    if (this.panel) {
      this.panel.reveal();
      return this.panel;
    }

    const workspaceDir = preferredDirectory();

    const panel = vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      "OpenCode",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
        retainContextWhenHidden: true,
      },
    );

    this.panel = panel;
    this.setupWebview(panel.webview, workspaceDir);

    panel.onDidDispose(
      () => {
        this.panel = undefined;
        this.clearDisposables();
      },
      null,
      this.disposables,
    );

    // Re-sync state whenever the panel becomes visible — covers the case where
    // a connection resolved while the panel was hidden behind another tab.
    panel.onDidChangeViewState(
      () => {
        if (panel.visible) this.pushState();
      },
      null,
      this.disposables,
    );

    return panel;
  }

  /** True when the panel is currently open. */
  get isOpen(): boolean {
    return this.panel !== undefined;
  }
}
