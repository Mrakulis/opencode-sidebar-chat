import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons";
import { MOBILE_APP } from "../lib/mobileApp";

/** Closed-beta badge on the mobile icon; driven by `betaUrl` in the protocol. */
const BETA_PILL = Boolean(MOBILE_APP.learnMoreUrl);

interface Props {
  title?: string;
  sessionId?: string;
  /** Waiting follow-ups for the active session; shows a badge when > 0. */
  inboxCount?: number;
  /** Companion server running — the Mobile icon turns green. */
  companionRunning?: boolean;
  /** Service state shown as a compact live indicator in the app bar. */
  connected: boolean;
  /** The active session is currently working. */
  busy: boolean;
  /** Create and select a fresh session. */
  onNewSession(): void;
  workspaceName?: string;
  branch?: string;
  /** Working-tree change counts for the branch chip badge. */
  vcsDiff?: { files?: number; added: number; removed: number };
  drawerOpen: boolean;
  onToggleDrawer(): void;
  onRename(title: string): Promise<void>;
  onCopyTranscript(): Promise<void>;
  onFork(): Promise<void>;
  /** Abandon a staged revert (session.revert.clear) when available. */
  onRevertClear?(): Promise<void> | void;
  onOpenInbox(): void;
  /** Opens the global usage/stats drawer (session-independent). */
  onOpenUsage(): void;
  /** Reattach to the service already running, without stopping it. */
  onRestartService?(): void;
  /** Stop the background service and start it again from the CLI on disk. */
  onRestartDaemon?(): void;
  /** Open the shell panel (server-owned commands). */
  onOpenShell?(): void;
  /** How many shell commands are still running; shown in the menu label. */
  shellRunning?: number;
  /** Open the interactive terminal panel. */
  onOpenTerminal?(): void;
  /**
   * The optional voice feature (off by default). Rendered only when the host
   * reports it enabled, so the header never shows a control a user did not ask
   * for; clicking it opens the companion's voice page in the browser.
   */
  voiceEnabled?: boolean;
  onOpenVoice?(): void;
  /** Open the session environment editor. */
  onOpenEnvironment?(): void;
  /** CLI currency: renders the update pill in the meta row when set. */
  cliUpdate?: {
    installed?: string;
    latest?: string;
    updateAvailable: boolean;
    /** An update is running right now. */
    updating?: boolean;
  };
  /** Reveal the update banner (the chip is the shortcut to it). */
  onOpenCliUpdate?(): void;
  onOpenWorkingDiff(): void;
  /** Review the working tree against a base ref, or since a commit. */
  onReviewBranch?(): void;
  onReviewCommit?(): void;
  /** Scheduled prompts: list, pause and remove what the daemon will run. */
  onOpenSchedules?(): void;
  /** Published artifacts for this workspace. */
  onOpenArtifacts?(): void;
  /** Indexed images/video/audio/documents for the active session (2.6+). */
  onOpenAssets?(): void;
  /** The daemon's skill catalog, with one skill file readable at a time. */
  onOpenSkills?(): void;
  /** Read aloud and browser dictation over the daemon's 2.6 speech models. */
  onOpenSpeech?(): void;
  onOpenSavedPermissions(): void;
  onOpenInstructions(): void;
  onOpenWorktrees(): void;
  onOpenPlan(): void;
  onOpenManager(): void;
  onOpenProviders(): void;
  onOpenMcp(): void;
  /** Reload server config in place; running sessions keep going. */
  onReloadConfig(): void;
  onOpenCompanion(): void;
  onOpenTipJar(): void;
  onOpenSettings(): void;
  /** Appearance: the theme list and reasoning visibility live in a drawer. */
  onOpenThemes(): void;
  /** The conversation timeline, so it is not slash-command-only. */
  onOpenTimeline(): void;
  /** Persistent side threads of the active session (OpenCode 2.7.0). */
  onOpenSideThreads?(): void;
  /** Browse the sidebar's client-side slash commands. */
  onOpenHelp?(): void;
  /** Session actions that used to exist only as slash commands. */
  onCompactSession(): void;
  onRetryLastPrompt(): void;
  onUndoLastTurn(): void;
  onRedoLastTurn(): void;
  onExportSession(): void;
  onImportSession(): void;
  /** There is an assistant turn to undo. */
  canUndo?: boolean;
  /** A revert is staged, so redo restores something. */
  canRedo?: boolean;
  /** Open the opencode config file in VS Code (`/editor`). */
  onOpenConfig(): void;
}

