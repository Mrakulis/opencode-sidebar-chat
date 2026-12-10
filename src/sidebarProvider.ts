import * as vscode from "vscode";
import { createApi } from "./apiAdapter";
import type { OpenCodeController } from "./controller";
import { toWireForm, type CliUpdateState, type InboundMessage } from "./protocol";
import type { RpcDispatcher } from "./rpc";
import { preferredDirectory } from "./rpc";
import type { PtyBridge } from "./ptyBridge";
import { WebviewHost } from "./webviewHost";

export const SIDEBAR_VIEW_ID = "opencode2.sidebar";

// Form normalization lives in the shared contract module (`toWireForm`) so the
// host path (`form.created`) and the webview path (`forms.pending`) cannot
// drift. Re-exported here for the existing host callers.
export { toWireForm };

/**
 * Hosts the React chat UI in the sidebar. All server I/O happens in the
 * extension host; this class is the webview boundary for the sidebar view.
 * Shared wiring lives in {@link WebviewHost}.
 */
export class SidebarProvider extends WebviewHost {
  private view?: vscode.WebviewView;
  /**
   * A staged prompt waiting for a webview that can receive it. `post` drops
   * messages when no view exists yet, and a one-shot push would otherwise be
   * lost on the first ask in a window (or while the view is still loading).
   */
  private pendingPrefill?: Extract<InboundMessage, { type: "prefill" }>;
  /** A drawer to open once a webview exists (same reason as `pendingPrefill`). */
  private pendingDrawer?: Extract<InboundMessage, { type: "openDrawer" }>;
  /** A panel shortcut to run once a webview exists (same reason as `pendingDrawer`). */
  private pendingAction?: Extract<
    InboundMessage,
    { type: "cycleAgent" | "focusComposer" | "openSessions" }
  >;

  constructor(
    extensionUri: vscode.Uri,
    controller: OpenCodeController,
    rpc: RpcDispatcher,
    cliState: () => CliUpdateState = () => ({
      updateAvailable: false,
    }),
    pty?: PtyBridge,
  ) {
    super(extensionUri, controller, rpc, cliState, pty);
  }

  protected getWebviews(): vscode.Webview[] {
    return this.view ? [this.view.webview] : [];
  }

  protected override onHello(): void {
    this.flushPrefill();
    this.flushDrawer();
    this.flushAction();
  }

  /**
   * Run a shortcut the webview owns. The host contributes the keybinding, so it
   * is rebindable and listed in Keyboard Shortcuts, but the panel holds the
   * agent list and the composer, so the intent is sent across the bridge. Staged
   * when the view does not exist yet: `post` drops into the void, and a dropped
   * shortcut looks like the key does nothing.
   */
  runPanelAction(
    action: Extract<InboundMessage, { type: "cycleAgent" | "focusComposer" | "openSessions" }>,
  ): void {
    if (this.view) {
      this.post(action);
      return;
    }
    this.pendingAction = action;
  }

  private flushAction(): void {
    const pending = this.pendingAction;
    if (!pending) return;
    this.pendingAction = undefined;
    this.post(pending);
  }

  /**
   * Open one drawer in the panel. Commands reach this before the sidebar view
   * exists in a fresh window, so the message is staged instead of posted into
   * the void (a dropped one looks like the command did nothing).
   */
  openDrawer(id: string): void {
    const message: Extract<InboundMessage, { type: "openDrawer" }> = { type: "openDrawer", id };
    if (this.view) {
      this.post(message);
      return;
    }
    this.pendingDrawer = message;
  }

  private flushDrawer(): void {
    const pending = this.pendingDrawer;
    if (!pending) return;
    this.pendingDrawer = undefined;
    this.post(pending);
  }

  /**
   * Stage a composed prompt in the composer. The webview appends it to the
   * draft and keeps ownership of sending. Delivered immediately when the view
   * exists, otherwise held until the webview announces itself with `hello`.
   */
  prefill(text: string, autoSend = false): void {
    this.stagePrefill({ type: "prefill", text, ...(autoSend ? { autoSend: true } : {}) });
  }

  /**
   * Stage file attachments in the composer (for example the lines selected in
   * the editor, sent as `file:...?start=&end=`). Staged, never sent: the user
   * still supplies the instruction.
   */
  prefillFiles(files: Array<{ uri: string; name?: string }>): void {
    if (files.length === 0) return;
    this.stagePrefill({ type: "prefill", files });
  }

  private stagePrefill(message: Extract<InboundMessage, { type: "prefill" }>): void {
    if (this.view) {
      this.post(message);
      return;
    }
    this.pendingPrefill = message;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.setupWebview(view.webview);

    view.onDidDispose(
      () => {
        this.view = undefined;
        this.clearDisposables();
      },
      null,
      this.disposables,
    );

    // Re-sync state whenever the panel becomes visible — covers the case where
    // a connection resolved while the view was still hidden/not yet mounted.
    view.onDidChangeVisibility(
      () => {
        if (view.visible) this.pushState();
      },
      null,
      this.disposables,
    );
  }

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand(`${SIDEBAR_VIEW_ID}.focus`);
  }

  async toggle(): Promise<void> {
    if (this.view?.visible) {
      await vscode.commands.executeCommand("workbench.action.closeSidebar");
    } else {
      await this.reveal();
    }
  }

  /** Ask the webview to refetch everything (workspace scope changed). */
  notifyResync(): void {
    this.post({ type: "resync" });
  }

  /**
   * Focus the sidebar and (optionally) select a session — used by the
   * permission notification "Review" action so the asking session and its
   * permission card actually surface.
   */
  focusSession(sessionID?: string): void {
    void this.reveal();
    if (sessionID) this.post({ type: "selectSession", id: sessionID });
  }

  /** Create a session in the active workspace and tell the UI to select it. */
  async createAndSelectSession(): Promise<void> {
    try {
      const api = createApi({ getClient: () => this.controller.getClient() });
      const directory = preferredDirectory();
      const session = await api.sessionCreate({ directory });
      this.post({
        type: "selectSession",
        id: session.id,
      } satisfies InboundMessage);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `OpenCode: could not create session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Deliver a held prompt now that the webview can receive it. Called from the
   * `hello` handshake, which is the earliest point the webview's listener is
   * guaranteed to be registered.
   */
  private flushPrefill(): void {
    const pending = this.pendingPrefill;
    if (!pending || !this.view) return;
    this.pendingPrefill = undefined;
    this.post(pending);
  }
}
