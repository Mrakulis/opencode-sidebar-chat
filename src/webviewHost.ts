import * as vscode from "vscode";
import { statSync } from "node:fs";
import type { OpenCodeController } from "./controller";
import {
  BUILTIN_SHORTCUTS,
  isInbound,
  isToolCardMode,
  resolveShortcutPrefs,
  toWireForm,
  type CliUpdateState,
  type InboundMessage,
  type OutboundMessage,
  type ResolvedConfig,
  type RpcResponse,
  type ToolCardMode,
} from "./protocol";
import type { RpcDispatcher } from "./rpc";
import type { PtyBridge } from "./ptyBridge";

/**
 * Shared webview wiring for both the sidebar view and the editor panel.
 * All server I/O happens in the extension host; this class is the webview
 * boundary: config pushes, connection state, raw V2 events, resync notices,
 * and RPC request/result routing.
 */
export abstract class WebviewHost {
  protected disposables: vscode.Disposable[] = [];
  /**
   * Whether disposing this webview also ends an in-flight voice call. True for
   * the sidebar and the ejects panel (closing the surface you started the call
   * from cancels it); side-thread tabs opt out so closing one never hangs up a
   * call running in the sidebar.
   */
  protected cancelsVoiceOnDispose = true;

  constructor(
    protected readonly extensionUri: vscode.Uri,
    protected readonly controller: OpenCodeController,
    protected readonly rpc: RpcDispatcher,
    /** Current CLI update state, so the header can render it on first paint. */
    protected readonly cliState: () => CliUpdateState = () => ({
      updateAvailable: false,
    }),
    /** Terminal socket bridge; keystrokes arrive as outbound messages. */
    protected readonly pty?: PtyBridge,
  ) {}

  /** All live webviews that should receive host pushes. */
  protected abstract getWebviews(): vscode.Webview[];

  /** Terminal output to the UI (host -> webview). */
  postPtyData(ptyID: string, data: string): void {
    this.post({ type: "ptyData", ptyID, data } satisfies InboundMessage);
  }

  /** Terminal socket closed; the UI marks the tab as exited. */
  postPtyExit(ptyID: string, code?: number): void {
    this.post({
      type: "ptyExit",
      ptyID,
      ...(code !== undefined ? { code } : {}),
    } satisfies InboundMessage);
  }

  protected post(message: InboundMessage | RpcResponse): void {
    for (const w of this.getWebviews()) {
      void w.postMessage(message);
    }
  }

  protected async handle(message: OutboundMessage, pushState: () => void): Promise<void> {
    switch (message.type) {
      case "hello": {
        pushState();
        this.onHello();
        break;
      }
      case "ptyInput": {
        // Keystrokes go straight to the socket; no RPC round trip for latency.
        this.pty?.send(message.ptyID, message.data);
        break;
      }
      case "rpc": {
        const { id, ok, result, error } = await this.rpc.handle(message);
        this.post({ type: "rpcResult", id, ok, result, error });
        break;
      }
    }
  }

  /** Hook for subclasses that need to react to the webview's hello handshake. */
  protected onHello(): void {
    // default: nothing
  }

  /** Push the resolved config (ready) plus live connection state to the UI. */
  protected pushState(): void {
    this.post({
      type: "ready",
      config: this.getConfig(),
    });
    // Always include live connection state — it may have changed while the
    // webview was still loading. The detail rides along for the same reason: a
    // repush used to blank the reason the gate was showing.
    this.post({
      type: "connection",
      state: this.controller.state,
      detail: this.controller.lastErrorDetail,
      lastSession: this.rpc.getLastSession(),
    } satisfies InboundMessage);
    this.pushCliUpdate();
  }

  /** Push the CLI currency state (header indicator + update banner). */
  pushCliUpdate(): void {
    this.post({ type: "cliUpdate", state: this.cliState() } satisfies InboundMessage);
  }

  /**
   * Stage voice transcript text in the composer.
   *
   * The optional voice feature (see `voiceService.ts`) produces text, and the
   * composer is where a *transcript* belongs: it arrives as a draft the user can
   * edit and send, not as a sent prompt, because a transcript is something to
   * read before it becomes an instruction. A spoken *request* is different, and
   * goes through `pushVoiceDelegation`.
   */
  pushVoiceTranscript(text: string): void {
    if (!text.trim()) return;
    this.post({ type: "prefill", text } satisfies InboundMessage);
  }