export function HeaderBar(props: Props) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileNew, setMobileNew] = useState(() => {
    try {
      return localStorage.getItem("oc2.mobile.seen") !== "1";
    } catch {
      return true;
    }
  });
  const menuRef = useRef<HTMLDivElement | null>(null);

  /**
   * Shared by both companion promo surfaces (the header pill and the meta
   * chip): opening either one retires the one-time "new" dot.
   */
  const openCompanion = (): void => {
    try {
      localStorage.setItem("oc2.mobile.seen", "1");
    } catch {
      /* storage unavailable — non-fatal */
    }
    setMobileNew(false);
    props.onOpenCompanion();
  };

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent): void => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const item = (
    label: string,
    onClick: () => void,
    opts?: { disabled?: boolean; title?: string; key?: string; leading?: ReactNode },
  ) => (
    <button
      key={opts?.key}
      type="button"
      className="menu-item"
      disabled={opts?.disabled}
      title={opts?.title}
      onClick={() => {
        setMenuOpen(false);
        onClick();
      }}
    >
      {opts?.leading}
      {label}
    </button>
  );

  const cliBadge = props.cliUpdate?.updateAvailable === true;
  const hasMeta = Boolean(props.workspaceName || props.branch || cliBadge);

  return (
    <header className="header">
      <div className="header-main">
        <button
          type="button"
          className={`iconbtn${props.drawerOpen ? " active" : ""}`}
          title="Sessions"
          aria-label="Sessions"
          onClick={props.onToggleDrawer}
        >
          <Icon name="menu" />
        </button>

        {renaming ? (
          <input
            className="rename"
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void props.onRename(draft.trim() || "Untitled");
                setRenaming(false);
              }
              if (e.key === "Escape") setRenaming(false);
            }}
            onBlur={() => setRenaming(false)}
          />
        ) : (
          <span
            className="title"
            title={props.title ?? "New session"}
            onDoubleClick={() => {
              setDraft(props.title ?? "");
              setRenaming(true);
            }}
          >
            <span className="title-text">{props.title ?? "New session"}</span>
            <button
              type="button"
              className="rename-pencil"
              title="Rename session"
              aria-label="Rename session"
              onClick={(e) => {
                e.stopPropagation();
                setDraft(props.title ?? "");
                setRenaming(true);
              }}
            >
              <Icon name="pencil" size={12} />
            </button>
          </span>
        )}

        <div className="header-right" ref={menuRef}>
          <span
            className={`header-live-state${props.connected ? " online" : " offline"}${
              props.busy ? " busy" : ""
            }`}
            title={
              !props.connected
                ? "OpenCode service offline"
                : props.busy
                  ? "OpenCode is working"
                  : "OpenCode is connected"
            }
            aria-label={
              !props.connected
                ? "OpenCode service offline"
                : props.busy
                  ? "OpenCode is working"
                  : "OpenCode is connected"
            }
          >
            <span className="header-live-dot" aria-hidden />
            <span className="header-live-label">
              {!props.connected ? "Offline" : props.busy ? "Working" : "Ready"}
            </span>
          </span>
          {props.sessionId && (props.inboxCount ?? 0) > 0 && (
            <button
              type="button"
              className="iconbtn iconbtn-dot"
              title={`${props.inboxCount} waiting follow-up${props.inboxCount === 1 ? "" : "s"}`}
              aria-label="Waiting follow-ups"
              onClick={props.onOpenInbox}
            >
              <Icon name="inbox" />
              <span className="count-badge" aria-hidden>
                {props.inboxCount}
              </span>
            </button>
          )}
          {props.voiceEnabled && (
            <button
              type="button"
              className="iconbtn"
              title="Open a voice session in your browser"
              aria-label="Open a voice session in your browser"
              onClick={() => props.onOpenVoice?.()}
            >
              <Icon name="mic" />
            </button>
          )}
          <button
            type="button"
            className="iconbtn header-new-session"
            title="New session"
            aria-label="New session"
            onClick={props.onNewSession}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className={`iconbtn iconbtn-dot mobile-pill${props.companionRunning ? " companion-on" : ""}${
              mobileNew ? "" : " settled"
            }`}
            title={`${
              props.companionRunning
                ? "Companion server running · open Mobile & Companion"
                : `Pair your phone or tablet · ${MOBILE_APP.name} (${MOBILE_APP.pricing})`
            }${BETA_PILL ? " · closed testing" : ""}`}
            aria-label={MOBILE_APP.pairLabel}
            onClick={openCompanion}
          >
            <Icon name="mobileDevices" />
            <span className="mobile-pill-label">{MOBILE_APP.pairLabel}</span>
            {mobileNew && <span className="icon-dot" aria-hidden />}
          </button>
          <div className="picker">
            <button
              type="button"
              className="iconbtn"
              title="More actions"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Icon name="overflow" />
            </button>
            {menuOpen && (
              <div className="menu" role="menu">
                <div className="menu-section">session</div>
                {item("New session", props.onNewSession)}
                {item("Copy transcript", () => void props.onCopyTranscript(), {
                  disabled: !props.sessionId,
                })}
                {item("Fork session", () => void props.onFork(), {
                  disabled: !props.sessionId,
                  title: "Branch this session into a new one",
                })}
                {item("Timeline…", props.onOpenTimeline, {
                  disabled: !props.sessionId,
                  title: "Every turn in this conversation, with jump-to-turn and fork-from-here",
                })}
                {item("Side threads…", () => props.onOpenSideThreads?.(), {
                  title:
                    "Persistent follow-up conversations forked from this chat (/side starts one)",
                })}
                {item("Compact session", props.onCompactSession, {
                  disabled: !props.sessionId,
                  title: "Let the server summarize the conversation to free context",
                })}
                {item("Retry last prompt", props.onRetryLastPrompt, {
                  disabled: !props.sessionId,
                  title: "Resend the last prompt, e.g. after a provider error",
                })}
                {item("Undo last turn", props.onUndoLastTurn, {
                  disabled: !props.sessionId || props.canUndo === false,
                  title: "Revert the newest turn and its file changes",
                })}
                {item("Redo reverted turn", props.onRedoLastTurn, {
                  disabled: !props.sessionId || !props.canRedo,
                  title: "Restore what the last Undo took away",
                })}
                {item("Discard staged revert", () => void props.onRevertClear?.(), {
                  disabled: !props.sessionId || !props.onRevertClear || !props.canRedo,
                  title: "Abandon a staged revert without undoing",
                })}
                {item("Export session…", props.onExportSession, {
                  disabled: !props.sessionId,
                  title: "Save this session as a re-importable JSON file",
                })}
                {item("Import session…", props.onImportSession, {
                  title: "Open a session export as a new session",
                })}

                <div className="menu-section">review</div>
                {item("Follow-ups…", props.onOpenInbox, {
                  disabled: !props.sessionId,
                  title: "Waiting follow-ups for this session",
                })}
                {item("Working changes", props.onOpenWorkingDiff, {
                  title: "Review uncommitted changes file by file (native diff)",
                })}
                {item("Against a branch…", () => props.onReviewBranch?.(), {
                  title: "Review everything the working tree changes relative to another branch",
                })}
                {item("Since a commit…", () => props.onReviewCommit?.(), {
                  title: "Review everything the working tree changes since a commit or tag",
                })}
                {item("Plan checklist…", props.onOpenPlan, {
                  title: "Interactive checklist for implementation_plan.md",
                })}
                {item("Automations…", () => props.onOpenSchedules?.(), {
                  title: "What the daemon will run on a timer, and pause or remove it",
                })}
                {item("Artifacts…", () => props.onOpenArtifacts?.(), {
                  title: "Preview what the daemon published for this workspace",
                })}
                {item("Session assets…", () => props.onOpenAssets?.(), {
                  disabled: !props.sessionId,
                  title: "Images, video, audio and documents indexed for this session",
                })}

                <div className="menu-section">workspace</div>
                {item("Instructions…", props.onOpenInstructions, {
                  disabled: !props.sessionId,
                  title: "Project rules and instructions",
                })}
                {item("Worktrees…", props.onOpenWorktrees)}
                {item("Environment…", () => props.onOpenEnvironment?.(), {
                  disabled: !props.sessionId,
                  title: "Environment variables for this session's tools",
                })}
                {item("Terminal…", () => props.onOpenTerminal?.(), {
                  title: "An interactive terminal on the host, owned by the service",
                })}
                {item("Shell…", () => props.onOpenShell?.(), {
                  title: "Run commands on the host with durable output, or inside this session",
                  leading:
                    (props.shellRunning ?? 0) > 0 ? (
                      <span className="menu-badge">{props.shellRunning}</span>
                    ) : undefined,
                })}
                {item("Skills…", () => props.onOpenSkills?.(), {
                  title: "The daemon's skill catalog; read a skill's SKILL.md or a registered file",
                })}

                <div className="menu-section">configure</div>
                {item("Models…", props.onOpenManager)}
                {item("Providers…", props.onOpenProviders)}
                {item("MCP servers…", props.onOpenMcp)}
                {item("Speech…", () => props.onOpenSpeech?.(), {
                  title: "Read replies aloud or dictate into the composer with 2.6 speech models",
                })}
                {item("Saved permissions…", props.onOpenSavedPermissions)}
                {item("Open config file", props.onOpenConfig, {
                  title: "Open opencode.json in VS Code",
                })}
                {item("VS Code settings", props.onOpenSettings, {
                  title: "Open this extension's settings in VS Code",
                })}
                {item("Slash commands…", () => props.onOpenHelp?.(), {
                  title: "Browse the sidebar's client-side slash commands",
                })}
                {item("Reload configuration", props.onReloadConfig, {
                  title:
                    "Re-read opencode.json without restarting the service; running sessions keep going",
                })}

                <div className="menu-section">appearance</div>
                {item("Themes…", props.onOpenThemes, {
                  title: "Sidebar palette and reasoning visibility",
                })}

                <div className="menu-sep" />
                {item("Restart background service", () => props.onRestartDaemon?.(), {
                  title:
                    "Stop the service and start it again from the CLI on disk, so a newly installed build takes effect. Running sessions stop, so it asks first.",
                })}
                {item("Reconnect only", () => props.onRestartService?.(), {
                  title:
                    "Drop the connection and reattach to the service already running. Keeps running sessions, but does not load a new build.",
                })}
                {item("Usage…", props.onOpenUsage, {
                  title: "Tokens, cost, streaks and tool reliability",
                })}
                {item("Mobile & Companion…", props.onOpenCompanion, {
                  title: `${MOBILE_APP.deviceBlurb} · ${MOBILE_APP.pricing}, plus the pairing server`,
                })}
                {item("Tip Jar…", props.onOpenTipJar, {
                  title: "Support OpenCode development",
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {hasMeta && (
        <div className="header-meta">
          {props.workspaceName && (
            <span className="ws-chip" title={props.workspaceName}>
              <Icon name="folder" size={12} />
              <span className="ws-chip-text">{props.workspaceName}</span>
            </span>
          )}
          {props.branch && (
            <button
              type="button"
              className="ws-chip branch-chip"
              title={
                props.vcsDiff
                  ? `Git branch: ${props.branch}. Click to review ${
                      props.vcsDiff.files ?? 0
                    } changed file${props.vcsDiff.files === 1 ? "" : "s"} (side-by-side diff)`
                  : `Git branch: ${props.branch}. Click to review working-tree changes`
              }
              onClick={props.onOpenWorkingDiff}
            >
              <Icon name="branch" size={12} />
              <span className="ws-chip-text">{props.branch}</span>
              {props.vcsDiff && props.vcsDiff.added + props.vcsDiff.removed > 0 && (
                <span className="branch-diff">
                  {props.vcsDiff.added > 0 && <span className="add">+{props.vcsDiff.added}</span>}
                  {props.vcsDiff.removed > 0 && (
                    <span className="del">−{props.vcsDiff.removed}</span>
                  )}
                </span>
              )}
            </button>
          )}
          {cliBadge && (
            <button
              type="button"
              className="ws-chip cli-chip"
              title={
                props.cliUpdate?.updating
                  ? "Updating the OpenCode CLI…"
                  : `OpenCode CLI ${props.cliUpdate?.latest ?? ""} is available (installed ${
                      props.cliUpdate?.installed ?? "?"
                    }). Click to update the CLI with its own "opencode upgrade".`
              }
              disabled={props.cliUpdate?.updating === true}
              onClick={() => props.onOpenCliUpdate?.()}
            >
              <Icon name="refresh" size={12} />
              <span className="ws-chip-text">
                {props.cliUpdate?.updating
                  ? "Updating CLI…"
                  : `CLI ${props.cliUpdate?.installed ?? "?"} → ${props.cliUpdate?.latest}`}
              </span>
            </button>
          )}
        </div>
      )}
    </header>
  );
}
