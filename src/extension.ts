import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import { installCli, readUpdatePolicy, repairCliForUpdate, resolveCli } from "./cli";
import { CLI_INSTALL_GUIDE_URL } from "./cliUpdate";
import { CliUpdateService } from "./cliUpdateService";
import { PtyBridge, type PtySocket } from "./ptyBridge";
import type { CliUpdateState } from "./protocol";
import { AutoCompactWatcher } from "./autoCompact";
import { AutoTitleWatcher } from "./autoTitle";
import { AutostartManager } from "./autostartManager";
import { CompanionHostSupervisor } from "./companionHost";
import { readDisabledMarker } from "./companionSettings";
import { OpenCodeController } from "./controller";
import { registerEditorActions } from "./editorActions";
import {
  ExtensionServer,
  initCompanionSecurity,
  readListenConfig,
  readListenGlobal,
} from "./extensionServer";
import { Log } from "./log";
import { NotificationService } from "./notifications";
import { createRpcDispatcher, maybeNotifyMobileRelease, pruneAttachmentTemp } from "./rpc";
import { SidebarProvider, SIDEBAR_VIEW_ID } from "./sidebarProvider";
import { PanelProvider } from "./panelProvider";
import { AuxPanelManager, type AuxPanelHandles } from "./auxPanels";

/**
 * Settings reconciled by `syncExtensionServer()` (the extension-owned listener).
 * Kept as a named list so `npm run audit` can prove every `opencode2.server.*`
 * setting is classified — a setting in no list silently does nothing (the bug
 * that killed the listener branch shipped in 0.6.44).
 */
const LISTEN_KEYS = [
  "listenEnabled",
  "listenHostname",
  "listenPort",
  "listenUsername",
  "listenPassword",
  "listenCors",
  "listenGlobal",
  "listenTunnel",
] as const;

/** Settings reconciled by `syncAutostart()`. Never reconnects the daemon. */
const AUTOSTART_KEYS = ["startAtLogin"] as const;

/** Settings that need a fresh daemon connection. Spelled out (instead of a
 * catch-all `opencode2.server` check) so every `opencode2.server.*` setting is
 * explicitly classified — `npm run audit` enforces it. */
const RECONNECT_KEYS = ["baseUrl", "mode", "autoStart"] as const;

/** Global-state key: when the user last changed a listen setting themselves. */
const LISTEN_SEEN_KEY = "companion.listen.lastSeen";

/**
 * How often to re-check that the detached companion matches this build.
 *
 * Nothing else reconciles a host once a window is already open, so without this
 * a companion left on an older build would keep serving until the next reload
 * (or forever, for a user who never reloads). Ten minutes is deliberately slow:
 * the check is a health probe, and a real update is not urgent to the second.
 */