  /**
   * Send one spoken request into the session.
   *
   * The voice page reports what the user asked for as a Voice delegation prompt
   * (`voiceDelegation.ts`), and this is how it runs. It is **not** a composer
   * prefill: the call is a second input surface, so the draft someone is typing
   * must survive a spoken request and must not be swept into it. The webview
   * sends the prompt through the same path a typed message takes (`sendMessage`),
   * so session creation, model binding, mentions, notices and the permission
   * rules are identical.
   */
  pushVoiceDelegation(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.post({ type: "voiceDelegation", text: trimmed } satisfies InboundMessage);
  }

  protected getConfig(): ResolvedConfig {
    const cfg = vscode.workspace.getConfiguration("opencode2");
    return {
      ui: {
        density: cfg.get<"compact" | "comfortable">("ui.density", "compact"),
        theme: cfg.get<"dark" | "light" | "tokyonight" | "gruvbox" | "nord" | "catppuccin">(
          "ui.theme",
          "dark",
        ),
        chatWidth: cfg.get<"comfortable" | "wide" | "full">("ui.chatWidth", "wide"),
        textDirection: cfg.get<"auto" | "rtl" | "ltr">("ui.textDirection", "auto"),
        accentTint: cfg.get<string>("ui.accentTint") || undefined,
        sounds: cfg.get<boolean>("ui.sounds", true),
        showReasoning: cfg.get<"hide" | "collapsed" | "expanded">("ui.showReasoning", "collapsed"),
        shellToolCards: readToolCardMode(cfg, "ui.shellToolCards"),
        editToolCards: readToolCardMode(cfg, "ui.editToolCards"),
        fullShellOutput: cfg.get<boolean>("ui.fullShellOutput", false),
        messageStats: cfg.get<boolean>("ui.messageStats", true),
        sendKey: cfg.get<"enter" | "ctrlEnter">("composer.sendKey", "enter"),
      },
      models: {
        hidden: cfg.get<string[]>("models.hidden", []),
        favorites: cfg.get<string[]>("models.favorites", []),
        default: cfg.get<string>("models.default", "opencode/big-pickle"),
      },
      // Parsed here, on the host: an unparsable string falls back to the
      // built-in chord once, instead of every keydown re-deciding it.
      shortcuts: resolveShortcutPrefs({
        sessionSwitcher: cfg.get<string>(
          "shortcuts.sessionSwitcher",
          BUILTIN_SHORTCUTS.sessionSwitcher,
        ),
        newSession: cfg.get<string>("shortcuts.newSession", BUILTIN_SHORTCUTS.newSession),
        cycleAgentNext: cfg.get<string>(
          "shortcuts.cycleAgentNext",
          BUILTIN_SHORTCUTS.cycleAgentNext,
        ),
        cycleAgentPrev: cfg.get<string>(
          "shortcuts.cycleAgentPrev",
          BUILTIN_SHORTCUTS.cycleAgentPrev,
        ),
        focusComposer: cfg.get<string>("shortcuts.focusComposer", BUILTIN_SHORTCUTS.focusComposer),
        dockAllow: cfg.get<string>("shortcuts.dockAllow", BUILTIN_SHORTCUTS.dockAllow),
        dockAlways: cfg.get<string>("shortcuts.dockAlways", BUILTIN_SHORTCUTS.dockAlways),
        dockDeny: cfg.get<string>("shortcuts.dockDeny", BUILTIN_SHORTCUTS.dockDeny),
      }),
      cli: {
        autoUpdate: cfg.get<boolean>("cli.autoUpdate", false),
      },
      voice: {
        enabled: cfg.get<boolean>("voice.enabled", false),
        model: cfg.get<string>("voice.model", ""),
      },
      permissions: {
        // Legacy "deny" values (pre-binary mode) fall back to prompting.
        mode:
          cfg.get<"askFirst" | "autoAllow" | "deny">("permissions.mode", "askFirst") === "autoAllow"
            ? "autoAllow"
            : "askFirst",
      },
      agent: {
        autoCompactThreshold: cfg.get<number>("agent.autoCompactThreshold", 0),
      },
    };
  }

