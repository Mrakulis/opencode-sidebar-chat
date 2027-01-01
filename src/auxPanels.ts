import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import type { OpenCodeController } from "./controller";
import type {
  CliUpdateState,
  InboundMessage,
  ResolvedConfig,
  RpcMethod,
  RpcRequest,
} from "./protocol";
import type { RpcDispatcher } from "./rpc";
import type { PtyBridge } from "./ptyBridge";
import { WebviewHost } from "./webviewHost";
import { panelTitle } from "./panelTitle";

/**
 * Editor-tab surfaces that complement the sidebar instead of covering it:
 *
 * - A `/btw` question opens in its own small webview panel (one reusable tab
 *   per session) with a question/answer history and a follow-up box. The main
 *   chat is never blocked and no modal overlays the transcript.
 * - A `/side` thread opens in its own full chat webview panel bound to that
 *   side session, so following up in the side thread leaves the main session
 *   where it was. The tab title names the thread; closing it disposes the host.
 *
 * Every failure is returned to the caller as `{ ok: false, message }` or
 * rendered inside the panel, never thrown through the bridge.
 */

export const SIDE_THREAD_VIEW_TYPE = "opencode2.sideThread";
export const BTW_VIEW_TYPE = "opencode2.btw";

export interface AuxPanelHandles {
  openBtw(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
  openSideThread(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
  focusMain(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
}

interface AuxPanelOptions {
  extensionUri: vscode.Uri;
  controller: OpenCodeController;
  rpc: RpcDispatcher;
  cliState: () => CliUpdateState;
  pty?: PtyBridge;
  focusMain: (sessionID: string) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonce(): string {
  return randomBytes(16).toString("hex");
}

function assetVersion(uri: vscode.Uri): string {
  try {
    return String(Math.round(statSync(uri.fsPath).mtimeMs));
  } catch {
    return "0";
  }
}

function assetUri(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  ...parts: string[]
): vscode.Uri {
  const uri = vscode.Uri.joinPath(extensionUri, ...parts);
  return webview.asWebviewUri(uri).with({ query: `v=${assetVersion(uri)}` });
}

interface BtwPanelData {
  sessionID: string;
  sessionTitle?: string;
  theme: string;
  density: string;
  chatWidth: string;
  textDirection: string;
}

function btwPanelHtml(
  extensionUri: vscode.Uri,
  webview: vscode.Webview,
  data: BtwPanelData,
): string {
  const script = assetUri(webview, extensionUri, "media", "webview", "btw.js");
  const styles = assetUri(webview, extensionUri, "media", "webview", "main.css");
  const nonceValue = nonce();
  const initialData = JSON.stringify(data).replace(/</g, "\\u003c");
  return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonceValue}'; img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource} data:; form-action 'none'; base-uri 'none';" />
<link rel="stylesheet" href="${styles}" />
<title>Side question</title>
</head>
<body>
<div id="root"></div>
<script id="oc2-btw-data" type="application/json">${initialData}</script>
<script nonce="${nonceValue}" src="${script}"></script>
</body>
</html>`;
}

/**
 * The only RPC methods the `/btw` panel may call. Its answers render model
 * output through the markdown sink, so a script there must not reach the rest
 * of the dispatcher (`shell.create`, `pty.create`, `file.read`, ...).
 */
export const BTW_RPC_ALLOWLIST: ReadonlySet<string> = new Set(["btw.ask", "transcript.copy"]);

/**
 * One dedicated `/btw` webview panel. It owns only its own small RPC bridge
 * (`btw.ask`, `transcript.copy`): the full chat RPC dispatcher is shared, but
 * this host does not subscribe to SSE events, config pushes or terminal data.
 */
class BtwPanelHost implements vscode.Disposable {
  private disposed = false;
  private ready = false;
  private readonly pendingQuestions: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly rpc: RpcDispatcher,
    extensionUri: vscode.Uri,
    readonly sessionID: string,
    sessionTitle: string | undefined,
    onDisposed: () => void,
  ) {
    const cfg = vscode.workspace.getConfiguration("opencode2");
    const view = panel.webview;
    view.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media")],
    };
    view.html = btwPanelHtml(extensionUri, view, {
      sessionID,
      ...(sessionTitle ? { sessionTitle } : {}),
      theme: cfg.get<string>("ui.theme", "dark"),
      density: cfg.get<string>("ui.density", "compact"),
      chatWidth: cfg.get<string>("ui.chatWidth", "wide"),
      textDirection: cfg.get<string>("ui.textDirection", "auto"),
    });
    this.disposables.push(
      view.onDidReceiveMessage((raw: unknown) => {
        void this.onMessage(raw);
      }),
    );
    this.panel.onDidDispose(
      () => {
        this.disposed = true;
        onDisposed();
        this.dispose();
      },
      null,
      this.disposables,
    );
  }

  ask(question: string): void {
    const q = question.trim();
    if (!q || this.disposed) return;
    if (!this.ready) {
      this.pendingQuestions.push(q);
      return;
    }
    void this.panel.webview.postMessage({ type: "btwAsk", question: q });
  }

  reveal(): void {
    if (!this.disposed) this.panel.reveal();
  }

  close(): void {
    if (!this.disposed) this.panel.dispose();
  }

  dispose(): void {
    if (this.disposed) {
      for (const d of this.disposables.splice(0)) d.dispose();
      return;
    }
    this.disposed = true;
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  private async onMessage(raw: unknown): Promise<void> {
    if (this.disposed || !raw || typeof raw !== "object") return;
    const message = raw as Record<string, unknown>;
    if (message.type === "hello") {
      this.ready = true;
      for (const question of this.pendingQuestions.splice(0)) {
        void this.panel.webview.postMessage({ type: "btwAsk", question });
      }
      return;
    }
    if (
      message.type !== "rpc" ||
      typeof message.id !== "number" ||
      typeof message.method !== "string"
    ) {
      return;
    }
    if (!BTW_RPC_ALLOWLIST.has(message.method)) {
      void this.panel.webview.postMessage({
        type: "rpcResult",
        id: message.id,
        ok: false,
        error: "method not allowed in this panel",
      });
      return;
    }
    const params =
      message.params && typeof message.params === "object" && !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : {};
    const request: RpcRequest = {
      type: "rpc",
      id: message.id,
      method: message.method as RpcMethod,
      params,
    };
    try {
      const result = await this.rpc.handle(request);
      if (this.disposed) return;
      void this.panel.webview.postMessage({ type: "rpcResult", ...result });
    } catch (error) {
      if (this.disposed) return;
      void this.panel.webview.postMessage({
        type: "rpcResult",
        id: message.id,
        ok: false,
        error: errorText(error),
      });
    }
  }
}

/**
 * A full chat webview panel bound to one side thread session. Reuses the
 * sidebar's React app and the shared SSE/RPC wiring, with the side session
 * staged as `selectSession` once the webview says hello.
 */
class SideThreadPanelHost extends WebviewHost {
  private disposed = false;
  private announced = false;
  /** Closing a side-thread tab must not hang up a voice call started elsewhere. */
  protected override cancelsVoiceOnDispose = false;

  constructor(
    extensionUri: vscode.Uri,
    controller: OpenCodeController,
    rpc: RpcDispatcher,
    cliState: () => CliUpdateState,
    pty: PtyBridge | undefined,
    private readonly panel: vscode.WebviewPanel,
    private readonly sessionID: string,
    onDisposed: () => void,
  ) {
    super(extensionUri, controller, rpc, cliState, pty);
    this.setupWebview(panel.webview);
    panel.onDidDispose(
      () => {
        this.disposed = true;
        this.clearDisposables();
        onDisposed();
      },
      null,
      this.disposables,
    );
    panel.onDidChangeViewState(
      () => {
        if (panel.visible && !this.disposed) this.pushState();
      },
      null,
      this.disposables,
    );
  }

  protected getWebviews(): vscode.Webview[] {
    return this.disposed ? [] : [this.panel.webview];
  }

  protected override getConfig(): ResolvedConfig {
    const cfg = super.getConfig();
    // Several webviews can show the same sessions; only the sidebar should
    // play completion chimes, not every open side-thread tab.
    return { ...cfg, ui: { ...cfg.ui, sounds: false } };
  }

  protected override onHello(): void {
    // Staged after the first hello so it cannot arrive before the app's
    // message listener is registered. A reload re-selects the thread.
    if (!this.announced) this.announced = true;
    this.post({ type: "selectSession", id: this.sessionID } satisfies InboundMessage);
  }

  reveal(): void {
    if (!this.disposed) this.panel.reveal();
  }

  close(): void {
    if (!this.disposed) this.panel.dispose();
  }
}

export class AuxPanelManager implements AuxPanelHandles, vscode.Disposable {
  private readonly sidePanels = new Map<string, SideThreadPanelHost>();
  private readonly btwPanels = new Map<string, BtwPanelHost>();

  constructor(private readonly options: AuxPanelOptions) {}

  async openBtw(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }> {
    const sessionID = typeof params.sessionID === "string" ? params.sessionID.trim() : "";
    const question = typeof params.question === "string" ? params.question.trim() : "";
    if (!sessionID) {
      return {
        ok: false,
        message: "Open a conversation first: a side question reads that chat's context.",
      };
    }
    if (!question) {
      return {
        ok: false,
        message: "Add a question after /btw, for example: /btw why did step 2 fail?",
      };
    }
    const sessionTitle =
      typeof params.sessionTitle === "string" && params.sessionTitle.trim()
        ? params.sessionTitle.trim()
        : undefined;
    try {
      const existing = this.btwPanels.get(sessionID);
      if (existing) {
        existing.ask(question);
        existing.reveal();
        return { ok: true };
      }
      const panel = vscode.window.createWebviewPanel(
        BTW_VIEW_TYPE,
        panelTitle("Side question", sessionTitle),
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "media")],
          retainContextWhenHidden: true,
        },
      );
      try {
        const host = new BtwPanelHost(
          panel,
          this.options.rpc,
          this.options.extensionUri,
          sessionID,
          sessionTitle,
          () => {
            this.btwPanels.delete(sessionID);
          },
        );
        this.btwPanels.set(sessionID, host);
        host.ask(question);
      } catch (error) {
        panel.dispose();
        throw error;
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, message: `Could not open the side question tab: ${errorText(error)}` };
    }
  }

  async openSideThread(
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; message?: string }> {
    const sessionID = typeof params.sessionID === "string" ? params.sessionID.trim() : "";
    if (!sessionID) return { ok: false, message: "No side thread to open." };
    const title = typeof params.title === "string" ? params.title.trim() : undefined;
    try {
      const existing = this.sidePanels.get(sessionID);
      if (existing) {
        existing.reveal();
        return { ok: true };
      }
      const panel = vscode.window.createWebviewPanel(
        SIDE_THREAD_VIEW_TYPE,
        panelTitle("Side thread", title),
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "media")],
          retainContextWhenHidden: true,
        },
      );
      try {
        const host = new SideThreadPanelHost(
          this.options.extensionUri,
          this.options.controller,
          this.options.rpc,
          this.options.cliState,
          this.options.pty,
          panel,
          sessionID,
          () => {
            this.sidePanels.delete(sessionID);
          },
        );
        this.sidePanels.set(sessionID, host);
      } catch (error) {
        panel.dispose();
        throw error;
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, message: `Could not open the side thread tab: ${errorText(error)}` };
    }
  }

  async focusMain(params: Record<string, unknown>): Promise<{ ok: boolean; message?: string }> {
    const sessionID = typeof params.sessionID === "string" ? params.sessionID.trim() : "";
    if (!sessionID) return { ok: false, message: "The main session is not known yet." };
    try {
      this.options.focusMain(sessionID);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: `Could not focus the main session: ${errorText(error)}` };
    }
  }

  postPtyData(ptyID: string, data: string): void {
    for (const host of this.sidePanels.values()) host.postPtyData(ptyID, data);
  }

  postPtyExit(ptyID: string, code?: number): void {
    for (const host of this.sidePanels.values()) host.postPtyExit(ptyID, code);
  }

  pushCliUpdate(): void {
    for (const host of this.sidePanels.values()) host.pushCliUpdate();
  }

  dispose(): void {
    for (const host of this.sidePanels.values()) host.close();
    this.sidePanels.clear();
    for (const host of this.btwPanels.values()) host.close();
    this.btwPanels.clear();
  }
}