const COMPANION_RECONCILE_MS = 10 * 60 * 1000;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  await initCompanionSecurity(context.secrets, context.globalStorageUri.fsPath);
  const log = new Log();
  const controller = new OpenCodeController(log, () => resolveCli(log));
  const extensionServer = new ExtensionServer(
    log,
    () => controller.restart({ force: true }),
    context.globalStorageUri.fsPath,
  );
  const companionSupervisor = new CompanionHostSupervisor(log, context, () => resolveCli(log));
  const autostart = new AutostartManager(log, context, () => resolveCli(log));
  /** Assigned once the sidebar exists; the CLI service pushes state through it. */
  let pushCliUpdate: (() => void) | undefined;
  /** Assigned once the sidebar exists; terminal output flows through it. */
  let ptyView: { data: (id: string, d: string) => void; exit: (id: string, c?: number) => void } = {
    data: () => undefined,
    exit: () => undefined,
  };
  const pty = new PtyBridge({
    // Node's global WebSocket takes headers; the daemon needs the service's
    // basic auth, which the webview never sees.
    openSocket: (url, headers) => new WebSocket(url, { headers }) as unknown as PtySocket,
    endpoint: () => controller.endpoint,
    onData: (id, data) => ptyView.data(id, data),
    onExit: (id, code) => ptyView.exit(id, code),
    log: (message) => log.debug(message),
  });
  const cliUpdate = new CliUpdateService({
    log,
    globalState: context.globalState,
    resolveCli: () => resolveCli(log),
    autoUpdate: () =>
      vscode.workspace.getConfiguration("opencode2").get<boolean>("cli.autoUpdate", false),
    // The CLI's own `update` policy, which the terminal UI obeys too.
    updatePolicy: () => readUpdatePolicy(log),
    onChange: () => pushCliUpdate?.(),
    notify: (message, action) => {
      const buttons = action ? [action.label] : [];
      void vscode.window.showInformationMessage(message, ...buttons).then((choice) => {
        if (action && choice === action.label) action.run();
      });
    },
    // A real daemon restart, not a reconnect: otherwise the new CLI never runs.
    restartService: () => controller.restartDaemon(),
    runningSessions: () => rpc.activeSessionIds().then((ids) => ids.length),
    // Windows locks the running exe, so an update may have to stop the service
    // before npm can replace it (only when the service is ours to stop).
    stopService: () => controller.stopDaemon(),
    ownsDaemon: () => {
      const cfg = vscode.workspace.getConfiguration("opencode2");
      return (
        cfg.get<string>("server.baseUrl", "").trim().length === 0 &&
        cfg.get<"own" | "discover">("server.mode", "own") === "own"
      );
    },
    configuredCliPath: () =>
      vscode.workspace.getConfiguration("opencode2").get<string>("cliPath", ""),
    installCli: () => void vscode.commands.executeCommand("opencode2.installCli"),
    openInstallGuide: () => {
      void vscode.env.openExternal(vscode.Uri.parse(CLI_INSTALL_GUIDE_URL));
    },
    // The CLI's own installer downloads from registry.npmjs.org, and its Bun
    // fetch can fail to reach the release channel at all. Repair by ownership:
    // the installer's binary from opencode.ai, an npm-owned one through npm.
    repairCli: (cli, target) => repairCliForUpdate(log, cli, target),
  });
  /**
   * Editor-tab surfaces are created after the dispatcher (their webviews call
   * back into it), so the handlers reach the manager through this late-bound
   * reference instead of a circular constructor.
   */
  let auxPanelsRef: AuxPanelManager | undefined;
  const auxHandles: AuxPanelHandles = {
    openBtw: (p) =>
      auxPanelsRef?.openBtw(p) ??
      Promise.resolve({ ok: false, message: "Editor tabs are not ready yet." }),
    openSideThread: (p) =>
      auxPanelsRef?.openSideThread(p) ??
      Promise.resolve({ ok: false, message: "Editor tabs are not ready yet." }),
    focusMain: (p) =>
      auxPanelsRef?.focusMain(p) ??
      Promise.resolve({ ok: false, message: "Editor tabs are not ready yet." }),
  };
  const rpc = createRpcDispatcher(
    controller,
    log,
    () => resolveCli(log),
    context.workspaceState,
    extensionServer,
    context.globalState,
    companionSupervisor,
    autostart,
    () => syncExtensionServer(),
    cliUpdate,
    pty,
    auxHandles,
  );
  const provider = new SidebarProvider(
    context.extensionUri,
    controller,
    rpc,
    () => cliUpdate.state,
    pty,
  );
  const panelProvider = new PanelProvider(
    context.extensionUri,
    controller,
    rpc,
    () => cliUpdate.state,
    pty,
  );
  const auxPanels = new AuxPanelManager({
    extensionUri: context.extensionUri,
    controller,
    rpc,
    cliState: () => cliUpdate.state,
    pty,
    focusMain: (sessionID) => provider.focusSession(sessionID),
  });
  auxPanelsRef = auxPanels;
  pushCliUpdate = () => {
    provider.pushCliUpdate();
    auxPanels.pushCliUpdate();
  };
  // The optional voice feature: the palette route to the same call the sidebar
  // button makes. A refusal is always explained, so this is a warning with the
  // reason, never a silent no-op.
  context.subscriptions.push(
    vscode.commands.registerCommand("opencode2.openVoice", async () => {
      const result = await rpc.voice.open();
      if (result.kind === "unavailable") {
        void vscode.window.showWarningMessage(result.reason);
      }
    }),
  );
  // The voice watch loop reports on its own schedule, so its sink is attached
  // once the sidebar provider (the only thing that can post into the composer)
  // exists rather than being wired at construction.
  rpc.voice.setSink({
    onTranscript: (text) => provider.pushVoiceTranscript(text),
    // A spoken request is not a draft: it runs, because that is the difference
    // between a voice call and dictation. It travels as a normal prompt, so it
    // appears in the timeline as a Voice message (`voiceDelegation.ts`) and
    // obeys the same permission rules as anything typed.
    onDelegation: (delegation) => provider.pushVoiceDelegation(delegation.text),
    onEnd: (reason, mode) => {
      const label = mode === "dictate" ? "Dictation" : "Voice session";
      const page = mode === "dictate" ? "dictation page" : "voice page";
      if (reason === "ended") {
        void vscode.window.showInformationMessage(
          mode === "dictate"
            ? "Dictation ended. Any transcript is in the composer."
            : "Voice session ended. Spoken requests went to the agent; any transcript is in the composer.",
        );
        return;
      }
      // Nothing was lost silently: a lost or timed-out watch means the page
      // stopped reporting, which the user needs to know because the page in
      // the browser may still be running.
      void vscode.window.showWarningMessage(
        reason === "timeout"
          ? `${label} watch timed out after 90 minutes. Any new transcript will not reach the composer.`
          : `Lost contact with the ${page}. Any new transcript will not reach the composer.`,
      );
    },
  });
  ptyView = {
    // Every chat surface can own a terminal: the sidebar, the editor panel and
    // any open side-thread tabs each have their own webview.
    data: (id, d) => {
      provider.postPtyData(id, d);
      panelProvider.postPtyData(id, d);
      auxPanels.postPtyData(id, d);
    },
    exit: (id, c) => {
      provider.postPtyExit(id, c);
      panelProvider.postPtyExit(id, c);
      auxPanels.postPtyExit(id, c);
    },
  };
  const autoCompact = new AutoCompactWatcher(controller, log);
  const autoTitle = new AutoTitleWatcher(controller, log);
  const notifications = new NotificationService(
    controller,
    rpc.getActiveSessionId,
    (sid) => provider.focusSession(sid),
    rpc.isSessionAutoAccepted,
  );

  // Status bar mirrors the original UX: connected / connecting / error.
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "opencode2.focus";
  context.subscriptions.push(
    statusBar,
    controller.onDidChangeState((state) => {
      switch (state) {
        case "connected": {
          statusBar.text = "$(check) OpenCode";
          statusBar.tooltip = `Connected to ${controller.baseUrl ?? "OpenCode service"}`;
          statusBar.backgroundColor = undefined;
          break;
        }
        case "connecting": {
          statusBar.text = "$(sync~spin) OpenCode";
          statusBar.tooltip = "Connecting to OpenCode service...";
          statusBar.backgroundColor = undefined;
          break;
        }
        case "error": {
          statusBar.text = "$(warning) OpenCode";
          statusBar.tooltip = "OpenCode connection error. Click to open the sidebar";
          statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
          break;
        }
      }
      statusBar.show();
    }),
  );

  const connect = (): void => {
    void controller.connect().catch(() => {
      /* error state already broadcast; details in output channel */
    });
  };

  const syncExtensionServer = async (): Promise<void> => {
    // Two mutually exclusive homes for the same server. Global mode runs it in
    // a detached process that outlives VS Code; otherwise it stays in-process.
    // Reconcile BOTH on every change so switching modes (or turning it off)
    // can never leave a stale listener on the port.
    const wantGlobal = readListenConfig().enabled && readListenGlobal();
    if (wantGlobal) {
      // Detached host owns the port: release our in-process listener first or
      // the host's bind loses to us and reports EADDRINUSE.
      await extensionServer.stop().catch((err) => log.error("extension server stop failed", err));
      await companionSupervisor.sync().catch((err) => log.error("companion host sync failed", err));
      return;
    }
    await companionSupervisor.sync().catch((err) => {
      log.error("companion host sync failed", err);
    });
    await extensionServer.start().catch((err) => {
      log.error("extension server sync failed", err);
    });
  };

  /** The user's own listen change always beats an older tray disable. */
  const stampListenSeen = (): void => {
    void context.globalState.update(LISTEN_SEEN_KEY, Date.now());
  };

  /**
   * Adopt a "Disable companion" chosen in the tray.
   *
   * The detached host has no way to edit VS Code settings, so it writes this
   * profile's globalStorage `settings.json` (see `companionSettings`) — a file
   * VS Code itself never reads. Without this step the tray's disable would be
   * undone by the next window, which is exactly the "control that lies" we do
   * not ship.
   */
  const adoptTrayDisabled = async (): Promise<void> => {
    const settingsPath = path.join(context.globalStorageUri.fsPath, "settings.json");
    const lastSeen = context.globalState.get<number>(LISTEN_SEEN_KEY, 0);
    const marker = readDisabledMarker(settingsPath, fs, lastSeen);
    if (marker === undefined) return;
    const cfg = vscode.workspace.getConfiguration("opencode2");
    if (cfg.get<boolean>("server.listenEnabled", false)) {
      log.info("companion was disabled from the tray; switching the setting off");
      await cfg.update("server.listenEnabled", false, vscode.ConfigurationTarget.Global);
    }
    await context.globalState.update(LISTEN_SEEN_KEY, marker);
  };

  /**
   * Toast for the manual command. The header indicator is the primary surface
   * for "your CLI is old"; this only appears when the user asked for a check.
   */
  const promptCliUpdate = async (state: CliUpdateState): Promise<void> => {
    if (!state.updateAvailable || !state.latest) return;
    const choice = await vscode.window.showInformationMessage(
      `OpenCode CLI ${state.installed ?? "?"} is installed and ${state.latest} is available.`,
      "Update now",
    );
    // The update is the CLI's own (`opencode upgrade`), which resolves the
    // package manager for whatever install this machine actually has, so there
    // is no longer an install method we have to refuse here.
    if (choice === "Update now") {
      await cliUpdate.update();
    }
  };

  // Startup presence probe: network-free, so it runs even when update checks
  // are off. The sidebar needs to know a CLI is missing to offer the Install
  // button, independent of the rate-limited release-channel check below.
  void cliUpdate.probePresence();
  // Startup check: runs before any connection, so a stale CLI is visible even
  // when no service is running. Rate-limited inside the service.
  if (vscode.workspace.getConfiguration("opencode2").get<boolean>("cli.checkForUpdates", true)) {
    void cliUpdate.check();
  }

  // "Ask About Selection" (editor context menu / Command Palette) stages a
  // composed prompt in the sidebar composer. The webview keeps ownership of
  // sending, so there is one send path and the user sees what will go out.
  registerEditorActions(context, {
    prefill: (text, autoSend) => provider.prefill(text, autoSend),
    attach: (files) => provider.prefillFiles(files),
  });

  // Explorer badges for the files the current turn wrote to. The webview owns
  // attribution (it holds the tool parts); the host only paints the set it
  // reports, and an empty set clears every badge.
  const syncAgentBadges = (): void => {
    const on = vscode.workspace
      .getConfiguration("opencode2")
      .get<boolean>("ui.agentFileBadges", true);
    rpc.agentFiles.setEnabled(on);
  };
  syncAgentBadges();
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(rpc.agentFiles),
    rpc.agentFiles,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("opencode2.ui.agentFileBadges")) syncAgentBadges();
    }),
  );

  context.subscriptions.push(
    log,
    controller,
    extensionServer,
    companionSupervisor,
    autoCompact,
    autoTitle,
    notifications,
    auxPanels,
    rpc.previews,
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(
      () => {
        // Session scope follows the opened folder(s); resync re-applies it.
        provider.notifyResync();
      },
      null,
      context.subscriptions,
    ),
    vscode.commands.registerCommand("opencode2.focus", () => provider.reveal()),
    vscode.commands.registerCommand("opencode2.toggle", () => provider.toggle()),
    /**
     * The transcript's context-menu Copy. The item VS Code adds to a webview
     * menu writes nothing (it copies the workbench document, which has no
     * selection), so message bodies hide that entry and this one is what the
     * user's right-click actually reaches. The text comes from `ui.selection`,
     * and a stale or empty selection is a no-op rather than an empty clipboard.
     */
    vscode.commands.registerCommand("opencode2.copySelection", async () => {
      const text = rpc.getSelectedText();
      if (!text) return;
      await vscode.env.clipboard.writeText(text);
    }),
    vscode.commands.registerCommand("opencode2.openPanel", () => {
      panelProvider.createPanel();
    }),
    vscode.commands.registerCommand("opencode2.refresh", () => {
      connect();
      return provider.reveal();
    }),
    vscode.commands.registerCommand("opencode2.restartService", async () => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "OpenCode: restarting background service...",
        },
        // restartDaemon stops the registered service first: a plain reconnect
        // would keep talking to the old process, which is the whole reason a
        // fresh CLI build never took effect before.
        () => controller.restartDaemon(),
      );
    }),
    vscode.commands.registerCommand("opencode2.openTerminal", async () => {
      const cli = await resolveCli(log);
      const folder = vscode.workspace.workspaceFolders?.[0];
      const terminal = vscode.window.createTerminal({
        name: "OpenCode",
        cwd: folder?.uri.fsPath,
      });
      terminal.show();
      // Quote the path like the provider-auth handoff: sendText splits on
      // spaces, so an unquoted display path (e.g. APPDATA with a space) breaks.
      const bin = `"${(cli?.display ?? "opencode").replace(/"/g, '\\"')}"`;
      terminal.sendText(bin, true);
    }),
    vscode.commands.registerCommand("opencode2.installCli", () =>
      installCli(log, {
        // Decide whether the locked binary needs the service stopped first.
        prepare: () => cliUpdate.prepareInstall(),
        // The terminal is interactive and gives no exit signal, so the watcher
        // re-resolves the CLI and calls this once the binary actually changed.
        onReady: async (outcome, version) => {
          await cliUpdate.finishInstall(outcome, version);
          await provider.reveal();
        },
        onGiveUp: () => cliUpdate.restoreAfterFailedInstall(),
      }),
    ),
    vscode.commands.registerCommand("opencode2.checkCliUpdate", async () => {
      await promptCliUpdate(await cliUpdate.check({ manual: true }));
    }),
    vscode.commands.registerCommand("opencode2.newSession", async () => {
      await provider.reveal();
      await provider.createAndSelectSession();
    }),
    vscode.commands.registerCommand("opencode2.cycleAgent", async (arg?: unknown) => {
      const step = (arg as { step?: number } | undefined)?.step === -1 ? -1 : 1;
      await provider.reveal();
      provider.runPanelAction({ type: "cycleAgent", ...(step === -1 ? { step } : {}) });
    }),
    vscode.commands.registerCommand("opencode2.focusComposer", async () => {
      await provider.reveal();
      provider.runPanelAction({ type: "focusComposer" });
    }),
    // Previous-agent twin of `cycleAgent`: the Keyboard Shortcuts editor
    // cannot set command arguments, so each direction is its own command and
    // either can be bound to any chord the user picks.
    vscode.commands.registerCommand("opencode2.cycleAgentPrevious", async () => {
      await provider.reveal();
      provider.runPanelAction({ type: "cycleAgent", step: -1 });
    }),
    vscode.commands.registerCommand("opencode2.openSessionSwitcher", async () => {
      await provider.reveal();
      provider.runPanelAction({ type: "openSessions" });
    }),
    vscode.commands.registerCommand("opencode2.showExtensionServerUrl", async () => {
      const url = extensionServer.url;
      if (!url) {
        const cfg = vscode.workspace.getConfiguration("opencode2");
        const enabled = cfg.get<boolean>("server.listenEnabled", false);
        if (!enabled) {
          void vscode.window.showInformationMessage(
            "Extension server is disabled. Enable opencode2.server.listenEnabled first.",
          );
        } else {
          void vscode.window.showWarningMessage(
            "Extension server is not running. Check the Output channel for errors.",
          );
        }
        return;
      }
      await vscode.env.clipboard.writeText(url);
      void vscode.window.showInformationMessage(`Copied: ${url}`);
    }),
    vscode.commands.registerCommand("opencode2.restartExtensionServer", async () => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "OpenCode: restarting extension server...",
        },
        () => extensionServer.start(),
      );
    }),
    // Removal is explicit and user-confirmed: VS Code has no uninstall hook, so
    // "I'm removing the extension" has to be a command the user can run first.
    vscode.commands.registerCommand("opencode2.removeLoginItem", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Remove the companion start-at-login item? It also deletes the startup files. A running companion keeps running until you quit it.",
        { modal: true },
        "Remove",
      );
      if (choice !== "Remove") return;
      await autostart.remove();
      void vscode.window.showInformationMessage("Companion start-at-login item removed.");
    }),
    // Tray-less desktops have no other way to end a background companion: the
    // tray icon is the documented control and on many Linux setups (and any
    // headless box) it cannot be drawn at all. This switches the companion off
    // and stops the process, then reports what actually happened instead of
    // leaving a listener behind that no surface can reach.
    vscode.commands.registerCommand("opencode2.stopCompanion", async () => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "OpenCode: stopping the companion...",
        },
        async () => {
          await vscode.workspace
            .getConfiguration("opencode2")
            .update("server.listenEnabled", false, vscode.ConfigurationTarget.Global);
          stampListenSeen();
          await syncExtensionServer();
        },
      );
      const status = await companionSupervisor.status();
      if (status.running) {
        const detail = status.lastStop?.detail ?? `something still holds port ${status.port}`;
        void vscode.window.showWarningMessage(`The companion is still running: ${detail}`);
      } else {
        void vscode.window.showInformationMessage("Companion stopped.");
      }
    }),
    vscode.commands.registerCommand("opencode2.companionServer", async () => {
      // The Companion panel is the whole surface: the settings, the gateway URL
      // and the one-time pairing QR that takes the phone. There is no separate
      // "app link" to hand out, and sending a user to raw settings to find the
      // QR was the old behaviour.
      await provider.reveal();
      provider.openDrawer("companion");
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("opencode2")) return;
      // server.listen* is the extension-owned companion server, server
      // .startAtLogin the login item. Match the real keys explicitly — a prefix
      // needle like "opencode2.server.listen" never matches (VS Code aligns
      // sections at key-segment boundaries and the actual keys are
      // server.listenEnabled etc.), which made both branches shipped in 0.6.44
      // dead: listen changes reconnected the daemon and Settings-UI toggles
      // never started the server.
      const affectsListen = LISTEN_KEYS.some((k) =>
        event.affectsConfiguration(`opencode2.server.${k}`),
      );
      const affectsAutostart = AUTOSTART_KEYS.some((k) =>
        event.affectsConfiguration(`opencode2.server.${k}`),
      );
      // Companion settings must not reconnect the daemon — only the listen /
      // autostart servers themselves resync.
      const affectsDaemon = RECONNECT_KEYS.some((k) =>
        event.affectsConfiguration(`opencode2.server.${k}`),
      );
      if (affectsDaemon || event.affectsConfiguration("opencode2.cliPath")) {
        connect();
      }
      if (affectsListen) {
        // The user's own change wins over any older tray disable.
        stampListenSeen();
        void syncExtensionServer();
      }
      if (affectsListen || affectsAutostart || event.affectsConfiguration("opencode2.cliPath")) {
        // Bind/port/password/CLI are baked into the login payload, so any of
        // them changing must rewrite the artifacts.
        void autostart.sync({ settingChanged: affectsAutostart });
      }
    }),
  );

  connect();
  // Ordered on purpose: adopt what the tray decided, then reconcile the servers,
  // then the login item — the login item depends on both settings above, so
  // running them concurrently could register (or keep) an item for a companion
  // that is about to be switched off.
  void (async () => {
    await adoptTrayDisabled().catch((err) =>
      log.error("companion tray reconciliation failed", err),
    );
    await syncExtensionServer();
    await autostart.sync();
  })();
  // Self-heal a background companion left on an older build. Only runs when
  // global mode is on, so it cannot churn the stop-marker path while the
  // companion is intentionally off.
  const hostReconcileTimer = setInterval(() => {
    const cfg = readListenConfig();
    if (!cfg.enabled || !readListenGlobal()) return;
    void companionSupervisor
      .sync()
      .catch((err) => log.error("companion host reconcile failed", err));
  }, COMPANION_RECONCILE_MS);
  context.subscriptions.push({ dispose: () => clearInterval(hostReconcileTimer) });
  // Attachment copies are written to the temp folder for the daemon to read and
  // nothing else removes them; sweep the ones past their age on every activation.
  void pruneAttachmentTemp().catch((err) => log.debug("attachment prune failed", err));
  void maybeNotifyMobileRelease(context.globalState);
}

export function deactivate(): void {
  // Disposables are registered via context.subscriptions; the shared
  // background service intentionally outlives the window.
}