  protected renderHtml(webview: vscode.Webview, workspaceDir?: string): string {
    // The webview host caches assets by URL, and the URL's authority stays the
    // same for an extension installed in place, so a rebuilt panel could keep
    // running yesterday's bundle while the host code looked current. The mtime
    // of each asset changes exactly when it is rebuilt, so it is the version.
    const assetVersion = (uri: vscode.Uri): string => {
      try {
        return String(Math.round(statSync(uri.fsPath).mtimeMs));
      } catch {
        return "0";
      }
    };
    const withVersion = (uri: vscode.Uri): vscode.Uri =>
      webview.asWebviewUri(uri).with({ query: `v=${assetVersion(uri)}` });
    const script = withVersion(
      vscode.Uri.joinPath(this.extensionUri, "media", "webview", "main.js"),
    );
    const styles = withVersion(
      vscode.Uri.joinPath(this.extensionUri, "media", "webview", "main.css"),
    );
    // xterm's stylesheet is copied verbatim by esbuild (CSS is not bundled).
    const xtermStyles = withVersion(
      vscode.Uri.joinPath(this.extensionUri, "media", "webview", "xterm.css"),
    );
    const nonce = getNonce();
    const config = this.getConfig();
    const initialConfig = JSON.stringify(
      workspaceDir ? { ...config, workspaceDir } : config,
    ).replace(/</g, "\\u003c");

    return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<!-- blob: is required: a just-staged image in the composer is previewed from
     URL.createObjectURL(file), and a CSP without it silently renders every
     fresh attachment as an empty box until the host round trip answers. -->
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data: blob:; media-src data: blob:; font-src ${webview.cspSource} data:; form-action 'none'; base-uri 'none';" />
<link rel="stylesheet" href="${styles}" />
<link rel="stylesheet" href="${xtermStyles}" />
<title>OpenCode</title>
</head>
<body>
<div id="root"></div>
<script id="oc2-initial-config" type="application/json">${initialConfig}</script>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  /**
   * Shared webview wiring: options, HTML, message handling, event subscriptions.
   * Called by each provider when its webview is created.
   */
  protected setupWebview(webview: vscode.Webview, workspaceDir?: string): void {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };

    const pushState = (): void => this.pushState();

    // A disposed webview cannot tell about its browser voice page any more;
    // stop watching so the next voice/dictation call is not refused for up to
    // 90 minutes by a dead page.
    if (this.cancelsVoiceOnDispose) {
      this.disposables.push({ dispose: () => void this.rpc.voice.cancel() });
    }

    // Immediate push + delayed safety net — the webview JS may not have
    // registered its message listener yet when setup runs, especially during
    // auto-start where connect() resolves asynchronously.
    pushState();
    const repush1 = setTimeout(pushState, 1000);
    const repush2 = setTimeout(pushState, 3000);
    this.disposables.push({
      dispose: () => {
        clearTimeout(repush1);
        clearTimeout(repush2);
      },
    });

    webview.onDidReceiveMessage(
      (raw: unknown) => {
        if (!isInbound(raw)) return;
        void this.handle(raw as unknown as OutboundMessage, pushState);
      },
      null,
      this.disposables,
    );

    // Re-push resolved config so the UI never holds a stale copy.
    vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (event.affectsConfiguration("opencode2")) pushState();
      },
      null,
      this.disposables,
    );

    this.controller.onDidChangeState(
      (state) =>
        this.post({
          type: "connection",
          state,
          // Sent for every state, not only "error": while a retry runs the gate
          // shows this as the detail line, so a slow start explains itself.
          detail: this.controller.lastErrorDetail,
          lastSession: this.rpc.getLastSession(),
        } satisfies InboundMessage),
      null,
      this.disposables,
    );
    this.controller.onEvent(
      (event) => {
        this.post({ type: "event", event } satisfies InboundMessage);
        // Real form requests replace the old text-heuristic "question" flow.
        if ((event as { type?: string }).type === "form.created") {
          // Verified live 2026-09-15: the event nests the form under `data.form`
          // (`data` itself is `{ form: FormInfo }`), unlike `form.request.list()`
          // which returns `{ data: FormInfo[] }`. Unwrap before normalizing, and
          // ignore an unparseable payload so an empty form is never pushed.
          const data = (event as { data?: unknown }).data as { form?: unknown } | undefined;
          const wire = toWireForm(data?.form ?? data);
          if (wire && wire.id) this.post({ type: "form", form: wire } satisfies InboundMessage);
        }
      },
      null,
      this.disposables,
    );
    this.controller.onResync(() => this.post({ type: "resync" }), null, this.disposables);

    webview.html = this.renderHtml(webview, workspaceDir);
  }

  protected clearDisposables(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}

/**
 * Read one tool-card mode, validating rather than trusting the raw value.
 *
 * A settings.json edit (or a value from a future version) must never reach the
 * webview as a string the UI does not understand: an unrecognised value falls
 * back to the documented default instead of silently meaning "collapsed".
 */
function readToolCardMode(
  cfg: vscode.WorkspaceConfiguration,
  key: "ui.shellToolCards" | "ui.editToolCards",
): ToolCardMode {
  const raw = cfg.get<unknown>(key, "latest");
  return isToolCardMode(raw) ? raw : "latest";
}

function getNonce(): string {
  let out = "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

// Node 18+ exposes web crypto; guard for odd runtimes anyway.
declare const crypto: { getRandomValues(array: Uint8Array): Uint8Array };
