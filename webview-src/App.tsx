import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResolvedConfig, SettingKey, VoiceOpenResult, WireForm } from "../src/protocol";
import { resolveShortcutPrefs, THEME_IDS, toWireForm } from "../src/protocol";
import { eventMatchesShortcut } from "./lib/shortcuts";
import type { SlashEntry } from "./lib/slash";
import { isAssistant, isUser, rpc, type AnyMessage, type SessionSummary } from "./lib/rpc";
import { formatWebSearchPrompt, parseWebCommand } from "./lib/websearch";
import { isBtwCommand, parseBtwCommand } from "./lib/btw";
import { isSideCommand, parseSideCommand } from "./lib/side";
import { parseGoalChangedEvent, type GoalState } from "../src/goalState";
import {
  contextPercent,
  formatCost,
  formatTokens,
  liveContextStepTokens,
  truncate,
} from "./lib/format";
import { modelKey, pickNewSessionModel, toggleInList } from "./lib/models";
import { chime } from "./lib/sound";
import { actionsForEvent, type UiAction } from "./lib/events";
import { drawerSetter, isDrawerId, type DrawerId } from "./lib/drawers";
import { lastTurnChanges } from "./lib/turnChanges";
import { sessionTodos } from "./lib/todos";
import { useShellWatches } from "./lib/useShellWatches";
import { useCompanionRunning } from "./lib/useCompanionRunning";
import { useMobileBetaBar } from "./lib/useMobileBetaBar";
import { MOBILE_APP } from "./lib/mobileApp";
import { useVcs } from "./lib/useVcs";
import { useCliUpdate } from "./lib/useCliUpdate";
import { useRefreshTicks } from "./lib/useRefreshTicks";
import { useTurnActions } from "./lib/useTurnActions";
import { useMessageRefresh } from "./lib/useMessageRefresh";
import { useSessions } from "./lib/useSessions";
import { useAnnouncer } from "./lib/live";
import { blockingWork } from "./lib/backgroundWork";
import {
  appendCompactionDelta,
  applyDelta,
  resetCompactionDelta,
  type DeltaEvent,
} from "./lib/deltas";
import {
  planAutoReplies,
  RespondedTracker,
  sameSessionPending,
  lostReplyIds,
  type PermissionCardData,
  type WirePermissionFileDiff,
} from "./lib/permissions";
import { errorMessage, PROVIDERISH_RE } from "./lib/failure";
import {
  buildEditedFollowUp,
  toFollowUpItems,
  type FollowUpFile,
  type FollowUpItem,
} from "./lib/inbox";
import type { AgentMention, SkillMention } from "./lib/mentions";
import {
  createInboxReplacementID,
  firstQueuedFollowUp,
  type InboxReplaceResult,
} from "./lib/inboxEdit";
import type { QuestionItem } from "./lib/questions";
import {
  findStaleQuestionAbort,
  hasPendingForm,
  hasPendingQuestionGate,
  planQuestionHandback,
} from "./lib/questionHandback";
import { HeaderBar } from "./components/HeaderBar";
import { LiveRegion, SkeletonRows } from "./components/Loading";
import { SessionsDrawer } from "./components/SessionsDrawer";
import { ModelManager } from "./components/ModelManager";
import { ProvidersDrawer } from "./components/ProvidersDrawer";
import { McpDrawer } from "./components/McpDrawer";
import { Feed } from "./components/Feed";
import { Dock } from "./components/Dock";
import { SavedPermissionsDrawer } from "./components/SavedPermissionsDrawer";
import { InstructionsDrawer } from "./components/InstructionsDrawer";
import { WorktreesDrawer } from "./components/WorktreesDrawer";
import { TimelineDrawer } from "./components/TimelineDrawer";
import { ThemesDrawer } from "./components/ThemesDrawer";
import { InboxDrawer } from "./components/InboxDrawer";
import { UsageDrawer } from "./components/UsageDrawer";
import { ShellDrawer } from "./components/ShellDrawer";
import { EnvironmentDrawer } from "./components/EnvironmentDrawer";
import { TerminalPanel } from "./components/TerminalPanel";
import { CompanionDrawer } from "./components/CompanionDrawer";
import { Composer } from "./components/Composer";
import { StatusStrip } from "./components/StatusStrip";
import { TodoStrip } from "./components/TodoStrip";
import { GoalStrip } from "./components/GoalStrip";
import { ConnectionGate, NoSessionsState } from "./components/ConnectionStates";
import { Icon } from "./components/icons";
import { SubagentsDrawer } from "./components/SubagentsDrawer";
import { PlansDrawer } from "./components/PlansDrawer";
import { ArtifactsDrawer } from "./components/ArtifactsDrawer";
import { AssetsDrawer } from "./components/AssetsDrawer";
import { SpeechDrawer } from "./components/SpeechDrawer";
import { audioDataUrl } from "./lib/speech";
import { SchedulesDrawer } from "./components/SchedulesDrawer";
import { SideThreadsDrawer } from "./components/SideThreadsDrawer";
import { HelpDrawer } from "./components/HelpDrawer";
import { SkillsDrawer } from "./components/SkillsDrawer";
import { childrenOf, isSubagentActive } from "./lib/subagents";

type Conn = "connected" | "connecting" | "error";

interface InboxEditSession {
  sessionID: string;
  item: FollowUpItem;
  /** Stable across retries so a lost response cannot admit a second item. */
  replacementID: string;
}

/** Pull proposed-change metadata out of a permission payload (defensive). */
function extractPermissionFiles(metadata: unknown): WirePermissionFileDiff[] | undefined {
  const files = (metadata as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files)) return undefined;
  const clean: WirePermissionFileDiff[] = [];
  for (const f of files) {
    if (
      typeof f === "object" &&
      f !== null &&
      typeof (f as { file?: unknown }).file === "string" &&
      typeof (f as { patch?: unknown }).patch === "string"
    ) {
      const rec = f as Record<string, unknown>;
      clean.push({
        file: rec.file as string,
        patch: rec.patch as string,
        additions: typeof rec.additions === "number" ? rec.additions : undefined,
        deletions: typeof rec.deletions === "number" ? rec.deletions : undefined,
        status: typeof rec.status === "string" ? rec.status : undefined,
      });
    }
  }
  return clean.length > 0 ? clean : undefined;
}

// Drawer ids and the single-drawer invariant live in `lib/drawers`.

/**
 * How long a parked question waits for the gate -> form handshake before the
 * legacy hand-back interrupt fires. The permission list refetch is debounced
 * (~150ms), so an immediate interrupt can beat the form and cancel the very run
 * we are trying to answer. Only old servers that never create a form need the
 * interrupt at all.
 */
const QUESTION_GRACE_MS = 1500;

/** Max auto-reply attempts per permission request before we stop trying. */
const AUTO_REPLY_MAX_ATTEMPTS = 3;

/** Shallow equality for the pending-permission list (skips churn re-renders). */
function samePermissionList(a: PermissionCardData[], b: PermissionCardData[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.requestID !== y.requestID ||
      x.sessionID !== y.sessionID ||
      x.action !== y.action ||
      x.resources.length !== y.resources.length ||
      x.resources.some((r, j) => r !== y.resources[j]) ||
      (x.save?.length ?? 0) !== (y.save?.length ?? 0) ||
      (x.save ?? []).some((s, j) => s !== (y.save ?? [])[j]) ||
      (x.files?.length ?? 0) !== (y.files?.length ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

function sameSessionDirectory(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  const normalize = (value: string): string => value.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const a = normalize(left);
  const b = normalize(right);
  return a === b || (/^[A-Za-z]:\//.test(a) && a.toLowerCase() === b.toLowerCase());
}

export function App() {
  const [conn, setConn] = useState<Conn>("connecting");
  const [forms, setForms] = useState<WireForm[]>([]);
  const { ticks, bump } = useRefreshTicks();
  /** Transient error from overflow-menu actions (import/export/undo…). */
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  /** Mirror of `messages` so event handlers can merge deltas without stale closures. */
  const messagesRef = useRef<AnyMessage[]>([]);
  /** Last message reverted from (so Redo can distinguish itself from Undo). */
  const revertTargetRef = useRef<string | undefined>(undefined);
  const [connDetail, setConnDetail] = useState<string | undefined>(undefined);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const {
    sessions,
    setSessions,
    activeRunning,
    setActiveRunning,
    busySessions,
    setBusySessions,
    busySessionsRef,
    active,
    busy,
  } = useSessions(activeId);
  const [messages, setMessages] = useState<AnyMessage[]>([]);
  /**
   * Files the current turn wrote to. Attribution is pure (`lib/turnChanges`)
   * and shared: the feed's review chip and the host's Explorer badges both read
   * this one value, so the two can never disagree about what changed.
   */
  const turnChanges = useMemo(() => lastTurnChanges(messages), [messages]);

  // Tell the host which files to badge. It replaces the set wholesale, so an
  // empty list clears every badge (a turn that wrote nothing, or a session
  // switch), which is what keeps a badge from outliving its turn.
  //
  // Sent once per distinct path list, not once per render: `messages` changes on
  // every streamed chunk, and the old effect posted the same list dozens of
  // times a second, re-resolving every path on the host each time.
  const agentFilesKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const files = turnChanges.map((c) => c.path);
    const key = files.join("\n");
    if (key === agentFilesKeyRef.current) return;
    agentFilesKeyRef.current = key;
    void rpc.call("ui.agentFiles", { files }).catch(() => undefined);
  }, [turnChanges]);
  const [retryPending, setRetryPending] = useState(false);
  /** Full streamed text per `${messageId}|${kind}` — survives refetches. */
  const deltaAccRef = useRef(new Map<string, string>());
  /**
   * Session id -> its directory. Shell reads are LOCATION-scoped: a tool's
   * `shellID` is only resolvable within the directory the session runs in, and
   * asking without one answers "Shell command not found" (verified live, the
   * same class of trap as the permission and form list fan-out).
   */
  const sessionDirByIdRef = useRef(new Map<string, string>());
  useEffect(() => {
    const byId = new Map<string, string>();
    for (const session of sessions) {
      const directory = session.location?.directory;
      if (typeof directory === "string" && directory.length > 0) byId.set(session.id, directory);
    }
    sessionDirByIdRef.current = byId;
  }, [sessions]);

  const { watchShellOutput, stopShellWatch } = useShellWatches(messagesRef, setMessages);
  /** Sticky plan/build per user message — survives server refetches (which have no planAtSend). */
  const planOverlayRef = useRef<Map<string, Map<string, "plan" | "build">>>(new Map());
  /** Per-session plan/build overlay store, stable so `refreshMessages` stays stable. */
  const getPlanOverlay = useCallback((sessionId: string): Map<string, "plan" | "build"> => {
    let m = planOverlayRef.current.get(sessionId);
    if (!m) {
      m = new Map<string, "plan" | "build">();
      planOverlayRef.current.set(sessionId, m);
    }
    return m;
  }, []);
  /** Question tool calls already handed back to the user (auto-interrupt sent once). */
  const [handedBackIds, setHandedBackIds] = useState<ReadonlySet<string>>(new Set());
  /**
   * Captured question payloads keyed by tool call id. The server WIPES a
   * question tool's `state.input` to `{}` when the tool is interrupted
   * (verified live) — this snapshot, taken before the hand-back interrupt,
   * is re-injected on refetch so the option buttons survive the interrupt.
   */
  const questionInputsRef = useRef<Map<string, { questions: QuestionItem[] }>>(new Map());
  /** Newest assistant-step failure, keyed by its bound model — drives the
   *  smart-retry model repair (P0: fresh sessions bound to broken defaults). */
  const lastFailureRef = useRef<
    { modelKey?: string; message?: string; providerish?: boolean } | undefined
  >(undefined);

  const refreshMessages = useMessageRefresh({
    messagesRef,
    deltaAccRef,
    setMessages,
    getPlanOverlay,
    questionInputsRef,
    lastFailureRef,
  });
  /** Interrupt attempts per question tool call — caps the retry loop so a
   *  persistently failing interrupt surfaces a notice instead of storming. */
  const interruptAttemptsRef = useRef<Map<string, number>>(new Map());
  /** First-sight time per parked question tool call — the legacy interrupt waits
   *  out `QUESTION_GRACE_MS` so the gate + form path can win the race. */
  const questionFirstSeenRef = useRef<Map<string, number>>(new Map());
  /** Shared nudge timer: re-runs the hand-back effect when a grace window ends. */
  const questionGraceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (questionGraceTimerRef.current) clearTimeout(questionGraceTimerRef.current);
    },
    [],
  );
  /** Terminal (aborted/errored) question tool calls already reconciled
   *  against the server-active set — the stale-busy watchdog fires once
   *  per tool call. */
  const reconciledTerminalRef = useRef<Set<string>>(new Set());
  /** Providerish auto-recovery: once per session, right after a compaction. */
  const autoRecoveredRef = useRef(new Set<string>());
  const compactionTsRef = useRef<Record<string, number>>({});
  const [permissions, setPermissions] = useState<PermissionCardData[]>([]);
  /**
   * True once the session list has come back from the server at least once.
   * Without it, an empty list and an unloaded list are the same value, so a
   * cold start flashes "No sessions yet" at someone who has twenty.
   *
   * Set once and never cleared: a reconnect must not re-flash the empty state
   * over a list we already hold.
   */
  const [sessionsReady, setSessionsReady] = useState(false);
  const [models, setModels] = useState<
    Array<{
      id: string;
      providerID: string;
      name: string;
      context: number;
      variants?: Array<{ id: string }>;
    }>
  >([]);
  const [agents, setAgents] = useState<Array<{ id: string; name: string }>>([]);
  /**
   * Agent picked locally, before the refreshed session list reflects it. The
   * switch is a server round trip, so without this the plan-mode border and the
   * chip would lag behind the keypress.
   */
  const [agentOverride, setAgentOverride] = useState<{ sessionID: string; agent: string } | null>(
    null,
  );
  /**
   * Agent for the next session when none is open yet. `session.create` used to
   * hardcode "build", so the switch shortcut did nothing in an empty panel.
   */
  const [pendingAgent, setPendingAgent] = useState<string | undefined>(undefined);
  /** Bumped by the Focus Composer command; the composer focuses on a change. */
  const [composerFocus, setComposerFocus] = useState(0);
  /** One switch in flight at a time, so holding the key cannot queue a stack. */
  const switchingAgentRef = useRef(false);
  /**
   * When the panel's own key handler last acted, so a contributed command that
   * also fires for the same press (a user's own binding) cannot apply it twice.
   */
  const shortcutAtRef = useRef(0);
  /** `newSession` is defined below the key handler; the ref bridges the gap. */
  const newSessionRef = useRef<(() => Promise<string | undefined>) | null>(null);
  const [activeDrawer, setActiveDrawer] = useState<DrawerId | null>(null);
  const drawerOpen = activeDrawer === "sessions";
  const setDrawerOpen = drawerSetter("sessions", setActiveDrawer);
  const [sounds, setSounds] = useState(true);
  const getInitialConfig = (): ResolvedConfig | undefined => {
    try {
      const el = document.getElementById("oc2-initial-config");
      if (el?.textContent) return JSON.parse(el.textContent) as ResolvedConfig;
    } catch {}
    return undefined;
  };
  const [cfg, setCfg] = useState<ResolvedConfig | undefined>(() => getInitialConfig());
  /**
   * The panel key handler lives in the mount effect, so it reads the current
   * shortcut chords through a ref instead of re-subscribing on every config
   * push. Updated during render, the same pattern as `loadOutputRef` in the
   * shell drawer.
   */
  const shortcutsRef = useRef(cfg?.shortcuts);
  shortcutsRef.current = cfg?.shortcuts;
  const managerOpen = activeDrawer === "models";
  const timelineOpen = activeDrawer === "timeline";
  const themesOpen = activeDrawer === "themes";
  const providersOpen = activeDrawer === "providers";
  const mcpOpen = activeDrawer === "mcp";
  const savedPermsOpen = activeDrawer === "savedPerms";
  const instructionsOpen = activeDrawer === "instructions";
  const worktreesOpen = activeDrawer === "worktrees";
  const inboxOpen = activeDrawer === "inbox";
  const subagentsOpen = activeDrawer === "subagents";
  const plansOpen = activeDrawer === "plans";
  const schedulesOpen = activeDrawer === "schedules";
  const artifactsOpen = activeDrawer === "artifacts";
  const assetsOpen = activeDrawer === "assets";
  const speechOpen = activeDrawer === "speech";
  const usageOpen = activeDrawer === "usage";
  const shellOpen = activeDrawer === "shell";
  const terminalOpen = activeDrawer === "terminal";
  const environmentOpen = activeDrawer === "environment";
  const companionOpen = activeDrawer === "companion";
  const skillsOpen = activeDrawer === "skills";
  const sideThreadsOpen = activeDrawer === "sideThreads";
  const helpOpen = activeDrawer === "help";
  const setManagerOpen = drawerSetter("models", setActiveDrawer);
  const setTimelineOpen = drawerSetter("timeline", setActiveDrawer);
  const setThemesOpen = drawerSetter("themes", setActiveDrawer);
  const setProvidersOpen = drawerSetter("providers", setActiveDrawer);
  const setMcpOpen = drawerSetter("mcp", setActiveDrawer);
  const setSavedPermsOpen = drawerSetter("savedPerms", setActiveDrawer);
  const setInstructionsOpen = drawerSetter("instructions", setActiveDrawer);
  const setWorktreesOpen = drawerSetter("worktrees", setActiveDrawer);
  const setInboxOpen = drawerSetter("inbox", setActiveDrawer);
  const setSubagentsOpen = drawerSetter("subagents", setActiveDrawer);
  const setPlansOpen = drawerSetter("plans", setActiveDrawer);
  const setSchedulesOpen = drawerSetter("schedules", setActiveDrawer);
  const setArtifactsOpen = drawerSetter("artifacts", setActiveDrawer);
  const setAssetsOpen = drawerSetter("assets", setActiveDrawer);
  const setSpeechOpen = drawerSetter("speech", setActiveDrawer);
  const setUsageOpen = drawerSetter("usage", setActiveDrawer);
  const setShellOpen = drawerSetter("shell", setActiveDrawer);
  const setTerminalOpen = drawerSetter("terminal", setActiveDrawer);
  const setEnvironmentOpen = drawerSetter("environment", setActiveDrawer);
  const setCompanionOpen = drawerSetter("companion", setActiveDrawer);
  const setSkillsOpen = drawerSetter("skills", setActiveDrawer);
  const setSideThreadsOpen = drawerSetter("sideThreads", setActiveDrawer);
  const setHelpOpen = drawerSetter("help", setActiveDrawer);
  /**
   * When the active session is itself a side thread, the main session its
   * metadata points at; undefined for an ordinary session or an older daemon.
   * Selecting a session resets it before the metadata read answers, so a late
   * reply can never label the next session as a side thread.
   */
  const [sideMainId, setSideMainId] = useState<string | undefined>(undefined);
  useEffect(() => {
    setSideMainId(undefined);
    if (!activeId) return;
    let cancelled = false;
    rpc
      .call<{ metadata?: { mainSessionID?: string } | null }>("side.metadata", {
        sessionID: activeId,
      })
      .then((res) => {
        if (!cancelled) setSideMainId(res?.metadata?.mainSessionID ?? undefined);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeId]);
  /** Subagent runs (child sessions) of the active session in its folder. */
  const childSubs = useMemo(() => {
    const children = childrenOf(sessions, activeId);
    const directory = active?.location.directory;
    if (!directory) return [];
    return children.filter((child) => sameSessionDirectory(child.location.directory, directory));
  }, [active?.location.directory, activeId, sessions]);
  /**
   * The session's todo list, read the way upstream reads it: the newest
   * completed `todowrite` input, cut at the revert boundary. Empty unless the
   * daemon has `experimental.todo` on.
   */
  const todos = useMemo(
    () => sessionTodos(messages, active?.revert?.messageID),
    [messages, active?.revert?.messageID],
  );
  /** Pending forms are rendered inline in the active conversation, not as a modal. */
  const activeForms = useMemo(
    () => (activeId ? forms.filter((form) => form.sessionID === activeId) : []),
    [forms, activeId],
  );
  const hasActiveSubagents = useMemo(() => childSubs.some(isSubagentActive), [childSubs]);
  const activeSubagentCount = useMemo(
    () => childSubs.reduce((count, subagent) => count + (isSubagentActive(subagent) ? 1 : 0), 0),
    [childSubs],
  );
  const firstSubagentId = useMemo(
    () => childSubs.find((subagent) => isSubagentActive(subagent))?.id ?? childSubs[0]?.id,
    [childSubs],
  );
  /** Run the feed asked to inspect; the drawer opens on it instead of the default. */
  const [subagentFocus, setSubagentFocus] = useState<string | undefined>(undefined);
  // Keep a finished summary briefly so the result remains discoverable without
  // permanently occupying the composer chrome.
  const [stripVisible, setStripVisible] = useState(false);
  /** Auto-allowed permission strip is collapsed by default (declutters the dock). */
  useEffect(() => {
    if (hasActiveSubagents) {
      setStripVisible(true);
      return;
    }
    if (childSubs.length === 0) {
      setStripVisible(false);
      return;
    }
    // Leave a short completion window, then return space to the conversation.
    setStripVisible(true);
    const t = setTimeout(() => setStripVisible(false), 8000);
    return () => clearTimeout(t);
  }, [hasActiveSubagents, childSubs.length]);
  const [compacting, setCompacting] = useState(false);
  /** Live compaction text per session (session.compaction.delta, no message id). */
  const [compactionStream, setCompactionStream] = useState<Record<string, string>>({});
  const [recents, setRecents] = useState<string[]>([]);
  const [serverDefault, setServerDefault] = useState<
    { id: string; providerID: string; name?: string } | undefined
  >(undefined);
  // Binary prompt/auto-accept like the TUI; legacy "deny" coerces to prompting.
  const permissionMode = cfg?.permissions.mode === "autoAllow" ? "autoAllow" : "askFirst";
  /** Workspace folder — fallback for `@` when no session is active. */
  const [workspaceDir, setWorkspaceDir] = useState<string | undefined>(() => cfg?.workspaceDir);
  useEffect(() => {
    if (conn !== "connected") return;
    if (workspaceDir) return; // already seeded from injected config (panel)
    void rpc
      .call<string | undefined>("workspace.directory")
      .then((d) => {
        if (typeof d === "string" && d.length > 0) setWorkspaceDir(d);
      })
      .catch(() => undefined);
  }, [conn, workspaceDir]);

  /**
   * Distinct session directories. The global pending-list endpoints
   * (`permissions.pending`, `forms.pending`) are LOCATION-scoped — an unscoped
   * call resolves to the SERVER's cwd and returns nothing for sessions in other
   * folders (verified live). Mirrored in a ref so the list callbacks can read it
   * without taking `sessions` as a dependency (which would re-create them on
   * every session update).
   */
  const sessionDirsRef = useRef<string[]>([]);
  const workspaceDirRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    workspaceDirRef.current = workspaceDir;
  }, [workspaceDir]);

  // Apply the config embedded by the host at render time — ensures settings are checked on extension/reload, not just after hello.
  useEffect(() => {
    if (!cfg) return;
    document.documentElement.dataset.density = cfg.ui.density;
    document.documentElement.dataset.theme = cfg.ui.theme;
    document.documentElement.dataset.chatWidth = cfg.ui.chatWidth;
    document.documentElement.dataset.textDirection = cfg.ui.textDirection;
    if (cfg.ui.accentTint)
      document.documentElement.style.setProperty("--oc2-accent", cfg.ui.accentTint);
    else document.documentElement.style.removeProperty("--oc2-accent");
    setSounds(cfg.ui.sounds);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Hand the turn back when the agent asks a question (see
  // `lib/questionHandback.ts` for the decision rules): snapshot the payload,
  // wait out the grace window so the gate -> form handshake can win, then
  // interrupt once per tool call so answers send as plain messages.
  useEffect(() => {
    if (!activeId || !busySessions[activeId]) return;
    const plan = planQuestionHandback({
      messages,
      answerPathPending:
        hasPendingForm(forms, activeId) || hasPendingQuestionGate(permissions, activeId),
      handedBack: handedBackIds,
      firstSeen: questionFirstSeenRef.current,
      attempts: interruptAttemptsRef.current,
      now: Date.now(),
      graceMs: QUESTION_GRACE_MS,
      maxAttempts: 3,
    });

    for (const snap of plan.snapshots) {
      const map = questionInputsRef.current;
      map.set(snap.toolId, { questions: snap.questions });
      if (map.size > 1000) {
        const first = map.keys().next().value;
        if (first !== undefined) map.delete(first);
      }
    }
    for (const start of plan.starts) {
      const map = questionFirstSeenRef.current;
      map.set(start.toolId, start.at);
      if (map.size > 1000) {
        const first = map.keys().next().value;
        if (first !== undefined) map.delete(first);
      }
    }
    if (plan.graceDelayMs !== undefined) {
      if (questionGraceTimerRef.current) clearTimeout(questionGraceTimerRef.current);
      questionGraceTimerRef.current = setTimeout(() => bump("questionGrace"), plan.graceDelayMs);
    }

    const toolId = plan.interruptToolId;
    if (!toolId) return;
    interruptAttemptsRef.current.set(toolId, (interruptAttemptsRef.current.get(toolId) ?? 0) + 1);
    setHandedBackIds((prev) => {
      const next = new Set(prev);
      if (next.size >= 1000) {
        const first = next.values().next().value;
        if (first) next.delete(first);
      }
      next.add(toolId);
      return next;
    });
    void rpc
      .call("prompt.interrupt", { sessionID: activeId })
      .then(() => {
        // Don't wait on the lossy SSE terminal event to un-busy: the run is
        // over by contract once interrupt resolves, so resync now.
        interruptAttemptsRef.current.delete(toolId);
        setBusySessions((b) => ({ ...b, [activeId]: false }));
        void refreshMessages(activeId);
        void refreshActiveSessions();
      })
      .catch(() => {
        // Non-fatal: answers fall back to steer; ■ Stop still works. Reconcile
        // with server truth so a stale busy flag clears instead of wedging.
        void refreshActiveSessions();
        if ((interruptAttemptsRef.current.get(toolId) ?? 0) >= 3) {
          setNotice("Couldn't interrupt the run. Press ■ Stop, then send your answer.");
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeId, busySessions, handedBackIds, forms, permissions, ticks.questionGrace]);
  // Stale-busy watchdog for dead questions (decision logic in
  // `lib/questionHandback.ts`): reconcile once per terminal question tool call
  // against the server-active set, so a run that died on a question does not
  // leave the session wedged as busy.
  useEffect(() => {
    if (!activeId || !busySessions[activeId]) return;
    if (hasPendingForm(forms, activeId)) return;
    const candidateId = findStaleQuestionAbort(messages);
    if (!candidateId) return;
    if (reconciledTerminalRef.current.has(candidateId)) return;
    const guard = reconciledTerminalRef.current;
    if (guard.size >= 1000) guard.clear();
    guard.add(candidateId);
    void refreshActiveSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeId, busySessions, forms]);
  /** Directory that scopes `@` file search — active session first, workspace fallback. */
  const composerDirectory = active?.location?.directory ?? workspaceDir;
  /** Same value for callbacks that must not capture a stale directory. */
  const composerDirectoryRef = useRef<string | undefined>(composerDirectory);
  composerDirectoryRef.current = composerDirectory;
  /** Shell drawer: running count for the router's shell.* events. */
  const [shellRunning, setShellRunning] = useState(0);
  /**
   * The agent to render: the local override while a switch is in flight, then
   * the session's own value. The effect below drops the override once the
   * refreshed session agrees, or when the user moves to another session.
   */
  const activeAgent =
    agentOverride && agentOverride.sessionID === activeId ? agentOverride.agent : active?.agent;
  const isPlan = useMemo(() => {
    const id = activeAgent?.toLowerCase() ?? "";
    if (id.includes("plan")) return true;
    const ag = agents.find((a) => a.id === activeAgent);
    return ag?.name?.toLowerCase().includes("plan") ?? false;
  }, [activeAgent, agents]);
  /** Tri-state for sticky user border: plan / build / other (plain, future-proof) */
  const agentKind = useMemo((): "plan" | "build" | "other" => {
    const id = activeAgent?.toLowerCase() ?? "";
    if (id.includes("plan")) return "plan";
    if (id.includes("build")) return "build";
    const name = agents.find((a) => a.id === activeAgent)?.name?.toLowerCase() ?? "";
    if (name.includes("plan")) return "plan";
    if (name.includes("build")) return "build";
    return "other";
  }, [activeAgent, agents]);
  useEffect(() => {
    if (!agentOverride) return;
    if (agentOverride.sessionID !== activeId || active?.agent === agentOverride.agent) {
      setAgentOverride(null);
    }
  }, [active?.agent, activeId, agentOverride]);
  // The staged agent belongs to the session that is about to be created; once
  // one is open, `session.create` has read it and it must not leak into a later
  // new session.
  useEffect(() => {
    if (activeId) setPendingAgent(undefined);
  }, [activeId]);

  /** Server-driven auto-retry state (SessionRetry) for visibility. */
  const [retryInfo, setRetryInfo] = useState<
    | {
        attempt?: number;
        message?: string;
        action?: {
          title?: string;
          message?: string;
          label?: string;
          link?: string;
        };
      }
    | undefined
  >(undefined);

  /** Dismissible notice banner — the webview has no other toast surface. */
  const [notice, setNoticeState] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  /**
   * Show a dismissible notice. The bar's base style is the error tint, so a
   * plain string is an error; a finished CLI update passes "ok" so the bar
   * reads green. A stable callback because callers use it as a setter.
   */
  const setNotice = useCallback((value: string | null, tone: "ok" | "error" = "error") => {
    setNoticeState(value === null ? null : { text: value, tone });
  }, []);
  /** CLI currency, pushed by the host; drives the header pill (the only surface). */
  const { cliUpdate, setCliUpdate, applyCliUpdate, installCli, openInstallGuide } =
    useCliUpdate(setNotice);
  /**
   * The optional voice feature entry point. The host decides everything (the
   * feature switch, the model, whether the server holds a key, and the one-time
   * token, which never reaches this side); all the webview does is ask and, when
   * the answer is a refusal, say why.
   */
  const openVoice = useCallback(async () => {
    try {
      const result = (await rpc.call("voice.open")) as VoiceOpenResult | undefined;
      if (result?.kind === "unavailable") setNotice(result.reason);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The voice session could not be opened.");
    }
  }, [setNotice]);
  // Closing the webview drops the only place a voice/dictation page could
  // report back; cancel the host watch instead of leaving it "already open".
  useEffect(() => {
    const cancelVoice = (): void => {
      void rpc.call("voice.cancel").catch(() => undefined);
    };
    window.addEventListener("pagehide", cancelVoice);
    return () => {
      window.removeEventListener("pagehide", cancelVoice);
      cancelVoice();
    };
  }, []);
  /** One audio element for read-aloud replies; a new one stops the old. */
  const speakAudioRef = useRef<HTMLAudioElement | null>(null);
  const speakSeqRef = useRef(0);
  const speakMessageText = useCallback(
    (text: string) => {
      const seq = ++speakSeqRef.current;
      void (async () => {
        try {
          const res = await rpc.call<{ audio: string; mime: string }>("speech.speak", { text });
          if (seq !== speakSeqRef.current) return;
          speakAudioRef.current?.pause();
          const audio = new Audio(audioDataUrl(res.mime, res.audio));
          speakAudioRef.current = audio;
          await audio.play();
        } catch (error) {
          if (seq !== speakSeqRef.current) return;
          setNotice(error instanceof Error ? error.message : "The reply could not be read aloud.");
        }
      })();
    },
    [setNotice],
  );
  /**
   * What the connection gate needs to offer a fresh install: no CLI, or one
   * older than the supported major. There is no auto-install; the button is the
   * only surface, and the same affordance appears in the reconnect banner when
   * a session is already open (the gate does not render then).
   */
  const cliInstall = cliUpdate
    ? {
        missing: cliUpdate.problem === "no-cli",
        unsupported: cliUpdate.problem === "unsupported",
        installed: cliUpdate.installed,
        commands: cliUpdate.installCommands,
        installing: cliUpdate.installing === true,
      }
    : undefined;
  /** Ref mirror of `sounds` — the push listener must not re-subscribe when the
   *  setting toggles (that cleared in-flight debounced refresh timers). */
  const soundsRef = useRef(true);
  /** Last model the user actually used (persisted host-side in workspaceState). */
  const [lastUsedModel, setLastUsedModel] = useState<
    { id: string; providerID: string } | undefined
  >(undefined);

  // Session auto-accept + dedupe tracker (OpenCode permission parity).
  const autoAcceptSessionsRef = useRef(new Set<string>());
  const respondedRef = useRef(new RespondedTracker());
  /** Auto-reply attempts per request — bounds a failing reply so it cannot loop. */
  const autoReplyAttemptsRef = useRef<Map<string, number>>(new Map());
  /** Last permission-reply error — surfaced in the retry-cap notice. */
  const lastPermissionErrorRef = useRef<string | undefined>(undefined);

  /**
   * Effective session auto-accept for the ACTIVE session (the "Allow for
   * session" button). Surfaced on the composer so a silently auto-accepting
   * session can never masquerade as plain "Ask first". `ticks.sessionAllow` is a
   * dependency so the label updates the moment the set changes.
   */
  const sessionAutoAccepted = useMemo(
    () => (activeId ? autoAcceptSessionsRef.current.has(activeId) : false),
    [activeId, ticks.sessionAllow],
  );

  /**
   * Switching to Ask first must ACTUALLY restore prompts: drop every per-session
   * auto-accept (the "Allow for session" button) so the label's promise holds.
   * Without this a session stays auto-accepting forever with no way to undo it,
   * while the selector says "Ask first".
   */
  useEffect(() => {
    if (permissionMode !== "askFirst") return;
    if (autoAcceptSessionsRef.current.size === 0) return;
    autoAcceptSessionsRef.current.clear();
    bump("sessionAllow");
  }, [permissionMode]);

  // Keep a ref of activeId so push handlers never go stale.
  const activeIdRef = useRef(activeId);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  /** Goal plugin state for the active session (2.7 `/goal`): null hides the strip. */
  const [goalAvailable, setGoalAvailable] = useState(false);
  const [goal, setGoal] = useState<GoalState | null>(null);
  const goalSeqRef = useRef(0);
  const refreshGoal = useCallback(
    async (sessionID: string | undefined, directory: string | undefined) => {
      const seq = ++goalSeqRef.current;
      if (!sessionID) {
        setGoalAvailable(false);
        setGoal(null);
        return;
      }
      try {
        const res = await rpc.call<{ available?: boolean; goal?: GoalState | null }>("goal.get", {
          sessionID,
          ...(directory ? { directory } : {}),
        });
        if (seq !== goalSeqRef.current) return;
        setGoalAvailable(res?.available === true);
        setGoal(res?.goal ?? null);
      } catch {
        if (seq !== goalSeqRef.current) return;
        setGoalAvailable(false);
        setGoal(null);
      }
    },
    [],
  );
  useEffect(() => {
    if (conn !== "connected") {
      setGoalAvailable(false);
      setGoal(null);
      return;
    }
    void refreshGoal(activeId, composerDirectory);
  }, [activeId, composerDirectory, conn, refreshGoal]);
  const goalAction = useCallback(
    async (action: "pause" | "resume" | "clear") => {
      const sessionID = activeIdRef.current;
      if (!sessionID) return;
      try {
        await rpc.call("session.command", { sessionID, command: "goal", args: action });
        void refreshGoal(sessionID, workspaceDirRef.current);
      } catch (e) {
        setNotice(`Goal command failed: ${errorMessage(e)}`);
      }
    },
    [refreshGoal, setNotice],
  );

  /** `"providerID/id"` of the active session's bound model (failure tracking). */
  const activeModelKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const m = active?.model as { id?: string; providerID?: string } | undefined;
    activeModelKeyRef.current = m?.providerID && m?.id ? `${m.providerID}/${m.id}` : undefined;
  }, [active]);

  /**
   * The voice call's send hook.
   *
   * A spoken request must not go through the composer (its draft would be swept
   * along and sent), so the push handler reaches the normal prompt path through
   * this ref instead: it is assigned next to `sendMessage`, where the session
   * state and notices it needs are current.
   */
  const voiceSendRef = useRef<((text: string) => Promise<void>) | null>(null);
  /**
   * `retryLast` for the post-failure timer.
   *
   * The event listener is installed once (its dependency list deliberately omits
   * every callback it touches), so a callback captured there is the mount-time
   * one — where `activeId` is undefined and `retryLast` returns immediately. The
   * smart-repair path was therefore dead, and on a re-subscribe it could have
   * switched the model on a different session.
   */
  const retryLastRef = useRef<(() => Promise<void>) | null>(null);

  /** Payload of the most recent failed send (transport/API), keyed by session —
   *  Retry uses this instead of history, because a failed first prompt leaves no
   *  user message. */
  const lastFailedPromptRef = useRef<
    | {
        sessionID: string;
        text: string;
        files?: Array<{ uri: string; name?: string }>;
      }
    | undefined
  >(undefined);

  /** Newest assistant-step failure, keyed by its bound model — drives the
   *  smart-retry model repair (P0: fresh sessions bound to broken defaults). */
  // ---- data loading --------------------------------------------------------
  const [allProjects, setAllProjects] = useState(false);
  const refreshSessions = useCallback(
    async (all?: boolean) => {
      try {
        const list = await rpc.call<SessionSummary[]>("session.list", {
          allProjects: all ?? allProjects,
        });
        setSessions(list);
        setSessionsReady(true);
        // Refresh the location set the pending-list RPCs are scoped to.
        sessionDirsRef.current = [
          ...new Set(
            [workspaceDirRef.current, ...list.map((s) => s.location?.directory)].filter(
              (d): d is string => typeof d === "string" && d.length > 0,
            ),
          ),
        ];
        return list;
      } catch {
        // A failed list is still an answer: draw the empty state rather than a
        // skeleton that would never resolve.
        setSessionsReady(true);
        return [];
      }
    },
    [allProjects],
  );

  /** Refetch the set of sessions running in ANY client (cross-window indicator). */
  const refreshActiveSessions = useCallback(async () => {
    try {
      const running = await rpc.call<string[]>("sessions.active");
      const set = new Set(running);
      setActiveRunning(set);
      // Hydrate busy state after reload — sessions.active is server-authoritative
      // for currently executing sessions. The webview's busySessions resets on
      // reload, so we restore it here; terminal events will clear entries later.
      setBusySessions(() => {
        const next: Record<string, boolean> = {};
        for (const id of set) next[id] = true;
        return next;
      });
    } catch {
      /* not connected — keep last known set */
    }
  }, []);

  // Mark the active session "viewed" server-side whenever it is selected (and
  // cleared its unread dot). Server-authoritative: unread = idle > viewed. We
  // optimistically reflect the viewed marker locally so repeated refresh cycles
  // don't keep re-firing the same view call.
  useEffect(() => {
    if (!activeId) return;
    const s = sessions.find((x) => x.id === activeId);
    if (!s) return;
    const idle = s.time.idle ?? 0;
    const viewed = s.time.viewed ?? 0;
    if (idle <= viewed) return;
    void rpc.call("session.view", { sessionID: activeId, idle }).catch(() => undefined);
    setSessions((list) =>
      list.map((x) =>
        x.id === activeId && (x.time.idle ?? 0) > (x.time.viewed ?? 0)
          ? { ...x, time: { ...x.time, viewed: idle } }
          : x,
      ),
    );
  }, [activeId, sessions]);

  const refreshPickers = useCallback(async () => {
    // Per-call catches: one drifted endpoint must not blank the other pickers.
    const [m, a, def] = await Promise.all([
      rpc
        .call<
          Array<{
            id: string;
            providerID: string;
            name: string;
            context: number;
            variants?: Array<{ id: string }>;
          }>
        >("models.list")
        .catch((e: unknown) => {
          console.warn("[oc2] models.list failed", e);
          return undefined;
        }),
      rpc.call<{ id: string; name: string }[]>("agents.list").catch((e: unknown) => {
        console.warn("[oc2] agents.list failed", e);
        return undefined;
      }),
      rpc
        .call<{ id?: string; providerID?: string; name?: string } | null>("models.default")
        .catch(() => null),
    ]);
    if (m) setModels(m);
    if (a) setAgents(a);
    if (def?.id && def?.providerID) {
      setServerDefault({
        id: def.id,
        providerID: def.providerID,
        name: def.name,
      });
    }
  }, []);

  /**
   * The agents the switch shortcut walks: every primary agent the service
   * returns, in `agent.list` order, so a custom primary agent is one more stop
   * instead of unreachable. Falls back to the two built-ins before the list has
   * loaded, because the shortcut must never be dead on a cold panel.
   */
  const primaryAgentIds = useMemo(
    () => (agents.length > 0 ? agents.map((a) => a.id) : ["build", "plan"]),
    [agents],
  );

  /** Switch the active session to `agent`, or stage it for the next session. */
  const switchToAgent = useCallback(
    async (agent: string): Promise<void> => {
      if (!activeId) {
        setPendingAgent(agent);
        return;
      }
      // One switch in flight at a time: a held key must not queue a stack of
      // round trips that the user never asked for.
      if (switchingAgentRef.current) return;
      switchingAgentRef.current = true;
      setAgentOverride({ sessionID: activeId, agent });
      try {
        await rpc.call("agent.switch", { sessionID: activeId, agent });
        void refreshSessions();
      } catch (e: unknown) {
        setAgentOverride(null);
        setNotice(`Switching agent failed: ${errorMessage(e)}`);
      } finally {
        switchingAgentRef.current = false;
      }
    },
    [activeId, refreshSessions],
  );

  /** Step to the next (1) or previous (-1) primary agent - the TUI's Tab. */
  const cycleAgent = useCallback(
    async (step: 1 | -1): Promise<void> => {
      const ids = primaryAgentIds;
      const first = ids[0];
      if (!first) return;
      const current = activeAgent ?? pendingAgent ?? first;
      const at = ids.indexOf(current);
      // An id the list does not know (stale, from another client) starts the walk
      // at the beginning rather than jumping somewhere arbitrary.
      const next = at === -1 ? first : (ids[(at + step + ids.length) % ids.length] ?? first);
      await switchToAgent(next);
    },
    [activeAgent, pendingAgent, primaryAgentIds, switchToAgent],
  );

  /** Refetch pending permissions. Returns the ids the server still lists (raw,
   *  before the already-answered filter) so callers can tell "resolved
   *  elsewhere" apart from "our reply failed". */
  const refreshPendingPermissions = useCallback(async (resync = false): Promise<string[]> => {
    try {
      const pending = (await rpc.call<
        Array<{
          data?: {
            id: string;
            sessionID: string;
            action: string;
            resources?: string[];
            save?: string[];
            metadata?: unknown;
          };
        }>
      >("permissions.pending", { directories: sessionDirsRef.current })) as unknown as {
        data?: Array<{
          id: string;
          sessionID: string;
          action: string;
          resources?: string[];
          save?: string[];
          metadata?: unknown;
        }>;
      };
      const rows = pending.data ?? [];
      const ids = new Set(rows.map((r) => r.id));
      if (resync) {
        // On an authoritative re-sync the server's pending list IS ground
        // truth. Any request we previously marked "responded" that the server
        // STILL lists as pending had its reply lost (SSE drop / in-flight
        // race) — forget the stale mark so the auto-reply effect re-sends it
        // instead of wedging the shell command forever.
        for (const id of lostReplyIds(respondedRef.current, ids)) respondedRef.current.clear(id);
      }
      // Hide requests we already answered. The server can keep listing them for
      // a beat after `permission.reply` (and forever if the reply never lands),
      // which made the dock's "Auto-allowed (N)" strip flap on every refetch.
      // On a resync the lost-reply marks were just cleared, so a genuinely lost
      // reply reappears here and the auto-reply effect re-sends it.
      const visible = rows.filter((r) => !respondedRef.current.had(r.id));
      const next = visible.map((r) => ({
        sessionID: r.sessionID,
        requestID: r.id,
        action: r.action,
        resources: r.resources ?? [],
        save: r.save,
        files: extractPermissionFiles(r.metadata),
      }));
      // Bail out when nothing actually changed: assigning a fresh array on every
      // refetch re-rendered the feed + dock, which read as constant jitter.
      setPermissions((prev) => (samePermissionList(prev, next) ? prev : next));
      return rows.map((r) => r.id);
    } catch {
      /* transient */
      return [];
    }
  }, []);

  /** Pending follow-ups (session inbox) for the active session — rendered as
   *  delivery-aware ghost bubbles at the feed tail. */
  const [queuedItems, setQueuedItems] = useState<FollowUpItem[]>([]);
  /** Queue item currently open in the composer. The server item stays pending. */
  const [inboxEdit, setInboxEdit] = useState<InboxEditSession | undefined>(undefined);
  const inboxEditBusyRef = useRef(false);
  const [inboxEditBusy, setInboxEditBusy] = useState(false);
  /** Staged composer draft: message "edit", a builtin, or the host's Ask. */
  const [composerPrefill, setComposerPrefill] = useState<
    { text?: string; files?: FollowUpFile[]; autoSend?: boolean } | undefined
  >(undefined);

  const refreshQueued = useCallback(async () => {
    const sid = activeIdRef.current;
    if (!sid) {
      setQueuedItems([]);
      return;
    }
    try {
      const rows = await rpc.call<unknown>("inbox.list", { sessionID: sid });
      setQueuedItems(toFollowUpItems(rows));
    } catch {
      /* transient — keep previous state */
    }
  }, []);

  const beginInboxEdit = useCallback(
    (item: FollowUpItem) => {
      if (item.delivery !== "queue") return;
      if (inboxEdit) {
        setNotice("Cancel or save the current queued-prompt edit first.");
        return;
      }
      const sessionID = activeIdRef.current;
      if (!sessionID) return;
      setComposerPrefill(undefined);
      setQueuedItems((current) =>
        current.some((entry) => entry.id === item.id) ? current : [...current, item],
      );
      setInboxEdit({ sessionID, item, replacementID: createInboxReplacementID() });
    },
    [inboxEdit, setNotice],
  );

  const replaceInboxEdit = useCallback(
    async (
      item: FollowUpItem,
      text: string,
      files: FollowUpFile[],
    ): Promise<InboxReplaceResult> => {
      const sessionID = activeIdRef.current;
      const session = inboxEdit;
      if (
        !sessionID ||
        !session ||
        session.sessionID !== sessionID ||
        session.item.id !== item.id
      ) {
        return {
          ok: false,
          reason: "original-missing",
          message: "The queued follow-up is no longer open for editing.",
          originalID: item.id,
          replacementID: createInboxReplacementID(),
        };
      }
      if (inboxEditBusyRef.current) {
        return {
          ok: false,
          reason: "rollback-uncertain",
          message: "The previous edit attempt is still finishing.",
          originalID: item.id,
          replacementID: session.replacementID,
        };
      }
      inboxEditBusyRef.current = true;
      setInboxEditBusy(true);
      try {
        const edited = buildEditedFollowUp(item, text, files);
        const result = await rpc.call<InboxReplaceResult>("inbox.replace", {
          sessionID,
          originalID: item.id,
          replacementID: session.replacementID,
          text: edited.text,
          files: edited.files.map((file) => ({
            uri: file.uri,
            ...(file.name ? { name: file.name } : {}),
            ...(file.mime ? { mime: file.mime } : {}),
            ...(file.description ? { description: file.description } : {}),
            ...(file.mention ? { mention: file.mention } : {}),
          })),
          agents: edited.agents,
          skills: edited.skills,
          metadata: edited.metadata,
          delivery: item.delivery,
        });
        if (result.ok) {
          void refreshQueued();
          if (result.delivery === "steer") void refreshMessages(sessionID);
        } else if (result.reason === "original-missing") {
          setNotice(result.message);
          void refreshQueued();
        } else if (result.reason === "rollback-uncertain") {
          setNotice(result.message);
          void refreshQueued();
        }
        return result;
      } finally {
        inboxEditBusyRef.current = false;
        setInboxEditBusy(false);
      }
    },
    [inboxEdit, refreshQueued, refreshMessages, setNotice],
  );

  const sendNextQueued = useCallback(async (): Promise<void> => {
    const item = firstQueuedFollowUp(queuedItems);
    if (!item || !activeId || busy) return;
    await rpc.call("inbox.steer", { sessionID: activeId, inboxID: item.id });
    await refreshQueued();
  }, [activeId, busy, queuedItems, refreshQueued]);

  // ---- companion server status (drives the green header phone icon) -------
  const { companionRunning, setCompanionRunning } = useCompanionRunning();

  // ---- closed-beta banner: once-off, and only for "Remind me" opt-ins ------
  const { showBetaBar, openBeta, dismissBetaBar } = useMobileBetaBar(activeDrawer);

  const selectSession = useCallback(
    (id: string | undefined) => {
      setActiveId(id);
      setMessages([]);
      // Streamed accumulators belong to the abandoned view — drop them so
      // stale streams can never overlay the next session's transcript.
      deltaAccRef.current.clear();
      // Pending permissions and forms are shared across sessions: the Dock
      // reads the full permission list and activeForms filters forms by id.
      // Clearing either here hides cards for sessions still waiting on us.
      setRetryPending(false);
      setRetryInfo(undefined);
      if (lastFailedPromptRef.current && lastFailedPromptRef.current.sessionID !== id) {
        lastFailedPromptRef.current = undefined;
      }
      setQueuedItems([]); // refetched for the new session below
      setInboxEdit(undefined);
      if (id) {
        void refreshMessages(id);
        void refreshQueued();
      }
    },
    [refreshMessages, refreshQueued],
  );

  /**
   * Ask the host to focus the main conversation in the sidebar. Inside a side
   * thread editor tab this leaves the tab open but brings the sidebar forward;
   * in the sidebar itself it selects the main session as before. Falls back to
   * an in-webview selection when the host cannot focus it.
   */
  const focusMainSession = useCallback(
    async (sessionID: string) => {
      try {
        const res = await rpc.call<{ ok?: boolean; message?: string }>("panel.focusMain", {
          sessionID,
        });
        if (res?.ok === false) selectSession(sessionID);
      } catch {
        selectSession(sessionID);
      }
    },
    [selectSession],
  );

  /** Re-fetch pending agent form requests (all sessions; UI filters by visibility). */
  const refreshForms = useCallback(async () => {
    try {
      const rows = await rpc.call<Array<Record<string, unknown>>>("forms.pending", {
        directories: sessionDirsRef.current,
      });
      const wires = rows
        .map((row) => toWireForm(row))
        .filter((f): f is WireForm => f !== undefined);
      setForms(wires);
    } catch {
      /* transient */
    }
  }, []);

  const { vcsBranch, vcsDiff, refreshVcs, scheduleVcsCounts } = useVcs(
    conn === "connected",
    composerDirectory,
  );

  const reloadSlash = useCallback(() => bump("slash"), [bump]);

  const {
    reviewTurnChanges,
    exportSession,
    undoLastTurn,
    redoRevert,
    hasStagedRevert,
    discardStagedRevert,
    importSessionFile,
    openWorkingDiff,
    reviewRange,
  } = useTurnActions({
    activeId,
    activeTitle: active?.title,
    workspaceDir,
    composerDirectory,
    vcsBranch,
    turnChanges,
    messagesRef,
    revertTargetRef,
    refreshSessions,
    selectSession,
    notify: setNotice,
    setActionError,
  });

  // Keep messagesRef in sync for the delta accumulator.
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    soundsRef.current = sounds;
  }, [sounds]);

  // Restore the last-used model once per webview load.
  useEffect(() => {
    rpc
      .call<{ id: string; providerID: string } | undefined>("ui.lastModel")
      .then((m) => {
        if (m?.id && m.providerID) setLastUsedModel(m);
      })
      .catch(() => undefined);
  }, []);

  // ---- push events ---------------------------------------------------------
  useEffect(() => {
    let sessionTimer: ReturnType<typeof setTimeout> | undefined;
    // Accumulator for the debounced event router — events within one debounce
    // window must MERGE their refresh actions, not replace each other's.
    const pendingActions = new Set<UiAction>();
    let messageTimer: ReturnType<typeof setTimeout> | undefined;

    const offPush = rpc.onPush((msg) => {
      switch (msg.type) {
        case "ready": {
          setCfg(msg.config);
          document.documentElement.dataset.density = msg.config.ui.density;
          document.documentElement.dataset.theme = msg.config.ui.theme;
          document.documentElement.dataset.chatWidth = msg.config.ui.chatWidth;
          document.documentElement.dataset.textDirection = msg.config.ui.textDirection;
          if (msg.config.ui.accentTint) {
            document.documentElement.style.setProperty("--oc2-accent", msg.config.ui.accentTint);
          } else {
            document.documentElement.style.removeProperty("--oc2-accent");
          }
          setSounds(msg.config.ui.sounds);
          break;
        }
        case "connection": {
          setConn(msg.state);
          setConnDetail(msg.detail);
          if (msg.state === "connected") {
            // Fresh connection: stale failure state must not linger.
            setRetryPending(false);
            setRetryInfo(undefined);
            void (async () => {
              const list = await refreshSessions();
              await refreshPickers();
              void refreshPendingPermissions(true);
              void refreshForms();
              void refreshQueued();
              void refreshActiveSessions();
              setActiveId((current) => {
                if (!current) {
                  // Restore the last-open session when it still exists; else
                  // fall back to the most recent one.
                  const restore =
                    msg.lastSession && list.some((s) => s.id === msg.lastSession)
                      ? msg.lastSession
                      : undefined;
                  const target = restore ? restore : (mostRecentSession(list)?.id ?? undefined);
                  if (target) void refreshMessages(target);
                  return target;
                }
                // Already-open session: a reconnect is exactly when events were
                // missed, so refetch it. Without this a transcript stayed stale
                // after any daemon restart until some later event refetched it.
                void refreshMessages(current);
                return current;
              });
            })();
          }
          break;
        }
        case "cliUpdate": {
          setCliUpdate(msg.state);
          break;
        }
        case "openDrawer": {
          if (isDrawerId(msg.id)) setActiveDrawer(msg.id);
          break;
        }
        case "cycleAgent": {
          // The panel's own key handler is the primary path; a host command for
          // the same press would otherwise step twice.
          if (Date.now() - shortcutAtRef.current < 300) break;
          void cycleAgent(msg.step === -1 ? -1 : 1);
          break;
        }
        case "focusComposer": {
          // The composer is a sibling of every drawer, so clear whatever covers it
          // before asking it to take the caret.
          setActiveDrawer(null);
          setComposerFocus((n) => n + 1);
          break;
        }
        case "openSessions": {
          setDrawerOpen(true);
          break;
        }
        case "resync": {
          void (async () => {
            const list = await refreshSessions();
            await refreshPickers();
            void refreshPendingPermissions(true);
            void refreshForms();
            void refreshQueued();
            void refreshActiveSessions();
            setActiveId((current) => {
              if (current) {
                void refreshMessages(current);
                return current;
              }
              const recent = mostRecentSession(list);
              if (recent) void refreshMessages(recent.id);
              return recent?.id;
            });
          })();
          break;
        }
        case "selectSession": {
          selectSession(msg.id);
          setDrawerOpen(false);
          break;
        }
        case "form": {
          setForms((list) => (list.some((f) => f.id === msg.form.id) ? list : [...list, msg.form]));
          break;
        }
        case "voiceDelegation": {
          // A spoken request from the call, already in the Voice delegation
          // format. It runs through `sendMessage` like a typed prompt, but never
          // touches the composer: the draft in progress survives it, and the
          // request does not pick that draft up.
          const send = voiceSendRef.current;
          if (!send) break;
          void send(msg.text).catch((e: unknown) =>
            setNotice(
              `The voice request could not be sent: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
          break;
        }
        case "prefill": {
          // Staged by the editor context menu ("Ask About Selection", "Attach
          // Selection"). The composer appends it and owns sending.
          setComposerPrefill({
            ...(msg.text !== undefined ? { text: msg.text } : {}),
            ...(msg.files ? { files: msg.files } : {}),
            ...(msg.autoSend ? { autoSend: true } : {}),
          });
          break;
        }
        case "event": {
          const evt = msg.event as { type?: string; data?: { sessionID?: string } } | undefined;
          if (!evt?.type) break;
          if (evt.type === "rpc.opencode.goal.changed") {
            const changed = parseGoalChangedEvent(evt);
            if (changed && changed.sessionID === activeIdRef.current) {
              setGoalAvailable(true);
              setGoal(changed.goal);
            }
            break;
          }
          const sid = evt.data?.sessionID;

          // Sounds: finish + permission chimes for background sessions only.
          if (soundsRef.current && sid && sid !== activeIdRef.current) {
            if (evt.type === "session.execution.succeeded") chime("done");
            if (evt.type === "permission.asked") chime("attention");
          }

          const isTerminal =
            evt.type === "session.execution.succeeded" ||
            evt.type === "session.execution.failed" ||
            evt.type === "session.execution.interrupted";
          if (
            (isTerminal || evt.type === "session.idle") &&
            soundsRef.current &&
            sid === activeIdRef.current
          ) {
            if (isTerminal) chime("done");
          }

          // ---- typed event router (Q18: every valuable V2 event wired) ----
          // A session deleted or archived in another client (the phone, a second
          // window) must not stay selected here: the feed kept rendering its
          // transcript, the composer stayed enabled, and the next prompt failed
          // against a session that no longer exists.
          if (
            sid &&
            sid === activeIdRef.current &&
            (evt.type === "session.deleted" || evt.type === "session.archived")
          ) {
            selectSession(undefined);
          }
          const actions = actionsForEvent(evt.type);
          if (actions.length > 0) {
            // MERGE into the pending set — replacing it dropped refreshes when
            // two action-bearing events landed within the debounce window.
            for (const a of actions) pendingActions.add(a);
            clearTimeout(sessionTimer);
            sessionTimer = setTimeout(() => {
              const batch = [...pendingActions];
              pendingActions.clear();
              for (const a of batch) {
                if (a === "sessions") {
                  void refreshSessions();
                  void refreshActiveSessions();
                }
                if (a === "pickers") void refreshPickers();
                if (a === "permissions") void refreshPendingPermissions();
                if (a === "shells") bump("shell");
                if (a === "terminal") bump("terminal");
                if (a === "forms") void refreshForms();
                if (a === "mcp") bump("mcp");
                if (a === "providers") bump("providers");
                if (a === "vcs") {
                  void refreshVcs();
                  scheduleVcsCounts();
                }
                if (a === "worktrees") bump("worktree");
                if (a === "instructions") bump("instructions");
                if (a === "assets") bump("assets");
                if (a === "artifacts") bump("artifacts");
                if (a === "inbox") {
                  bump("inbox");
                  void refreshQueued();
                }
                if (a === "commands") void reloadSlash();
              }
            }, 150);
          }

          if (sid && sid === activeIdRef.current) {
            const wantsMessages = actions.includes("messages");
            const isDelta =
              evt.type === "session.text.delta" || evt.type === "session.reasoning.delta";

            // ALWAYS accumulate deltas — including chunks that arrive before
            // the assistant message exists in our cache. Dropping those is
            // what used to lose the start of the thinking.
            if (isDelta) {
              const d = evt.data as DeltaEvent["data"];
              const id = d?.assistantMessageID ?? d?.messageID;
              const chunk =
                typeof d?.delta === "string"
                  ? d.delta
                  : typeof d?.text === "string"
                    ? d.text
                    : undefined;
              if (id && chunk) {
                const kind = evt.type === "session.reasoning.delta" ? "reasoning" : "text";
                const key = `${id}|${kind}`;
                deltaAccRef.current.set(key, (deltaAccRef.current.get(key) ?? "") + chunk);
              }
            }

            // A shell tool's output is not in the event or the snapshot: the
            // progress event carries only `metadata.shellID` (verified live on
            // 2.0.1), and the message stays empty until the tool ends. Poll the
            // shell route until the tool reports done, so the card streams.
            if (evt.type === "session.tool.progress") {
              const d = evt.data as
                | { assistantMessageID?: string; id?: string; metadata?: { shellID?: string } }
                | undefined;
              const shellID = d?.metadata?.shellID;
              if (shellID && d?.assistantMessageID) {
                const dir =
                  (sid ? sessionDirByIdRef.current.get(sid) : undefined) ??
                  composerDirectoryRef.current;
                watchShellOutput(shellID, d.assistantMessageID, d.id, dir);
              }
            }
            if (evt.type === "session.tool.success" || evt.type === "session.tool.failed") {
              const d = evt.data as { id?: string } | undefined;
              if (d?.id) stopShellWatch(d.id);
            }

            // Try the incremental accumulator first for a smooth stream.
            const merged = applyDelta(messagesRef.current, {
              type: evt.type,
              data: evt.data as DeltaEvent["data"],
            });
            if (merged) {
              messagesRef.current = merged;
              setMessages(merged);
            } else if (
              wantsMessages ||
              isTerminal ||
              isDelta ||
              evt.type === "session.tool.progress" ||
              evt.type === "session.tool.input.delta"
            ) {
              // Unapplied tool deltas/progress mean the snapshot lags (or the
              // target tool isn't cached) — refetch instead of dropping.
              clearTimeout(messageTimer);
              messageTimer = setTimeout(() => void refreshMessages(sid), isDelta ? 80 : 120);
            }
            if (
              evt.type === "session.execution.started" ||
              evt.type === "session.status.updated" ||
              evt.type === "session.status"
            ) {
              setBusySessions((b) => ({ ...b, [sid]: true }));
            }
            // Server-driven auto-retry (SessionRetry) visibility.
            if (evt.type === "session.retry.scheduled") {
              const d = evt.data as { attempt?: number; error?: { message?: string } } | undefined;
              setBusySessions((b) => ({ ...b, [sid]: true }));
              setRetryInfo({
                attempt: d?.attempt ?? 1,
                message: d?.error?.message,
              });
              setRetryPending(false);
            }
            if (evt.type === "session.status") {
              const st = (
                evt.data as
                  | {
                      status?: {
                        type?: string;
                        attempt?: number;
                        message?: string;
                        action?: {
                          title?: string;
                          message?: string;
                          label?: string;
                          link?: string;
                        };
                      };
                    }
                  | undefined
              )?.status;
              if (st?.type === "retry") {
                setBusySessions((b) => ({ ...b, [sid]: true }));
                setRetryInfo({
                  attempt: st.attempt ?? 1,
                  message: st.message,
                  ...(st.action ? { action: st.action } : {}),
                });
                setRetryPending(false);
              } else if (st?.type === "idle") {
                setRetryInfo(undefined);
              }
            }
            // A retried run that is streaming again is a LIVE turn, not a
            // pending retry — drop the "↻ retrying…" indicators the moment
            // fresh output flows. Previously retryInfo cleared only on
            // terminal events, so the note lingered for the whole retried
            // turn (server retry extends the SAME assistant message, so
            // `isLast`-style gating can never hide it).
            if (
              sid === activeIdRef.current &&
              (evt.type === "session.step.started" ||
                evt.type === "session.text.started" ||
                evt.type === "session.reasoning.started" ||
                evt.type === "session.tool.input.started")
            ) {
              setRetryInfo(undefined);
            }
            if (
              evt.type === "session.execution.succeeded" ||
              evt.type === "session.execution.failed" ||
              evt.type === "session.execution.interrupted" ||
              evt.type === "session.idle"
            ) {
              setBusySessions((b) => ({ ...b, [sid]: false }));
              setRetryInfo(undefined);
              if (evt.type === "session.execution.failed") {
                setRetryPending(true);
                // P0: failures were previously invisible (message "vanished").
                // Surface the server-side reason immediately.
                const err = (
                  evt.data as { error?: { message?: string; type?: string } } | undefined
                )?.error;
                const msg = err?.message || err?.type || "execution failed";
                lastFailureRef.current = {
                  ...(activeModelKeyRef.current ? { modelKey: activeModelKeyRef.current } : {}),
                  message: msg,
                  providerish: PROVIDERISH_RE.test(msg),
                };
                setNotice(`Run failed: ${msg}`);
                const isProvR = PROVIDERISH_RE.test(msg);
                if (isProvR && sid && !autoRecoveredRef.current.has(sid)) {
                  autoRecoveredRef.current.add(sid);
                  const recentC = compactionTsRef.current[sid];
                  if (recentC && Date.now() - recentC < 30_000) {
                    window.setTimeout(() => {
                      if (activeIdRef.current === sid) void retryLastRef.current?.();
                    }, 800);
                  }
                }
              } else {
                setRetryPending(false);
              }
            }
            // Compaction text streams as `{sessionID, text}` with no message id,
            // so it is buffered per session and rendered over the persisted
            // compaction message until the REST snapshot catches up.
            if (evt.type === "session.compaction.delta") {
              setCompactionStream(
                (prev) =>
                  appendCompactionDelta(prev, {
                    type: "session.compaction.delta",
                    data: evt.data as DeltaEvent["data"],
                  }) ?? prev,
              );
            } else if (evt.type === "session.compaction.started") {
              const cid = (evt.data as { sessionID?: string } | undefined)?.sessionID ?? sid;
              if (cid) setCompactionStream((prev) => resetCompactionDelta(prev, cid));
            }
            // Compaction progress pill.
            if (evt.type === "session.compaction.started") setCompacting(true);
            if (
              evt.type === "session.compaction.ended" ||
              evt.type === "session.compaction.failed"
            ) {
              setCompacting(false);
              if (sid) compactionTsRef.current[sid] = Date.now();
            }
          }

          if (evt.type === "permission.asked") {
            const data = evt.data as unknown as (PermissionCardData & { id?: string }) | undefined;
            // SDK field is `id`; tolerate `requestID` for older betas.
            const requestID = data?.id ?? data?.requestID;
            if (data?.sessionID && requestID) {
              setPermissions((list) =>
                list.some((p) => p.requestID === requestID)
                  ? list
                  : [
                      ...list,
                      {
                        sessionID: data.sessionID,
                        requestID,
                        action: data.action ?? "",
                        resources: data.resources ?? [],
                        save: data.save,
                        files: extractPermissionFiles((data as { metadata?: unknown }).metadata),
                      },
                    ],
              );
            }
          }

          // Forms resolve server-side; drop them when answered/cancelled.
          if (evt.type === "form.replied" || evt.type === "form.cancelled") {
            const fid = (evt.data as { id?: string } | undefined)?.id;
            if (fid) setForms((list) => list.filter((f) => f.id !== fid));
          }
          break;
        }
      }
    });

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDrawerOpen(false);
      // Panel shortcuts. These are handled here rather than contributed as
      // keybindings because a scoped `when` clause does not match a webview view:
      // `Ctrl+.` and `Ctrl+M` contributed with `focusedView == opencode2.sidebar`
      // never fired, and `Ctrl+N` bound the same way still created an untitled
      // file. Keys the workbench leaves alone do reach the panel (Ctrl+K always
      // has), so the panel owns them. The chords themselves are settings
      // (`opencode2.shortcuts.*`), matched exactly; an older config without
      // them falls back to the built-in chords.
      const sc = shortcutsRef.current ?? resolveShortcutPrefs({});
      // Session switcher. The drawer's search is the first field, so opening
      // it is the whole feature: type, then Enter on the row.
      if (eventMatchesShortcut(event, sc.sessionSwitcher)) {
        event.preventDefault();
        setDrawerOpen(true);
        return;
      }
      // Next / previous primary agent.
      if (eventMatchesShortcut(event, sc.cycleAgentNext)) {
        event.preventDefault();
        shortcutAtRef.current = Date.now();
        void cycleAgent(1);
        return;
      }
      if (eventMatchesShortcut(event, sc.cycleAgentPrev)) {
        event.preventDefault();
        shortcutAtRef.current = Date.now();
        void cycleAgent(-1);
        return;
      }
      // Focus the composer, closing whatever covers it.
      if (eventMatchesShortcut(event, sc.focusComposer)) {
        event.preventDefault();
        setActiveDrawer(null);
        setComposerFocus((n) => n + 1);
        return;
      }
      // New session (the global Ctrl+Shift+Alt+N still works from anywhere).
      if (eventMatchesShortcut(event, sc.newSession)) {
        event.preventDefault();
        void newSessionRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey);

    return () => {
      offPush();
      window.removeEventListener("keydown", onKey);
      clearTimeout(sessionTimer);
      clearTimeout(messageTimer);
    };
  }, [
    refreshSessions,
    refreshMessages,
    refreshPickers,
    refreshPendingPermissions,
    refreshForms,
    refreshQueued,
    selectSession,
    cycleAgent,
  ]);

  const restartService = useCallback(async () => {
    try {
      await rpc.call("service.restart");
      setNotice(null);
    } catch (e) {
      setNotice(`Restart failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  /**
   * Stop the daemon and start it again from the CLI on disk. Separate from
   * `restartService` above, which only reattaches to the daemon already
   * running: that keeps live sessions but never picks up a new build.
   */
  const restartDaemon = useCallback(async () => {
    try {
      const result = await rpc.call<{ restarted: boolean; detail?: string }>(
        "service.restartDaemon",
      );
      if (result.restarted) {
        setNotice(null);
      } else if (result.detail && result.detail !== "cancelled") {
        setNotice(`Couldn't restart the background service: ${result.detail}.`);
      }
    } catch (e) {
      setNotice(`Restart failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  /**
   * Reload server configuration in place. Deliberately separate from
   * `restartService`: this does not restart the daemon, so running sessions
   * keep going instead of being dropped.
   */
  /**
   * Fork the active session at a message boundary, so `messageID` is the last
   * message carried over. Without `before` the daemon forks at the end, which
   * is what the header's Fork action does.
   */
  const forkAt = useCallback(
    async (messageID: string) => {
      if (!activeId) return;
      const forked = await rpc
        .call<SessionSummary>("session.fork", { sessionID: activeId, before: messageID })
        .catch((e: unknown) => {
          setNotice(`Couldn't fork session: ${e instanceof Error ? e.message : String(e)}`);
          return undefined;
        });
      if (forked) {
        await refreshSessions();
        selectSession(forked.id);
      }
    },
    [activeId, refreshSessions, selectSession],
  );

  /**
   * Scroll a turn into view and flash it. The feed stamps `data-message-id` on
   * each rendered turn, so this is a DOM lookup rather than an index into a
   * virtualised list.
   */
  const jumpToMessage = useCallback((messageID: string) => {
    const el = document.querySelector(`[data-message-id="${CSS.escape(messageID)}"]`);
    if (!(el instanceof HTMLElement)) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("msg-flash");
    window.setTimeout(() => el.classList.remove("msg-flash"), 1200);
  }, []);

  const reloadConfig = useCallback(async () => {
    try {
      await rpc.call("location.reload");
      setNotice("Configuration reloaded. Sessions keep running.", "ok");
    } catch (e) {
      setNotice(`Reload failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  // Report the visible session so host notifications skip it.
  useEffect(() => {
    if (conn !== "connected") return;
    void rpc.call("ui.activeSession", { id: activeId }).catch(() => undefined);
  }, [activeId, conn]);

  // Mirror the user's explicit "Allow for session" set to the host so a
  // background permission toast can stay silent for requests the webview is
  // already auto-approving. The set is a ref, so ticks.sessionAllow is the change
  // signal (and `conn` re-reports the set after a reconnect).
  useEffect(() => {
    if (conn !== "connected") return;
    void rpc
      .call("ui.autoAcceptSessions", { ids: [...autoAcceptSessionsRef.current] })
      .catch(() => undefined);
  }, [ticks.sessionAllow, conn]);

  // Do not auto-cancel an edit when the original disappears from a REST/SSE
  // refresh: that same transition is expected after a successful host replace,
  // and acting on it here could clear the edit before `inbox.replace` returns.
  // The host transaction is authoritative and converts a genuinely missing
  // original into a normal draft without losing the user's edits.

  // Keep the feed in sync even if the event stream stalls (fallback poll while busy).
  useEffect(() => {
    if (!busy || !activeId) return;
    const id = setInterval(() => void refreshMessages(activeId), 1500);
    const qid = setInterval(() => void refreshQueued(), 1500);
    return () => {
      clearInterval(id);
      clearInterval(qid);
    };
  }, [busy, activeId, refreshMessages, refreshQueued]);

  // Derive server auto-retry state from the latest assistant message too — the
  // `retry: { attempt, at, error }` field survives REST snapshots, so even if
  // an event was missed the retry pill still appears while the run is alive.
  // After reload `busy` may be false (hydrated via sessions.active may not
  // include retry), so also hydrate from the message itself.
  useEffect(() => {
    if (!activeId) return;
    const last = [...messages].reverse().find(isAssistant);
    const r = (
      last as unknown as { retry?: { attempt?: number; error?: { message?: string } } } | undefined
    )?.retry;
    if (r?.attempt) {
      setRetryInfo((prev) => ({
        ...(prev ?? {}),
        attempt: r.attempt,
        message: r.error?.message ?? prev?.message,
      }));
      // Retry implies busy even if sessions.active didn't report it
      if (!busy) setBusySessions((b) => ({ ...b, [activeId]: true }));
    }
  }, [messages, busy, activeId]);

  const newSession = useCallback(
    async (directory?: string): Promise<string | undefined> => {
      try {
        // Defaults: last-used model wins; then the configured default (built-in:
        // OpenCode Zen's free big-pickle); then the server default. Every
        // candidate is validated against the catalog with a free-Zen safety net.
        const def = pickNewSessionModel(
          lastUsedModel,
          cfg?.models.default ?? "",
          serverDefault,
          models,
        );
        if (def) {
          const key = `${def.providerID}/${def.id}`;
          const failure = lastFailureRef.current;
          if (failure?.modelKey === key && failure.message) {
            setNotice(
              `Heads up: ${key} failed recently (${failure.message}). Consider picking a different model.`,
            );
          }
        }
        const session = await rpc.call<SessionSummary>("session.create", {
          // The switch shortcut can stage an agent before a session exists; the
          // server default stays "build" when it has not been used.
          agent: pendingAgent ?? "build",
          ...(def ? { model: def } : {}),
          // "New session in this project" from the drawer's project view.
          ...(directory ? { directory } : {}),
        });
        if (!session?.id) throw new Error("server returned no session id");
        await refreshSessions();
        // Optimistic insert in case the directory filter would exclude it.
        setSessions((prev) =>
          prev.some((s) => s.id === session.id) ? prev : [session as SessionSummary, ...prev],
        );
        selectSession(session.id);
        setDrawerOpen(false);
        setNotice(null);
        return session.id;
      } catch (error) {
        console.warn("[oc2] session.create failed", error);
        setNotice(
          `Couldn't create session: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      }
    },
    [cfg, serverDefault, lastUsedModel, models, refreshSessions, selectSession, pendingAgent],
  );
  // The panel's Ctrl+M key handler runs above this definition; keep the ref current.
  useEffect(() => {
    newSessionRef.current = newSession;
  }, [newSession]);

  // ---- actions -------------------------------------------------------------
  const sendMessage = useCallback(
    async (
      text: string,
      files?: Array<{ uri: string; name?: string }>,
      delivery?: "steer" | "queue",
      mentions?: { agents: AgentMention[]; skills: SkillMention[] },
    ) => {
      // `/side <question>`: 2.7.0's persistent side thread. Creates a stored side
      // session forked from this conversation's context and opens it; `/btw`
      // stays the stateless one-shot dialog. It needs an existing conversation
      // because the fork reads that session's history.
      if (isSideCommand(text)) {
        const sideCommand = parseSideCommand(text);
        if (!sideCommand) {
          setNotice("Add a question after /side, for example: /side why did step 2 fail?");
          return;
        }
        const from = activeIdRef.current;
        if (!from) {
          setNotice(
            "Open a conversation first: /side starts a side thread from the current chat's context.",
          );
          return;
        }
        setNotice(null);
        try {
          // The host creates the thread and opens it in its own editor tab, so
          // this chat stays on its current conversation and stays usable.
          const res = await rpc.call<{
            ok?: boolean;
            opened?: boolean;
            message?: string;
          }>("side.open", { sessionID: from, question: sideCommand.question });
          if (!res?.ok) {
            setNotice(res?.message ?? "Could not start a side thread.");
            return;
          }
          if (res.opened === false) {
            setNotice(res.message ?? "The side thread was created, but its tab could not open.");
          }
          void refreshSessions();
        } catch (e) {
          setNotice(`Couldn't start a side thread: ${errorMessage(e)}`);
        }
        return;
      }
      // Lazy creation: if no session is active but the project has none, create one on first send.
      let targetId = activeIdRef.current;
      if (!targetId) {
        if (sessions.length === 0) {
          const created = await newSession();
          if (!created) return;
          targetId = created;
        } else {
          return;
        }
      }
      if (!text.trim() && (!files || files.length === 0)) return;
      // `/web <query>`: a client-side builtin. The search runs here, then the
      // results become the prompt, so the model answers from real sources and
      // the transcript shows something the user can inspect.
      const web = parseWebCommand(text);
      if (web) {
        try {
          const dir = composerDirectoryRef.current;
          const res = await rpc.call<{
            providerID?: string;
            results: Array<Record<string, unknown>>;
          }>("websearch.query", {
            query: web.query,
            ...(dir ? { directory: dir } : {}),
          });
          text = formatWebSearchPrompt(web.query, res ?? { results: [] });
        } catch (e) {
          setNotice(`Web search failed: ${e instanceof Error ? e.message : String(e)}`);
          return; // never send a prompt that silently lost the sources it promised
        }
      }
      // `targetId` is guaranteed by the create/guard block above; capture it as
      // a const so the awaits below cannot lose the narrowing.
      const sessionID = targetId;
      // `/btw <question>`: a client-side builtin over `session.generate`. The
      // host opens a dedicated editor-tab panel, so the answer never overlays
      // this chat or mutates its transcript, and the composer is free at once.
      if (isBtwCommand(text)) {
        const btwCommand = parseBtwCommand(text);
        if (!btwCommand) {
          setNotice("Add a question after /btw, for example: /btw why did step 2 fail?");
          return;
        }
        try {
          const res = await rpc.call<{ ok?: boolean; message?: string }>("btw.open", {
            sessionID,
            question: btwCommand.question,
          });
          if (res?.ok === false) {
            setNotice(res.message ?? "Couldn't open the side question tab.");
          }
        } catch (e) {
          setNotice(`Couldn't open the side question tab: ${errorMessage(e)}`);
        }
        return;
      }
      const optimistic: Extract<AnyMessage, { type: "user" }> & {
        planAtSend?: "plan" | "build";
      } = {
        type: "user",
        id: `pending-${Date.now()}`,
        text: text || (files?.length ? `📎 ${files.map((f) => f.name ?? f.uri).join(", ")}` : ""),
        time: { created: Date.now() },
      };
      if (agentKind === "plan")
        (optimistic as { planAtSend?: "plan" | "build" }).planAtSend = "plan";
      if (agentKind === "build")
        (optimistic as { planAtSend?: "plan" | "build" }).planAtSend = "build";
      {
        const ov = getPlanOverlay(targetId);
        if (agentKind === "plan") ov.set(optimistic.id, "plan");
        if (agentKind === "build") ov.set(optimistic.id, "build");
      }
      setMessages((m) => [...m, optimistic]);
      setBusySessions((b) => ({ ...b, [sessionID]: true }));
      setRetryInfo(undefined); // a fresh run must not inherit stale retry state
      try {
        const params: Record<string, unknown> = {
          sessionID,
          text: text || "",
        };
        if (files && files.length) (params as Record<string, unknown>).files = files;
        // Agent/skill mentions, derived from the prompt text by the composer.
        // The adapter already accepted these; only the send path dropped them.
        if (mentions) {
          if (mentions.agents.length > 0) params.agents = mentions.agents;
          if (mentions.skills.length > 0) params.skills = mentions.skills;
        }
        // Delivery follows SERVER truth at send time, never the lossy local
        // busy flag. Verified live: a plain prompt into a still-running
        // session lands in the inbox behind the live run — the reply visibly
        // queues and only delivers after ■ Stop (interrupt success does NOT
        // imply the run is over; aborting the question tool doesn't end the
        // turn). Conversely a stale-true flag must not steer into an idle
        // session. Explicit chip delivery always wins; otherwise ask the
        // server, falling back to the local flag only when unreachable.
        let serverBusy: boolean | undefined;
        if (!delivery) {
          try {
            const running = await rpc.call<string[]>("sessions.active");
            serverBusy = running.includes(sessionID);
          } catch {
            serverBusy = undefined;
          }
        }
        const busyNow = serverBusy ?? busySessionsRef.current[sessionID] === true;
        const effectiveDelivery = delivery ?? (busyNow ? "steer" : undefined);
        if (effectiveDelivery) params.delivery = effectiveDelivery;
        await rpc.call("prompt.send", params);
        setRetryPending(false);
        if (lastFailedPromptRef.current?.sessionID === sessionID) {
          lastFailedPromptRef.current = undefined;
        }
        // Track the last-used model (client-side; server defaults are static).
        const used = effectiveModelRef.current;
        if (used) {
          setLastUsedModel(used);
          void rpc
            .call("ui.lastModel.set", {
              id: used.id,
              providerID: used.providerID,
            })
            .catch(() => undefined);
        }
        // The optimistic bubble must not hang if the first refetch raced the
        // server's persistence of the user message — re-sync shortly after.
        window.setTimeout(() => void refreshMessages(sessionID), 400);
        // Queued sends land in the inbox, not the transcript — show them.
        if (effectiveDelivery === "queue") void refreshQueued();
      } catch (error) {
        setMessages((m) => m.filter((x) => x.id !== optimistic.id));
        setBusySessions((b) => ({ ...b, [sessionID]: false }));
        // Surface a Retry affordance for transport/API failures — and keep the
        // exact payload with its session so Retry cannot resend it elsewhere.
        lastFailedPromptRef.current = { sessionID, text: text || "", files };
        setRetryPending(true);
        throw error;
      }
    },
    [
      activeId,
      sessions.length,
      newSession,
      refreshMessages,
      refreshQueued,
      refreshSessions,
      selectSession,
      agentKind,
    ],
  );

  /**
   * Send one spoken request from the voice call.
   *
   * Deliberately not a composer prefill: the call is a second input surface, so
   * the draft someone is typing must survive a spoken request, and the request
   * must not be merged into it. Everything else is the normal prompt path.
   */
  const sendVoiceDelegation = useCallback(
    async (text: string): Promise<void> => {
      if (!text.trim()) return;
      // With sessions already open but none selected there is nowhere to send,
      // and `sendMessage` would return silently; say so instead.
      if (!activeIdRef.current && sessions.length > 0) {
        setNotice("Select a session first: a spoken request needs a session to run in.");
        return;
      }
      await sendMessage(text);
    },
    [sendMessage, sessions.length],
  );

  useEffect(() => {
    voiceSendRef.current = sendVoiceDelegation;
  }, [sendVoiceDelegation]);

  /** Resend the failed prompt — prefers the exact retained payload from the
   *  last failed send, falling back to history for older failures.
   *
   *  Smart repair (P0): when the newest failure was a provider/model error on
   *  this session's bound model, first switch to a validated working model
   *  (configured default → free Zen) so a broken default can't wedge the
   *  session permanently. */
  const retryLast = useCallback(async () => {
    if (!activeId) return;
    const failure = lastFailureRef.current;
    if (
      failure?.providerish &&
      failure.modelKey &&
      failure.modelKey === activeModelKeyRef.current
    ) {
      const candidate = pickNewSessionModel(
        undefined,
        cfg?.models.default ?? "",
        serverDefault,
        // Never pick the very model that just failed — otherwise the repair
        // "switches" to the same broken default and re-runs it.
        models.filter((m) => `${m.providerID}/${m.id}` !== failure.modelKey),
      );
      const candidateKey = candidate ? `${candidate.providerID}/${candidate.id}` : undefined;
      if (candidate && candidateKey && candidateKey !== failure.modelKey) {
        try {
          await rpc.call("model.switch", {
            sessionID: activeId,
            model: candidate,
          });
          activeModelKeyRef.current = candidateKey;
          setSessions((prev) =>
            prev.map((s) =>
              s.id === activeId ? ({ ...s, model: { ...candidate } } as SessionSummary) : s,
            ),
          );
          setNotice(
            `Model ${failure.modelKey} keeps failing (${
              failure.message ?? "provider error"
            }). Switched to ${candidateKey}; retrying.`,
          );
        } catch {
          /* switching failed — retry with the current model regardless */
        }
      }
    }
    const retained = lastFailedPromptRef.current;
    if (retained) {
      lastFailedPromptRef.current = undefined;
      if (retained.sessionID !== activeId) return;
      try {
        await sendMessage(
          retained.text,
          retained.files && retained.files.length > 0 ? retained.files : undefined,
        );
      } catch {
        /* failure state already surfaced */
      }
      return;
    }
    const last = [...messagesRef.current].reverse().find(isUser);
    if (!last) return;
    const files: Array<{ uri: string; name?: string }> | undefined = (() => {
      const raw = (last as { files?: unknown }).files;
      if (!Array.isArray(raw)) return undefined;
      const clean: Array<{ uri: string; name?: string }> = [];
      for (const f of raw as Array<Record<string, unknown>>) {
        if (typeof f?.uri === "string") {
          clean.push({
            uri: f.uri,
            name: typeof f.name === "string" ? f.name : undefined,
          });
        }
      }
      return clean.length > 0 ? clean : undefined;
    })();
    try {
      await sendMessage(last.text, files && files.length > 0 ? files : undefined);
    } catch {
      /* composer/props surface the error; retryPending stays set */
    }
  }, [activeId, sendMessage, cfg, serverDefault, models]);

  useEffect(() => {
    retryLastRef.current = retryLast;
  }, [retryLast]);

  const interrupt = useCallback(async () => {
    if (!activeId) return;
    try {
      await rpc.call("prompt.interrupt", { sessionID: activeId });
    } catch {
      /* surfaced by state */
    }
  }, [activeId]);

  /**
   * Running shell/subagent calls the daemon may move into the background.
   * Session-scoped, like the server route: it moves whatever is blocking this
   * session and says what it moved through a synthetic message, so there is
   * nothing per-tool to choose here.
   */
  const backgroundable = useMemo(() => blockingWork(messages), [messages]);

  const sendToBackground = useCallback(async () => {
    if (!activeId) return;
    const before = blockingWork(messagesRef.current).length;
    try {
      await rpc.call("session.background", { sessionID: activeId });
      // The daemon answers 204 and reports what moved in the conversation, so
      // resync instead of guessing: SSE is lossy by contract anyway.
      void refreshMessages(activeId);
      void refreshActiveSessions();
      // ...and confirm from the conversation, because 204 means "done" even when
      // nothing moved (idle, or work that cannot be backgrounded). A moved shell
      // flips its tool part immediately, so still-blocking after a beat is the
      // honest "nothing happened" signal.
      if (before > 0) {
        window.setTimeout(() => {
          if (blockingWork(messagesRef.current).length >= before) {
            setNotice("Nothing was moved: that work cannot run in the background yet.");
          }
        }, 1500);
      }
    } catch (e: unknown) {
      setNotice(`Couldn't move work to the background: ${errorMessage(e)}`);
    }
  }, [activeId, refreshMessages, refreshActiveSessions]);

  const updateSettings = useCallback(
    async (updates: Array<{ key: SettingKey; value: unknown }>) => {
      try {
        await rpc.call("settings.update", { updates });
        // host pushes the fresh config automatically on settings change
      } catch {
        /* config push will reflect reality */
      }
    },
    [],
  );

  const cycleTheme = useCallback(() => {
    const current = cfg?.ui.theme ?? "dark";
    const idx = THEME_IDS.indexOf(current as (typeof THEME_IDS)[number]);
    const next = THEME_IDS[(idx + 1) % THEME_IDS.length] ?? "dark";
    void updateSettings([{ key: "ui.theme", value: next }]);
  }, [cfg?.ui.theme, updateSettings]);

  const copyTranscript = useCallback(async (): Promise<void> => {
    const md = buildTranscript(messagesRef.current);
    try {
      await rpc.call("transcript.copy", { markdown: md });
    } catch {
      /* clipboard unavailable */
    }
  }, []);

  const forkActive = useCallback(async (): Promise<void> => {
    if (!activeId) return;
    const forked = await rpc
      .call<SessionSummary>("session.fork", { sessionID: activeId })
      .catch((e: unknown) => {
        console.warn("[oc2] session.fork failed", e);
        setNotice(`Couldn't fork session: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      });
    if (forked) {
      await refreshSessions();
      selectSession(forked.id);
    }
  }, [activeId, refreshSessions, selectSession]);

  /** Client-side builtins surfaced in the slash menu — the official apps
   * hard-code these; the V2 API does not serve them. Each maps to a real
   * GUI action that already exists here. */
  const slashBuiltins = useMemo<SlashEntry[]>(
    () => [
      {
        kind: "command",
        name: "new",
        description: "Start a new session",
        local: true,
        run: () => void newSession(),
      },
      {
        kind: "command",
        name: "sessions",
        description: "Open the sessions drawer",
        aliases: ["resume", "continue"],
        local: true,
        run: () => setDrawerOpen(true),
      },
      {
        kind: "command",
        name: "timeline",
        description: "Browse the conversation timeline",
        local: true,
        run: () => setTimelineOpen(true),
      },
      {
        kind: "command",
        name: "skills",
        description: "Browse the daemon's skills and read a skill file",
        local: true,
        run: () => setSkillsOpen(true),
      },
      {
        kind: "command",
        name: "automation",
        description: "Open automations (create, run, pause, edit scheduled work)",
        aliases: ["schedule", "automations"],
        local: true,
        run: () => setSchedulesOpen(true),
      },
      {
        kind: "command",
        name: "models",
        description: "Open the model manager (visibility, favorites, default)",
        local: true,
        run: () => setManagerOpen(true),
      },
      {
        kind: "command",
        name: "mcps",
        description: "Open MCP servers and resources",
        local: true,
        run: () => setMcpOpen(true),
      },
      {
        kind: "command",
        name: "plugins",
        description: "Open providers, integrations and plugins",
        local: true,
        run: () => setProvidersOpen(true),
      },
      {
        kind: "command",
        name: "connect",
        description: "Connect a provider or integration",
        local: true,
        run: () => setProvidersOpen(true),
      },
      {
        kind: "command",
        name: "worktrees",
        description: "Open worktrees for this project",
        local: true,
        run: () => setWorktreesOpen(true),
      },
      {
        kind: "command",
        name: "terminal",
        description: "Open the host terminal",
        local: true,
        run: () => setTerminalOpen(true),
      },
      {
        kind: "command",
        name: "stats",
        description: "Open usage, tokens and cost statistics",
        local: true,
        run: () => setUsageOpen(true),
      },
      {
        kind: "command",
        name: "settings",
        description: "Open this extension's settings in VS Code",
        local: true,
        run: () => void rpc.call("settings.open").catch(() => undefined),
      },
      {
        kind: "command",
        name: "pair",
        description: "Open Mobile & Companion pairing",
        local: true,
        run: () => setCompanionOpen(true),
      },
      {
        kind: "command",
        name: "status",
        description: "Show connection and current session status",
        local: true,
        run: () => {
          const state = !activeId
            ? "no session selected"
            : busy
              ? "the current session is working"
              : "the current session is idle";
          const text = `Server: ${conn}${conn === "connected" ? "" : " (not connected)"} · ${state}.`;
          if (conn === "connected") setNotice(text, "ok");
          else setNotice(text);
        },
      },
      {
        kind: "command",
        name: "rename",
        description: "Rename the current session (e.g. /rename nightly review)",
        local: true,
        run: () => setComposerPrefill({ text: "/rename " }),
        runWithArgs: (args) => {
          if (!activeId) {
            setNotice("Open a session first to rename it.");
            return;
          }
          const title = args.trim();
          if (!title) {
            setNotice("Add a name after /rename, for example: /rename nightly review");
            return;
          }
          void rpc
            .call("session.rename", { sessionID: activeId, title })
            .then(() => refreshSessions())
            .catch((e: unknown) => setNotice(`Couldn't rename the session: ${errorMessage(e)}`));
        },
      },
      {
        kind: "command",
        name: "fork",
        description: "Fork the current session into a new conversation",
        local: true,
        run: () => void forkActive(),
      },
      {
        kind: "command",
        name: "copy",
        description: "Copy the session transcript to the clipboard",
        local: true,
        run: () => void copyTranscript(),
      },
      {
        kind: "command",
        name: "diff",
        description: "Review the uncommitted working changes file by file",
        local: true,
        run: () => void openWorkingDiff(),
      },
      {
        kind: "command",
        name: "web",
        description: "Search the web, then ask (e.g. /web tailwind v4)",
        local: true,
        run: () => setComposerPrefill({ text: "/web " }),
        // Inline args (`/web tailwind v4`) go straight through the send path,
        // which owns the search + prompt formatting.
        runWithArgs: (args) => void sendMessage(`/web ${args}`).catch(() => undefined),
      },
      {
        kind: "command",
        name: "btw",
        description: "Ask a one-shot side question in an editor tab (not added to the chat)",
        local: true,
        run: () => setComposerPrefill({ text: "/btw " }),
        // Same for `/btw why?`: the send path parses the question and asks.
        runWithArgs: (args) => void sendMessage(`/btw ${args}`).catch(() => undefined),
      },
      {
        kind: "command",
        name: "side",
        description: "Open a persistent side thread in its own editor tab (e.g. /side why?)",
        local: true,
        run: () => setComposerPrefill({ text: "/side " }),
        // Same for `/side why?`: the send path creates the thread and opens it.
        runWithArgs: (args) => void sendMessage(`/side ${args}`).catch(() => undefined),
      },
      {
        kind: "command",
        name: "compact",
        description: "Compact the current session",
        aliases: ["summarize"],
        local: true,
        run: () => {
          if (activeId)
            void rpc.call("session.compact", { sessionID: activeId }).catch(() => undefined);
        },
      },
      {
        kind: "command",
        name: "undo",
        description: "Undo last turn + revert files",
        local: true,
        run: () => void undoLastTurn(),
      },
      {
        kind: "command",
        name: "redo",
        description: "Redo the reverted turn",
        local: true,
        run: () => void redoRevert(),
      },
      {
        kind: "command",
        name: "export",
        description: "Export session as JSON",
        local: true,
        run: () => void exportSession(),
      },
      {
        kind: "command",
        name: "import",
        description: "Import a session export",
        local: true,
        run: () => void importSessionFile(),
      },
      {
        kind: "command",
        name: "thinking",
        description: "Cycle reasoning visibility (hidden → collapsed → expanded)",
        local: true,
        run: () => {
          const order = ["hide", "collapsed", "expanded"] as const;
          const cur = cfg?.ui.showReasoning ?? "collapsed";
          const next = order[(order.indexOf(cur) + 1) % order.length]!;
          void updateSettings([{ key: "ui.showReasoning", value: next }]);
        },
      },
      {
        kind: "command",
        name: "themes",
        description: `Cycle theme (current: ${cfg?.ui.theme ?? "dark"})`,
        local: true,
        run: cycleTheme,
      },
      {
        kind: "command",
        name: "retry",
        description: "Resend the last prompt (e.g. after an API error)",
        local: true,
        run: () => void retryLast(),
      },
      {
        kind: "command",
        name: "reload",
        description: "Reload server config without restarting (sessions keep running)",
        local: true,
        run: () => void reloadConfig(),
      },
      {
        kind: "command",
        name: "update",
        description: cliUpdate?.updateAvailable
          ? `Update the OpenCode CLI ${cliUpdate.installed ?? "?"} → ${cliUpdate.latest ?? "?"}`
          : "Update the OpenCode CLI to the latest version",
        local: true,
        // Same path as the header pill: the CLI's own `upgrade`. The host reports
        // progress and the outcome through the `cliUpdate` push, so there is
        // nothing to await here beyond kicking it off.
        run: () => void applyCliUpdate(),
      },
      {
        kind: "command",
        name: "open",
        description: "Open a file in the editor (e.g. /open src/index.ts)",
        local: true,
        run: () => setComposerPrefill({ text: "/open " }),
        runWithArgs: (args) => {
          if (args.trim().length === 0) return;
          void rpc.call("file.open", { path: args.trim() }).catch((e: unknown) => {
            setNotice(`Couldn't open ${args.trim()}: ${errorMessage(e)}`);
          });
        },
      },
      {
        kind: "command",
        name: "editor",
        description: "Open the opencode config in VS Code",
        local: true,
        run: () => {
          void rpc
            .call("config.open", { scope: "global" })
            .catch((e: unknown) => setNotice(`Couldn't open the config: ${errorMessage(e)}`));
        },
      },
      {
        kind: "command",
        name: "debug",
        description: "Show what the server knows about its locations",
        local: true,
        run: () => {
          void rpc
            .call<Array<Record<string, unknown>>>("debug.locations")
            .then((rows) => {
              const count = Array.isArray(rows) ? rows.length : 0;
              setNotice(
                `Server: ${count} location${count === 1 ? "" : "s"} known. Connection: ${conn}.`,
                "ok",
              );
            })
            .catch((e: unknown) => setNotice(`Debug failed: ${errorMessage(e)}`));
        },
      },
      {
        kind: "command",
        name: "help",
        description: "Browse the client-side slash commands this sidebar adds",
        local: true,
        run: () => setHelpOpen(true),
      },
    ],
    [
      newSession,
      activeId,
      busy,
      sendMessage,
      undoLastTurn,
      redoRevert,
      exportSession,
      importSessionFile,
      retryLast,
      reloadConfig,
      applyCliUpdate,
      cliUpdate?.updateAvailable,
      cliUpdate?.installed,
      cliUpdate?.latest,
      conn,
      refreshSessions,
      forkActive,
      copyTranscript,
      openWorkingDiff,
      cfg?.ui.showReasoning,
      cfg?.ui.theme,
      updateSettings,
      cycleTheme,
    ],
  );

  const replyPermission = useCallback(
    async (
      requestID: string,
      reply: "once" | "always" | "reject" | "session",
      message?: string,
    ): Promise<boolean> => {
      const target = permissions.find((p) => p.requestID === requestID);
      const finalReply: "once" | "always" | "reject" = reply === "session" ? "once" : reply;
      if (reply === "session" && target) {
        autoAcceptSessionsRef.current.add(target.sessionID);
        bump("sessionAllow");
      }
      if (!target) return false;

      // OpenCode cancels every pending permission request in the session when
      // one is rejected; reject them together so the user isn't left dismissing
      // each one by hand.
      const toReject =
        finalReply === "reject"
          ? [requestID, ...sameSessionPending(permissions, target.sessionID, requestID)]
          : [requestID];

      setPermissions((list) => list.filter((p) => !toReject.includes(p.requestID)));
      // Record the answer: the server keeps listing a request for a beat after
      // `permission.reply`, and the pending-list refetch filters on this tracker.
      // Unmarked, the card the user just answered reappeared and — with "Allow
      // for session" — the auto-reply effect answered it a second time.
      for (const id of toReject) respondedRef.current.mark(id);
      try {
        await Promise.all(
          toReject.map((id) =>
            rpc.call("permission.reply", {
              sessionID: target.sessionID,
              requestID: id,
              reply: finalReply,
              // Feedback rides only the request the user was looking at; the
              // fan-out siblings are rejected by the server's own semantics.
              ...(message && id === requestID ? { message } : {}),
            }),
          ),
        );
        return true;
      } catch (e) {
        // Restore the card immediately (the agent is still blocked on it) and
        // schedule a fresh sync in case our copy is stale.
        lastPermissionErrorRef.current = errorMessage(e);
        setPermissions((list) =>
          list.some((p) => p.requestID === requestID) ? list : [...list, target],
        );
        respondedRef.current.clear(requestID);
        void refreshPendingPermissions();
        return false;
      }
    },
    [permissions, refreshPendingPermissions],
  );

  // Explicit per-session allows live in autoAcceptSessionsRef (the "Allow for
  // session" button). Global autoAllow needs no session bookkeeping — it
  // approves every ask, including background sessions and external_directory,
  // exactly like `opencode --auto`.

  // Auto-decide like OpenCode's session auto-accept (decision logic in
  // `lib/permissions.ts`): reply when the mode (or an auto-accepting session)
  // says so, deduped against duplicate asks and bounded retries.
  useEffect(() => {
    const plan = planAutoReplies({
      permissions,
      mode: permissionMode,
      sessionAutoAccepting: (sessionID) => autoAcceptSessionsRef.current.has(sessionID),
      alreadyResponded: (requestID) => respondedRef.current.had(requestID),
      attempts: autoReplyAttemptsRef.current,
      maxAttempts: AUTO_REPLY_MAX_ATTEMPTS,
    });
    for (const entry of plan) {
      const tracker = autoReplyAttemptsRef.current;
      tracker.set(entry.requestID, entry.attempt);
      if (tracker.size > 1000) {
        const first = tracker.keys().next().value;
        if (first !== undefined) tracker.delete(first);
      }
      respondedRef.current.mark(entry.requestID);
      void replyPermission(entry.requestID, entry.reply).then(async (ok) => {
        if (ok) {
          autoReplyAttemptsRef.current.delete(entry.requestID);
          return;
        }
        // A failed reply only matters if the request is STILL pending. Re-sync
        // first: when it is gone, someone else resolved it (another client, or
        // the run moved on) — that is not our failure, so stay quiet. Without
        // this, a request answered elsewhere produced a bogus retry loop plus a
        // "couldn't answer" warning.
        const stillPending = await refreshPendingPermissions(true);
        if (!stillPending.includes(entry.requestID)) {
          autoReplyAttemptsRef.current.delete(entry.requestID);
          return;
        }
        respondedRef.current.clear(entry.requestID);
        if ((autoReplyAttemptsRef.current.get(entry.requestID) ?? 0) >= AUTO_REPLY_MAX_ATTEMPTS) {
          const why = lastPermissionErrorRef.current;
          setNotice(
            `Couldn't answer a permission request after ${AUTO_REPLY_MAX_ATTEMPTS} attempts` +
              (why ? `: ${why}` : "."),
          );
        }
      });
    }
  }, [permissions, permissionMode, replyPermission]);

  // Drain already-pending requests when auto mode is enabled (like upstream's
  // enable() which lists + auto-responds pending permissions).
  useEffect(() => {
    if (permissionMode === "askFirst") return;
    const t = setTimeout(() => void refreshPendingPermissions(), 0);
    return () => clearTimeout(t);
  }, [permissionMode, refreshPendingPermissions]);

  // ---- derived -------------------------------------------------------------
  const lastAssistant = useMemo(() => [...messages].reverse().find(isAssistant), [messages]);
  const effectiveModel =
    (
      active as unknown as {
        model?: { id: string; providerID: string; variant?: string };
      }
    )?.model ??
    lastAssistant?.model ??
    serverDefault ??
    undefined;
  const ctxLimit = useMemo(() => {
    const ref = effectiveModel;
    if (!ref) return undefined;
    const hit = models.find(
      (m) => m.id === ref.id && m.providerID === ref.providerID,
    ) as unknown as { context?: number; limit?: { context?: number } } | undefined;
    return hit?.context ?? hit?.limit?.context;
  }, [effectiveModel, models]);
  const ctxPct = useMemo(
    // Step snapshots only: session-level tokens are cumulative lifetime usage
    // (they survive compaction and would peg the meter at 100). Steps newer
    // than the newest compaction checkpoint approximate the live window;
    // right after compacting there is none yet, so the meter honestly hides.
    () => contextPercent(liveContextStepTokens(messages), ctxLimit),
    [messages, ctxLimit],
  );
  // Ref mirror so send-time callbacks can read it without dep churn.
  const effectiveModelRef = useRef<{ id: string; providerID: string } | undefined>(undefined);
  useEffect(() => {
    effectiveModelRef.current = effectiveModel
      ? { id: effectiveModel.id, providerID: effectiveModel.providerID }
      : undefined;
  }, [effectiveModel]);

  useEffect(() => {
    // CSS owns the plan accent via [data-plan="true"]; JS only manages accentTint.
    document.documentElement.dataset.plan = isPlan ? "true" : "false";
    if (!isPlan) {
      if (cfg?.ui.accentTint)
        document.documentElement.style.setProperty("--oc2-accent", cfg.ui.accentTint);
      else document.documentElement.style.removeProperty("--oc2-accent");
    }
  }, [isPlan, cfg?.ui.accentTint]);

  // ---- spoken state --------------------------------------------------------
  // Everything below happens without a click, so without a live region it is
  // silent for anyone not watching the pixels: a dropped connection, a run
  // starting or finishing, and a permission card waiting for an answer.
  const { message: liveMessage, announce } = useAnnouncer();

  const prevConnRef = useRef(conn);
  useEffect(() => {
    const previous = prevConnRef.current;
    prevConnRef.current = conn;
    if (previous === conn) return;
    if (conn === "connected") announce("Connected to the background service.");
    else if (conn === "connecting") announce("Lost the connection. Reconnecting.");
    else announce("The background service is unreachable.");
  }, [conn, announce]);

  const prevBusyRef = useRef(busy);
  useEffect(() => {
    const previous = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (previous === busy) return;
    announce(busy ? "OpenCode is working." : "Response finished.");
  }, [busy, announce]);

  const activePending = permissions.filter((p) => p.sessionID === activeId).length;
  const prevPendingRef = useRef(activePending);
  useEffect(() => {
    const previous = prevPendingRef.current;
    prevPendingRef.current = activePending;
    if (activePending > previous) announce("A permission request needs an answer.");
  }, [activePending, announce]);

  // A question gate is the other surface that blocks a run while it waits.
  const prevFormsRef = useRef(activeForms.length);
  useEffect(() => {
    const previous = prevFormsRef.current;
    prevFormsRef.current = activeForms.length;
    if (activeForms.length > previous) announce("A question needs an answer.");
  }, [activeForms.length, announce]);

  return (
    <div className="app">
      <LiveRegion message={liveMessage} />
      <HeaderBar
        title={active?.title}
        sessionId={activeId}
        inboxCount={queuedItems.length}
        companionRunning={companionRunning}
        connected={conn === "connected"}
        busy={busy}
        onNewSession={() => void newSession()}
        branch={vcsBranch}
        vcsDiff={vcsDiff}
        workspaceName={
          active?.location?.directory
            ? active.location.directory.split(/[\\/]/).filter(Boolean).pop()
            : undefined
        }
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onRename={async (title) => {
          if (activeId)
            await rpc.call("session.rename", { sessionID: activeId, title }).catch(() => undefined);
          void refreshSessions();
        }}
        onOpenManager={() => setManagerOpen(true)}
        onOpenProviders={() => setProvidersOpen(true)}
        onOpenMcp={() => setMcpOpen(true)}
        onOpenCompanion={() => setCompanionOpen(true)}
        onOpenTipJar={() =>
          void rpc
            .call("url.open", {
              url: "https://github.com/sponsors/Mrakulis",
            })
            .catch(() => undefined)
        }
        onOpenSavedPermissions={() => setSavedPermsOpen(true)}
        onOpenInstructions={() => {
          if (activeId) setInstructionsOpen(true);
        }}
        onOpenWorktrees={() => setWorktreesOpen(true)}
        onOpenShell={() => setShellOpen(true)}
        shellRunning={shellRunning}
        onOpenTerminal={() => setTerminalOpen(true)}
        onOpenEnvironment={() => setEnvironmentOpen(true)}
        voiceEnabled={cfg?.voice.enabled === true}
        onOpenVoice={() => void openVoice()}
        onOpenPlan={() => setPlansOpen(true)}
        onOpenInbox={() => {
          if (activeId) setInboxOpen(true);
        }}
        onOpenUsage={() => setUsageOpen(true)}
        onRestartService={() => void restartService()}
        onRestartDaemon={() => void restartDaemon()}
        onReloadConfig={() => void reloadConfig()}
        cliUpdate={cliUpdate}
        onOpenCliUpdate={() => void applyCliUpdate()}
        onOpenWorkingDiff={() => void openWorkingDiff()}
        onReviewBranch={() => void reviewRange("branch")}
        onReviewCommit={() => void reviewRange("committed")}
        onOpenSchedules={() => setSchedulesOpen(true)}
        onOpenArtifacts={() => setArtifactsOpen(true)}
        onOpenAssets={() => setAssetsOpen(true)}
        onOpenSkills={() => setSkillsOpen(true)}
        onOpenSpeech={() => setSpeechOpen(true)}
        onOpenSettings={() => void rpc.call("settings.open").catch(() => undefined)}
        onOpenThemes={() => setThemesOpen(true)}
        onOpenTimeline={() => setTimelineOpen(true)}
        onOpenSideThreads={() => setSideThreadsOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        onCompactSession={() => {
          if (activeId) {
            void rpc.call("session.compact", { sessionID: activeId }).catch(() => undefined);
          }
        }}
        onRetryLastPrompt={() => void retryLast()}
        onUndoLastTurn={() => void undoLastTurn()}
        onRedoLastTurn={() => void redoRevert()}
        onExportSession={() => void exportSession()}
        onImportSession={() => void importSessionFile()}
        canUndo={messages.some(isAssistant)}
        canRedo={hasStagedRevert}
        onOpenConfig={() => {
          void rpc
            .call("config.open", { scope: "global" })
            .catch((e: unknown) => setNotice(`Couldn't open the config: ${errorMessage(e)}`));
        }}
        onCopyTranscript={copyTranscript}
        onFork={forkActive}
        onRevertClear={async () => {
          await discardStagedRevert();
        }}
      />

      {sideMainId && activeId && (
        <div className="notice-bar side-thread-bar" role="status">
          <span className="notice-text">
            Side thread of{" "}
            <strong>
              {sessions.find((s) => s.id === sideMainId)?.title?.trim() || "the main session"}
            </strong>
            . Replies here stay out of the main chat.
          </span>
          <button
            type="button"
            className="chip"
            title="Focus the main session in the sidebar"
            onClick={() => void focusMainSession(sideMainId)}
          >
            back to main
          </button>
          <button
            type="button"
            className="chip"
            title="List the side threads for this conversation"
            onClick={() => setSideThreadsOpen(true)}
          >
            threads
          </button>
        </div>
      )}

      {notice && (
        <div
          className={`notice-bar${notice.tone === "ok" ? " ok" : ""}`}
          role={notice.tone === "ok" ? "status" : "alert"}
        >
          <span className="notice-text">{notice.text}</span>
          <button
            type="button"
            className="chip"
            title="Dismiss"
            aria-label="Dismiss this notice"
            onClick={() => setNotice(null)}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {/* The CLI pill in the header is the only CLI surface: no banner, no skip. */}

      {/* Once-off closed-beta notice for "Remind me" opt-ins (see the hook).
          It yields to anything more urgent: the header pill opens the same
          drawer, so a second bar should never push the transcript down while a
          notice is already on screen. */}
      {showBetaBar && !notice && (
        <div className="notice-bar mobile-beta" role="status">
          <span className="notice-text">
            {MOBILE_APP.name} is in closed beta on Android phones and tablets.
          </span>
          <button type="button" className="chip primary" onClick={openBeta}>
            Join the beta
          </button>
          <button
            type="button"
            className="chip"
            title="Dismiss"
            aria-label="Dismiss the mobile beta banner"
            onClick={dismissBetaBar}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      <main className="feed">
        {conn !== "connected" && activeId && (
          /* Non-blocking reconnect banner (M5): keep the cached transcript
             visible instead of wiping the feed on transient drops. */
          <div className="notice-bar" role="alert">
            <span className="notice-text">
              {conn === "connecting"
                ? "Connection lost. Reconnecting…"
                : `Service unreachable${connDetail ? `: ${connDetail}` : ""}`}
            </span>
            {(cliInstall?.missing || cliInstall?.unsupported) && (
              <button
                type="button"
                className="chip"
                disabled={cliInstall.installing}
                title={
                  (cliInstall.commands?.length ?? 0) > 0
                    ? `Tries, in order:\n${cliInstall.commands?.join("\n")}`
                    : "Opens the OpenCode website"
                }
                onClick={() =>
                  (cliInstall.commands?.length ?? 0) > 0
                    ? void installCli()
                    : void openInstallGuide()
                }
              >
                {cliInstall.installing ? "Installing…" : "Install OpenCode CLI"}
              </button>
            )}
            <button type="button" className="chip" onClick={() => void restartService()}>
              <span className="chip-ico">
                <Icon name="refresh" size={12} />
              </span>
              Restart Background Service
            </button>
          </div>
        )}
        {conn !== "connected" && !activeId ? (
          <ConnectionGate
            conn={conn}
            connDetail={connDetail}
            cliInstall={cliInstall}
            onOpenSettings={() => void rpc.call("settings.open").catch(() => undefined)}
            onStartCli={() =>
              void rpc
                .call("cli.start")
                .then(() => setNotice(null))
                .catch((e: unknown) =>
                  setNotice(
                    `Couldn't start opencode2: ${e instanceof Error ? e.message : String(e)}`,
                  ),
                )
            }
            onInstallCli={() => void installCli()}
            onOpenInstallGuide={() => void openInstallGuide()}
            onRestart={() => void restartService()}
          />
        ) : !activeId ? (
          sessionsReady ? (
            <NoSessionsState onNewSession={() => void newSession()} />
          ) : (
            <SkeletonRows className="skeleton-feed" rows={3} label="Loading sessions" />
          )
        ) : (
          <Feed
            key={activeId}
            messages={messages}
            sessionID={activeId}
            busy={busy}
            agentKind={agentKind}
            questionForms={activeForms}
            suppressQuestions={activeForms.length > 0}
            showReasoning={cfg?.ui.showReasoning ?? "collapsed"}
            shellToolCards={cfg?.ui.shellToolCards ?? "latest"}
            editToolCards={cfg?.ui.editToolCards ?? "latest"}
            fullShellOutput={cfg?.ui.fullShellOutput ?? false}
            messageStats={cfg?.ui.messageStats ?? true}
            onRetry={() => void retryLast()}
            retryPendingLast={retryPending}
            retryInfo={retryInfo}
            compacting={compacting}
            compactionText={compactionStream[activeId] ?? ""}
            queued={queuedItems}
            onQueuedOpen={() => setInboxOpen(true)}
            onUnqueue={(id) =>
              void rpc
                .call("inbox.cancel", { sessionID: activeId, inboxID: id })
                .then(() => refreshQueued())
                .catch((e: unknown) =>
                  setNotice(
                    `Couldn't remove queued message: ${e instanceof Error ? e.message : String(e)}`,
                  ),
                )
            }
            onCopyMessage={(m) => {
              const t = (m as { text?: unknown }).text;
              const parts = (m as { content?: Array<{ text?: string }> }).content;
              const md =
                typeof t === "string"
                  ? t
                  : Array.isArray(parts)
                    ? parts
                        .filter((p) => p?.text)
                        .map((p) => p.text)
                        .join("\n")
                    : "";
              void rpc.call("transcript.copy", { markdown: md }).catch(() => undefined);
            }}
            onRegenerate={() => void retryLast()}
            onEditMessage={(text) => setComposerPrefill({ text })}
            onForkAt={(messageID) => void forkAt(messageID)}
            onSpeakMessage={(text) => speakMessageText(text)}
            onAnswer={(text) =>
              void sendMessage(text).catch((e: unknown) =>
                setNotice(`Couldn't send answer: ${e instanceof Error ? e.message : String(e)}`),
              )
            }
            onOpenSubagents={(sessionID) => {
              setSubagentFocus(sessionID);
              setSubagentsOpen(true);
              void refreshSessions();
            }}
            retryNote={
              busy && retryInfo && !retryInfo.action
                ? `↻ retrying${retryInfo.attempt ? ` (attempt ${retryInfo.attempt})` : ""}…`
                : null
            }
            turnChanges={turnChanges}
            onReviewTurnChanges={reviewTurnChanges}
          />
        )}

        {drawerOpen && (
          <SessionsDrawer
            sessions={sessions}
            activeId={activeId}
            runningIds={activeRunning}
            allProjects={allProjects}
            currentDirectory={workspaceDir}
            onToggleAll={() => {
              const next = !allProjects;
              setAllProjects(next);
              void refreshSessions(next);
            }}
            onSelect={(id) => {
              selectSession(id);
              setDrawerOpen(false);
            }}
            onNew={() => void newSession()}
            onNewIn={(directory) => void newSession(directory)}
            onClose={() => setDrawerOpen(false)}
            onArchive={async (id, archived, quiet) => {
              try {
                await rpc.call("session.archive", { sessionID: id, archived });
                await refreshSessions();
                return true;
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (!quiet) {
                  setNotice(
                    archived
                      ? `Couldn't archive session: ${message}. Archiving needs OpenCode CLI 2.1 or newer.`
                      : `Couldn't restore session: ${message}`,
                  );
                }
                return false;
              }
            }}
            onDelete={async (id) => {
              let removed = true;
              await rpc.call("session.remove", { sessionID: id }).catch(() => {
                removed = false;
                setNotice(`Couldn't delete session ${id}`);
              });
              // Only deselect when the removal actually succeeded — otherwise
              // the feed flips to the empty state while the session still exists.
              if (removed && id === activeId) selectSession(undefined);
              await refreshSessions();
            }}
            onMove={async (id) => {
              const dir = await rpc.call<string | undefined>("pick.folder").catch(() => undefined);
              if (!dir) return;
              await rpc
                .call("session.move", { sessionID: id, directory: dir })
                .catch(() => undefined);
              await refreshSessions();
            }}
          />
        )}

        {managerOpen && (
          <ModelManager
            models={models}
            hidden={cfg?.models.hidden ?? []}
            favorites={cfg?.models.favorites ?? []}
            defaultKey={cfg?.models.default ?? ""}
            recents={recents}
            onClose={() => setManagerOpen(false)}
            onUpdate={(updates) => void updateSettings(updates)}
          />
        )}

        {providersOpen && (
          <ProvidersDrawer
            onClose={() => setProvidersOpen(false)}
            refreshTick={ticks.providers}
            onOpenMcp={() => setMcpOpen(true)}
          />
        )}

        {mcpOpen && (
          <McpDrawer
            onClose={() => setMcpOpen(false)}
            refreshTick={ticks.mcp}
            sessionID={activeId}
            directory={composerDirectory}
          />
        )}

        {helpOpen && <HelpDrawer entries={slashBuiltins} onClose={() => setHelpOpen(false)} />}

        {sideThreadsOpen && (
          <SideThreadsDrawer
            sessionID={activeId}
            mainSessionID={sideMainId}
            onOpen={(id, title) => {
              // Close the drawer first so a failure notice is not hidden behind
              // its overlay; opening the tab takes focus out of the sidebar.
              setSideThreadsOpen(false);
              void rpc
                .call<{ ok?: boolean; message?: string }>("panel.openSideThread", {
                  sessionID: id,
                  ...(title ? { title } : {}),
                })
                .then((res) => {
                  if (res?.ok === false) {
                    setNotice(res.message ?? "Couldn't open that side thread in a tab.");
                  }
                })
                .catch((e: unknown) =>
                  setNotice(`Couldn't open that side thread in a tab: ${errorMessage(e)}`),
                );
            }}
            onBackToMain={() => {
              if (!sideMainId) return;
              setSideThreadsOpen(false);
              void focusMainSession(sideMainId);
            }}
            onClose={() => setSideThreadsOpen(false)}
          />
        )}

        {savedPermsOpen && (
          <SavedPermissionsDrawer
            onClose={() => setSavedPermsOpen(false)}
            directory={composerDirectory}
            sessionID={activeId}
          />
        )}
        {instructionsOpen && activeId && (
          <InstructionsDrawer
            sessionId={activeId}
            refreshTick={ticks.instructions}
            onClose={() => setInstructionsOpen(false)}
          />
        )}
        {worktreesOpen && (
          <WorktreesDrawer
            refreshTick={ticks.worktree}
            onClose={() => setWorktreesOpen(false)}
            onNewSession={(directory) => newSession(directory)}
          />
        )}
        {timelineOpen && (
          <TimelineDrawer
            messages={messages}
            onJump={jumpToMessage}
            onForkAt={(id) => void forkAt(id)}
            onClose={() => setTimelineOpen(false)}
          />
        )}
        {themesOpen && (
          <ThemesDrawer
            theme={cfg?.ui.theme ?? "dark"}
            reasoning={cfg?.ui.showReasoning ?? "collapsed"}
            chatWidth={cfg?.ui.chatWidth ?? "wide"}
            textDirection={cfg?.ui.textDirection ?? "auto"}
            onSelectTheme={(id) => {
              void updateSettings([{ key: "ui.theme", value: id }]);
            }}
            onSelectReasoning={(value) => {
              void updateSettings([{ key: "ui.showReasoning", value }]);
            }}
            onSelectChatWidth={(value) => {
              void updateSettings([{ key: "ui.chatWidth", value }]);
            }}
            onSelectTextDirection={(value) => {
              void updateSettings([{ key: "ui.textDirection", value }]);
            }}
            onClose={() => setThemesOpen(false)}
          />
        )}
        {environmentOpen && activeId && (
          <EnvironmentDrawer sessionID={activeId} onClose={() => setEnvironmentOpen(false)} />
        )}
        {shellOpen && (
          <ShellDrawer
            refreshTick={ticks.shell}
            sessionID={activeId}
            directory={composerDirectory}
            onClose={() => setShellOpen(false)}
            onRunningCount={setShellRunning}
          />
        )}
        {inboxOpen && activeId && (
          <InboxDrawer
            sessionId={activeId}
            busy={busy}
            refreshTick={ticks.inbox}
            onClose={() => setInboxOpen(false)}
            onEdit={beginInboxEdit}
          />
        )}
        {usageOpen && (
          <UsageDrawer
            onClose={() => setUsageOpen(false)}
            workspaceDir={workspaceDir}
            activeId={activeId}
            messages={messages}
          />
        )}
        {companionOpen && (
          <CompanionDrawer
            onClose={() => setCompanionOpen(false)}
            onStatusChange={setCompanionRunning}
          />
        )}
      </main>

      {terminalOpen && (
        <TerminalPanel
          refreshTick={ticks.terminal}
          cwd={composerDirectory}
          onClose={() => setTerminalOpen(false)}
        />
      )}

      <Dock
        actionError={actionError}
        permissions={permissions}
        permissionMode={permissionMode}
        shortcuts={cfg?.shortcuts}
        autoAcceptedSessions={autoAcceptSessionsRef.current}
        onReplyPermission={(requestID, reply, message) =>
          void replyPermission(requestID, reply, message)
        }
        onPreviewFile={(f) =>
          void rpc
            .call("diff.previewPreApply", {
              file: f.file,
              patch: f.patch,
              additions: f.additions,
              deletions: f.deletions,
              status: f.status,
            })
            .catch((e: unknown) =>
              setNotice(`Couldn't open diff: ${e instanceof Error ? e.message : String(e)}`),
            )
        }
      />

      {activeId && goalAvailable && goal && (
        <GoalStrip goal={goal} onAction={(action) => void goalAction(action)} />
      )}
      {activeId && <TodoStrip key={activeId} todos={todos} />}

      {stripVisible && childSubs.length > 0 && (
        <div className="subagent-strip">
          <button
            type="button"
            className="subagent-summary"
            title="Open the subagent inspector"
            onClick={() => {
              setSubagentFocus(undefined);
              setSubagentsOpen(true);
            }}
          >
            <span className="chip-ico" aria-hidden>
              <Icon name="cpu" size={13} />
            </span>
            <span>Subagents</span>
            <span className="subagent-summary-count">
              {hasActiveSubagents
                ? `${activeSubagentCount} active`
                : `${childSubs.length} finished`}
            </span>
          </button>
        </div>
      )}

      <Composer
        disabled={(!activeId && sessions.length > 0) || conn !== "connected"}
        busy={busy}
        directory={composerDirectory}
        sendKey={cfg?.ui.sendKey ?? "enter"}
        catalogTick={ticks.slash}
        builtins={slashBuiltins}
        onSend={(t, files, delivery, mentions) => {
          // Surface transport/API send failures instead of swallowing them,
          // and reject so the Composer restores the draft and attachments.
          return sendMessage(t, files, delivery, mentions).catch((e: unknown) => {
            setNotice(`Send failed: ${errorMessage(e)}`);
            throw e;
          });
        }}
        onSendNext={
          !busy && firstQueuedFollowUp(queuedItems)
            ? () => sendNextQueued().catch((e: unknown) => setNotice(errorMessage(e)))
            : undefined
        }
        inboxEdit={
          inboxEdit && inboxEdit.sessionID === activeId
            ? { item: inboxEdit.item, busy: inboxEditBusy }
            : undefined
        }
        onInboxEditCancel={() => setInboxEdit(undefined)}
        onInboxEditSubmit={replaceInboxEdit}
        prefill={composerPrefill}
        status={
          <StatusStrip
            connected={conn === "connected"}
            busy={busy}
            cost={active?.cost}
            tokens={active?.tokens}
            ctxPct={ctxPct}
            ctxLimit={ctxLimit}
            onOpenUsage={() => setUsageOpen(true)}
            model={effectiveModel ? `${effectiveModel.providerID}/${effectiveModel.id}` : undefined}
            alertPct={
              cfg?.agent.autoCompactThreshold && cfg.agent.autoCompactThreshold > 0
                ? cfg.agent.autoCompactThreshold
                : 85
            }
            runningWork={backgroundable.length}
            onBackgroundWork={() => void sendToBackground()}
          />
        }
        onPrefillConsumed={() => setComposerPrefill(undefined)}
        onSendCommand={async (command, args) => {
          if (!activeId) return;
          setBusySessions((b) => ({ ...b, [activeId]: true }));
          try {
            await rpc.call("session.command", {
              sessionID: activeId,
              command,
              args,
            });
          } catch (e) {
            setBusySessions((b) => ({ ...b, [activeId]: false }));
            throw e;
          }
        }}
        onSendSkill={async (name) => {
          if (!activeId) return;
          setBusySessions((b) => ({ ...b, [activeId]: true }));
          try {
            await rpc.call("session.skill", { sessionID: activeId, name });
          } catch (e) {
            setBusySessions((b) => ({ ...b, [activeId]: false }));
            throw e;
          }
        }}
        onStop={() => void interrupt()}
        agents={agents}
        connected={conn === "connected"}
        activeAgent={activeAgent ?? pendingAgent}
        focusSignal={composerFocus}
        agentName={agents.find((a) => a.id === active?.agent)?.name}
        models={models}
        hidden={cfg?.models.hidden ?? []}
        favorites={cfg?.models.favorites ?? []}
        defaultKey={cfg?.models.default ?? ""}
        recents={recents}
        activeModel={effectiveModel}
        permissionMode={permissionMode}
        sessionAutoAccepted={sessionAutoAccepted}
        onPickPermissionMode={(mode) =>
          void updateSettings([{ key: "permissions.mode", value: mode }])
        }
        onPickModel={async (m) => {
          const key = modelKey(m);
          setRecents((r) => [key, ...r.filter((k) => k !== key)].slice(0, 5));
          setLastUsedModel({ id: m.id, providerID: m.providerID });
          void rpc
            .call("ui.lastModel.set", { id: m.id, providerID: m.providerID })
            .catch(() => undefined);
          if (activeId) {
            const prevModel = active?.model;
            setSessions((prev) =>
              prev.map((s) =>
                s.id === activeId
                  ? ({
                      ...s,
                      model: { id: m.id, providerID: m.providerID },
                    } as SessionSummary)
                  : s,
              ),
            );
            try {
              await rpc.call("model.switch", { sessionID: activeId, model: m });
            } catch {
              // Roll back the optimistic selector update on failure.
              if (prevModel)
                setSessions((prev) =>
                  prev.map((s) =>
                    s.id === activeId ? ({ ...s, model: prevModel } as SessionSummary) : s,
                  ),
                );
            }
          }
          void refreshSessions();
        }}
        onPickVariant={async (variant) => {
          const am = effectiveModel;
          if (am) {
            setLastUsedModel({ id: am.id, providerID: am.providerID });
            void rpc
              .call("ui.lastModel.set", {
                id: am.id,
                providerID: am.providerID,
              })
              .catch(() => undefined);
          }
          if (activeId && am) {
            const nextModel = variant
              ? { id: am.id, providerID: am.providerID, variant }
              : { id: am.id, providerID: am.providerID };
            setSessions((prev) =>
              prev.map((s) =>
                s.id === activeId ? ({ ...s, model: nextModel } as SessionSummary) : s,
              ),
            );
            await rpc
              .call("model.switch", {
                sessionID: activeId,
                model: { id: am.id, providerID: am.providerID, variant },
              })
              .catch(() => undefined);
          }
          void refreshSessions();
        }}
        onPickAgent={switchToAgent}
        onToggleFavorite={(key) =>
          void updateSettings([
            {
              key: "models.favorites",
              value: toggleInList(cfg?.models.favorites ?? [], key),
            },
          ])
        }
        onOpenManager={() => setManagerOpen(true)}
      />

      {artifactsOpen && (
        <ArtifactsDrawer
          directory={composerDirectory}
          refreshTick={ticks.artifacts}
          onClose={() => setArtifactsOpen(false)}
        />
      )}
      {assetsOpen && (
        <AssetsDrawer
          sessionID={activeId}
          refreshTick={ticks.assets}
          onClose={() => setAssetsOpen(false)}
        />
      )}
      {speechOpen && <SpeechDrawer sessionID={activeId} onClose={() => setSpeechOpen(false)} />}
      {schedulesOpen && (
        <SchedulesDrawer sessionID={activeId} onClose={() => setSchedulesOpen(false)} />
      )}
      {skillsOpen && (
        <SkillsDrawer directory={composerDirectory} onClose={() => setSkillsOpen(false)} />
      )}
      {plansOpen && (
        <PlansDrawer
          canRun={!!activeId && conn === "connected"}
          onClose={() => setPlansOpen(false)}
          onRunPrompt={(text) => {
            // Route through the normal composer send path (steer while busy).
            void sendMessage(text, undefined, busy ? "steer" : undefined).catch((e: unknown) =>
              setNotice(`Send failed: ${errorMessage(e)}`),
            );
          }}
        />
      )}

      {subagentsOpen && (
        <SubagentsDrawer
          subagents={childSubs}
          initialId={subagentFocus ?? firstSubagentId}
          showReasoning={cfg?.ui.showReasoning ?? "collapsed"}
          onClose={() => {
            setSubagentFocus(undefined);
            setSubagentsOpen(false);
          }}
          agents={agents.map((a) => ({ id: a.id, name: a.name }))}
          parentID={activeId}
          onLaunched={(id) => void selectSession(id)}
        />
      )}
    </div>
  );
}
function mostRecentSession(list: SessionSummary[]): SessionSummary | undefined {
  return [...list].sort((a, b) => b.time.updated - a.time.updated)[0];
}

/** Render the visible conversation as markdown for clipboard export. */
function buildTranscript(messages: AnyMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (isUser(m)) {
      lines.push(`## 🧑 Prompt\n\n${m.text}\n`);
    } else if (isAssistant(m)) {
      lines.push(`## 🤖 ${m.agent}${m.model ? ` (${m.model.providerID}/${m.model.id})` : ""}\n`);
      for (const part of m.content ?? []) {
        if (part.type === "text") lines.push(`${part.text}\n`);
        if (part.type === "reasoning") lines.push(`> _thinking:_ ${truncate(part.text, 400)}\n`);
      }
      if (m.cost !== undefined)
        lines.push(
          `_cost: ${formatCost(m.cost)} · ${formatTokens(m.tokens?.input)} in / ${formatTokens(m.tokens?.output)} out_\n`,
        );
    }
  }
  return lines.join("\n");
}
