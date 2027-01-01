/**
 * Single shared contract for host <-> webview messages.
 * Both tsconfigs include this file; keep it dependency-free.
 */

// ---- resolved configuration ------------------------------------------------

export type Density = "compact" | "comfortable";
/**
 * How wide the conversation column is allowed to get.
 *
 * A fixed measure is a reading decision (long lines are harder to read) but a
 * fixed 780px in a full-screen editor tab leaves most of a wide window empty, so
 * the choice is the user's rather than ours: `comfortable` keeps a book-like
 * measure, `wide` fills a laptop window, and `full` uses everything.
 */
export type ChatWidth = "comfortable" | "wide" | "full";
/**
 * How one family of tool cards opens. Three choices because "always collapsed"
 * and "always expanded" are both wrong for somebody: `latest` opens the turn you
 * just ran and leaves the history shut, which is the default.
 */
export const TOOL_CARD_MODES = ["collapsed", "expanded", "latest"] as const;
export type ToolCardMode = (typeof TOOL_CARD_MODES)[number];
/**
 * Built-in theme ids: our two first-party themes plus OpenCode-flavored
 * presets (canonical published palettes). Selected via `opencode2.ui.theme`
 * and applied as `[data-theme="<id>"]`.
 */
export const THEME_IDS = ["dark", "light", "tokyonight", "gruvbox", "nord", "catppuccin"] as const;
export type ThemeName = (typeof THEME_IDS)[number];
export type ShowReasoning = "hide" | "collapsed" | "expanded";
export type SendKey = "enter" | "ctrlEnter";
/**
 * Base direction for message text. `auto` is the default and the only one that
 * needs no knowledge of the content: the browser takes the first strong
 * character of each paragraph (a Latin start stays left, a Persian, Arabic or
 * Hebrew start goes right). `rtl` and `ltr` pin it, because that heuristic is
 * per paragraph and not language detection: a Persian message that opens with a
 * path, a command or a URL is detected as LTR. Code, paths, diffs and shell
 * output stay LTR in all three modes.
 */
export const TEXT_DIRECTIONS = ["auto", "rtl", "ltr"] as const;
export type TextDirection = (typeof TEXT_DIRECTIONS)[number];
export type PermissionMode = "askFirst" | "autoAllow";

/**
 * Built-in panel shortcuts, as chord strings (`opencode2.shortcuts.*`).
 *
 * Panel chords are handled inside the webview because contributed
 * keybindings scoped to the sidebar do not reliably fire there (measured
 * 2026-11-30), and a webview key handler is not rebindable in VS Code's
 * Keyboard Shortcuts editor. So the chords are settings instead: each entry
 * below is the default for one `opencode2.shortcuts.<id>` string setting,
 * `ctrl` means Ctrl-or-Cmd, and an empty/`none`/`off` value disables that
 * shortcut. Global commands (`opencode2.focus` etc.) keep real contributed
 * keybindings and are rebound in the Keyboard Shortcuts editor as usual.
 */
export const BUILTIN_SHORTCUTS = {
  sessionSwitcher: "ctrl+k",
  newSession: "ctrl+m",
  cycleAgentNext: "ctrl+.",
  cycleAgentPrev: "ctrl+shift+.",
  focusComposer: "ctrl+/",
  dockAllow: "enter",
  dockAlways: "a",
  dockDeny: "d",
} as const;
export type ShortcutID = keyof typeof BUILTIN_SHORTCUTS;
export type ShortcutPrefs = Record<ShortcutID, string | null>;

export interface InboxMention {
  start: number;
  end: number;
  text: string;
}

export interface InboxFileInput {
  uri: string;
  name?: string;
  mime?: string;
  description?: string;
  mention?: InboxMention;
}

export interface InboxReplaceInput {
  sessionID: string;
  originalID: string;
  replacementID: string;
  text: string;
  files: InboxFileInput[];
  agents?: Array<{ name: string; mention?: InboxMention }>;
  skills?: Array<{ id: string; mention?: InboxMention }>;
  metadata?: Record<string, unknown>;
  delivery: "steer" | "queue";
}

export type InboxReplaceResult =
  | { ok: true; replacementID: string; delivery: "steer" | "queue" }
  | {
      ok: false;
      reason:
        | "admission-failed"
        | "edit-failed"
        | "original-missing"
        | "delivery-pending"
        | "rollback-uncertain";
      message: string;
      originalID: string;
      replacementID: string;
    };

export interface ModelPrefs {
  /** `"providerID/modelID"` keys hidden from the picker. */
  hidden: string[];
  /** Starred keys, pinned to the picker top. */
  favorites: string[];
  /** `"providerID/modelID"` applied to new sessions; empty = server default. */
  default: string;
}

export interface UiPrefs {
  density: Density;
  theme: ThemeName;
  /** Widest the transcript column may get; the composer shares the measure. */
  chatWidth: ChatWidth;
  /** Base direction for message text and the composer (see `TextDirection`). */
  textDirection: TextDirection;
  accentTint?: string;
  sounds: boolean;
  showReasoning: ShowReasoning;
  /** How shell tool cards open: collapsed, expanded, or only in the newest turn. */
  shellToolCards: ToolCardMode;
  /** Same three choices for edit/diff tool cards. */
  editToolCards: ToolCardMode;
  fullShellOutput: boolean;
  messageStats: boolean;
  sendKey: SendKey;
}

export interface ResolvedConfig {
  ui: UiPrefs;
  models: ModelPrefs;
  /** Panel chords (`opencode2.shortcuts.*`), parsed; `null` is disabled. */
  shortcuts: ShortcutPrefs;
  permissions: { mode: PermissionMode };
  /** Auto-compact threshold percent (0 = disabled) — drives the context-meter alert. */
  agent: { autoCompactThreshold: number };
  /** CLI currency: whether a newer release installs itself without asking. */
  cli: { autoUpdate: boolean };
  /**
   * The optional voice feature: whether to offer it at all (off by default), and
   * the model to use (empty means the first the daemon's broker accepts). The UI
   * shows nothing when `enabled` is false, so this never becomes an unexplained
   * control.
   */
  voice: { enabled: boolean; model: string };
  /**
   * Workspace folder resolved at webview creation time. The panel passes this
   * so it scopes identically to the sidebar even when no text editor is
   * focused (multi-root workspaces). The sidebar leaves it undefined and
   * resolves on connect via the `workspace.directory` RPC.
   */
  workspaceDir?: string;
}

/**
 * What the host knows about the installed OpenCode CLI, pushed to the UI so the
 * header can show an update affordance instead of only a toast.
 */
export interface CliUpdateState {
  /** Version the resolved binary reported, when one was found. */
  installed?: string;
  /** Newest published version, when the registry answered. */
  latest?: string;
  /** `latest` is newer than `installed`. */
  updateAvailable: boolean;
  /** Epoch ms of the last completed check. */
  checkedAt?: number;
  /**
   * Why there is no usable CLI: none found, one older than the supported
   * major, or no answer from the release channel.
   */
  problem?: "no-cli" | "unsupported" | "unknown";
  /** Ordered install commands a fresh install would try, most likely first. */
  installCommands?: string[];
  /** A fresh install is running right now. */
  installing?: boolean;
  /** An update is running right now. */
  updating?: boolean;
  /** Short human line about the last update attempt. */
  result?: string;
  /**
   * Tone for `result`: "ok" for a finished update, "error" for a refusal or a
   * failure. The webview renders a green notice bar for "ok" and the default
   * (red) bar otherwise.
   */
  resultTone?: "ok" | "error";
}

/** The three OpenCode Go windows, in the order the drawer renders them. */
export type GoUsageWindowID = "rolling" | "weekly" | "monthly";

/** One OpenCode Go usage window, as `GET /zen/go/v1/usage` reports it. */
export interface GoUsageWindow {
  /** Percent USED, 0-100, the same figure the OpenCode dashboard shows. */
  percent: number;
  /** Epoch ms when this window resets, when the server sent one. */
  resetsAt?: number;
  /** Server-reported window health; anything but "ok" means "not usable". */
  status?: string;
}

/** Only the windows the server actually sent; a missing one renders as unavailable. */
export type GoUsageWindows = Partial<Record<GoUsageWindowID, GoUsageWindow>>;

/** Why a Go usage read failed. Never carries the key. */
export type GoUsageErrorKind = "unauthorized" | "forbidden" | "unreachable" | "malformed";

/**
 * OpenCode Go subscription state for the usage drawer.
 *
 * From 2.2.0 the daemon answers `GET /api/experimental/usage/limits` with the
 * same three meters, and that is read first so no credential leaves the daemon;
 * an older daemon answers 404 and the numbers come from OpenCode's own endpoint,
 * read in the extension host with the key the CLI stores. `kind:
 * "none"` means this machine has no Go key at all, and the drawer renders
 * nothing in that case - the section is only for people on a Go plan.
 */
export interface GoUsageState {
  kind: "none" | "ok" | "error";
  /** Present for "ok", and for "error" when the last good read is being kept. */
  windows?: GoUsageWindows;
  errorKind?: GoUsageErrorKind;
  /** Human line, key-free. */
  error?: string;
  /** Epoch ms of the read `windows` came from. */
  checkedAt?: number;
  /** True when `windows` are the last good values, kept because this read failed. */
  stale?: boolean;
}

/** Settings keys the webview may mutate through `settings.update`. */
export const SETTING_KEYS = [
  "models.hidden",
  "models.favorites",
  "models.default",
  "ui.density",
  "ui.theme",
  "ui.chatWidth",
  "ui.textDirection",
  "ui.sounds",
  "ui.showReasoning",
  "ui.shellToolCards",
  "ui.editToolCards",
  "ui.fullShellOutput",
  "ui.messageStats",
  "composer.sendKey",
  "permissions.mode",
  "cli.autoUpdate",
  "shortcuts.sessionSwitcher",
  "shortcuts.newSession",
  "shortcuts.cycleAgentNext",
  "shortcuts.cycleAgentPrev",
  "shortcuts.focusComposer",
  "shortcuts.dockAllow",
  "shortcuts.dockAlways",
  "shortcuts.dockDeny",
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export function isSettingKey(value: string): value is SettingKey {
  return (SETTING_KEYS as readonly string[]).includes(value);
}

export function isToolCardMode(value: unknown): value is ToolCardMode {
  return typeof value === "string" && (TOOL_CARD_MODES as readonly string[]).includes(value);
}

/** Host -> Webview */
export type InboundMessage =
  | { type: "ready"; config: ResolvedConfig }
  | {
      type: "connection";
      state: "connected" | "connecting" | "error";
      detail?: string;
      /** Last session the user had open — restored on reconnect. */
      lastSession?: string;
    }
  | { type: "resync" }
  | { type: "event"; event: unknown }
  | { type: "selectSession"; id: string }
  /**
   * Stage a composed prompt in the composer. Host-initiated: the message "edit"
   * action and the builtins stage theirs inside the webview, but the editor
   * context menu has to send its result across the bridge. `autoSend` asks the
   * composer to send it instead of waiting for the user.
   */
  | {
      type: "prefill";
      /** Draft text to append; absent when only files are staged. */
      text?: string;
      /** Files to stage (for example an editor selection range). */
      files?: Array<{ uri: string; name?: string }>;
      autoSend?: boolean;
    }
  /**
   * One spoken request from a voice call, already in the canonical delegation
   * format (`src/voiceDelegation.ts`). Sent into the active session through the
   * webview's own prompt path, deliberately without touching the composer: the
   * call is a second input surface, so a draft being typed must survive a
   * spoken request, and a spoken request must not carry that draft along with
   * it. Upstream's clients do the same (the call sends a prompt, the composer is
   * not involved).
   */
  | { type: "voiceDelegation"; text: string }
  | { type: "form"; form: WireForm }
  | { type: "cliUpdate"; state: CliUpdateState }
  /**
   * Open one drawer in the panel. Palette entry points use this so a command
   * lands on the surface that answers it instead of describing it. The id is
   * narrowed against `DRAWER_IDS` in the webview.
   */
  | { type: "openDrawer"; id: string }
  /**
   * Move the active session to another primary agent - the TUI's Tab. The host
   * contributes the keybinding (so it is rebindable and listed in Keyboard
   * Shortcuts), but the agent list lives in the webview, so the intent crosses
   * the bridge and the panel decides which agent is next. `step` is 1 for the
   * next agent and -1 for the previous one.
   */
  | { type: "cycleAgent"; step?: 1 | -1 }
  /**
   * Put the caret in the composer without sending anything. Host-initiated for
   * the same reason as `cycleAgent`: a contributed keybinding is rebindable, a
   * webview key handler is not.
   */
  | { type: "focusComposer" }
  /**
   * Open the session switcher drawer. Host-initiated for the same reason as
   * `cycleAgent`: the command is contributed (so users can bind it in the
   * Keyboard Shortcuts editor), but the drawer state lives in the webview.
   */
  | { type: "openSessions" }
  | { type: "ptyData"; ptyID: string; data: string }
  | { type: "ptyExit"; ptyID: string; code?: number }
  | { type: "error"; message: string };

/**
 * One visibility condition (V2 `Form.When`). Every condition on a field must
 * hold for it to be active. Against a multiselect answer, `eq` means "selection
 * includes value" and `neq` means "does not include"; an unanswered referenced
 * field makes the condition false for both operators.
 */
export interface WireFormWhen {
  key: string;
  op: "eq" | "neq";
  value: string | number | boolean;
}

/** One selectable option (V2 `Form.Option`). */
export interface WireFormOption {
  label?: string;
  description?: string;
  value?: string | number | boolean;
}

/**
 * Dependency-free shape of an agent form request (mirrors V2 `FormInfo`).
 * Fields are kept loose (`WireFormField`) because the server union is wide;
 * the webview renders what it knows and ignores the rest.
 */
export interface WireFormField {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  /** `string` | `number` | `integer` | `boolean` | `multiselect` | `external`. */
  type?: string;
  options?: WireFormOption[];
  /** Answers are `string | number | boolean | string[]` (V2 `Form.Value`). */
  default?: string | number | boolean | string[];
  placeholder?: string;
  /** multiselect: minimum selections (required defaults to 1 when absent). */
  minItems?: number;
  /** multiselect: maximum selections. */
  maxItems?: number;
  /** `string`: allow free-form text alongside options (server default true). */
  custom?: boolean;
  /** number/integer bounds. */
  minimum?: number;
  maximum?: number;
  /** `string` format hint (`email` | `uri` | `date` | `date-time`). */
  format?: string;
  /** `string` length bounds. */
  minLength?: number;
  maxLength?: number;
  /** `string` validation pattern (ECMA regex source). */
  pattern?: string;
  /** `external`: link target; contributes no answer. */
  url?: string;
  when?: WireFormWhen[];
}
export interface WireForm {
  id: string;
  sessionID: string;
  title: string;
  fields: WireFormField[];
}

/** Finite number or undefined — form numerics are always real numbers. */
function formNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Scalar `Form.Value` member or undefined (arrays handled by `toFormDefault`). */
function formPrimitive(value: unknown): string | number | boolean | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

/** Typed default: a scalar or a `string[]` (multiselect). */
function toFormDefault(value: unknown): string | number | boolean | string[] | undefined {
  const scalar = formPrimitive(value);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value as string[];
  }
  return undefined;
}

/** `Form.When[]` — malformed rows and unknown operators are dropped. */
function toFormWhens(raw: unknown): WireFormWhen[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WireFormWhen[] = [];
  for (const el of raw) {
    if (typeof el !== "object" || el === null) continue;
    const w = el as Record<string, unknown>;
    const key = typeof w.key === "string" ? w.key : "";
    const op = w.op === "eq" || w.op === "neq" ? w.op : undefined;
    const value = formPrimitive(w.value);
    if (!key || !op || value === undefined) continue;
    out.push({ key, op, value });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Normalize a V2 FormInfo-ish object into our dependency-free WireForm. Shared
 * by the host (`sidebarProvider.toWireForm`, on `form.created`) and the webview
 * (`forms.pending`) so the two paths can never drift. Unknown field kinds are
 * passed through with their key/title so the UI can render a text input.
 */
export function toWireForm(raw: unknown): WireForm | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id : "";
  const sessionID = typeof rec.sessionID === "string" ? rec.sessionID : "";
  const title = typeof rec.title === "string" ? rec.title : "Agent input";
  const fieldsRaw = Array.isArray(rec.fields) ? rec.fields : [];
  const fields: WireFormField[] = [];
  for (const f of fieldsRaw) {
    if (typeof f !== "object" || f === null) continue;
    const fr = f as Record<string, unknown>;
    const key = typeof fr.key === "string" ? fr.key : "";
    if (!key) continue;
    const options = Array.isArray(fr.options)
      ? fr.options
          .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null)
          .map((o) => ({
            label: typeof o.label === "string" ? o.label : String(o.value ?? ""),
            description: typeof o.description === "string" ? o.description : undefined,
            value: formPrimitive(o.value),
          }))
      : undefined;
    fields.push({
      key,
      title: typeof fr.title === "string" ? fr.title : key,
      description: typeof fr.description === "string" ? fr.description : undefined,
      required: fr.required === true,
      type: typeof fr.type === "string" ? fr.type : "string",
      options,
      default: toFormDefault(fr.default),
      placeholder: typeof fr.placeholder === "string" ? fr.placeholder : undefined,
      minItems: formNum(fr.minItems),
      maxItems: formNum(fr.maxItems),
      custom: typeof fr.custom === "boolean" ? fr.custom : undefined,
      minimum: formNum(fr.minimum),
      maximum: formNum(fr.maximum),
      format: typeof fr.format === "string" ? fr.format : undefined,
      minLength: formNum(fr.minLength),
      maxLength: formNum(fr.maxLength),
      pattern: typeof fr.pattern === "string" ? fr.pattern : undefined,
      url: typeof fr.url === "string" ? fr.url : undefined,
      when: toFormWhens(fr.when),
    });
  }
  return { id, sessionID, title, fields };
}

export interface RpcRequest {
  type: "rpc";
  /** monotonic per-webview id */
  id: number;
  method: RpcMethod;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  type: "rpcResult";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Webview -> Host */
export type OutboundMessage =
  | RpcRequest
  | { type: "hello" }
  /** Keystrokes for a live terminal; high frequency, so not an RPC. */
  | { type: "ptyInput"; ptyID: string; data: string };

/**
 * Every host capability exposed to the webview. Params are validated on the
 * host side (rpc.ts) — the wire is a trust boundary.
 */
export type RpcMethod =
  // sessions
  | "session.list"
  | "session.search"
  | "session.create"
  | "session.remove"
  | "session.archive"
  | "session.rename"
  | "session.permissions"
  | "session.permissions.set"
  | "session.fork"
  | "sessions.active"
  | "session.view"
  | "session.stats"
  // conversation
  | "messages.list"
  | "prompt.send"
  | "prompt.interrupt"
  | "session.background"
  | "session.compact"
  | "btw.ask"
  // editor-tab surfaces: side questions and side threads open as full VS Code tabs
  | "btw.open"
  | "side.open"
  | "panel.openSideThread"
  | "panel.focusMain"
  // side threads (OpenCode 2.7.0, `side_threads` flag): persistent follow-ups
  | "side.list"
  | "side.metadata"
  // goal plugin state (2.7 `opencode.goal/get`)
  | "goal.get"
  // pickers
  | "models.list"
  | "models.default"
  | "agents.list"
  | "model.switch"
  | "agent.switch"
  // permissions
  | "permissions.pending"
  | "permission.reply"
  // commands & skills
  | "commands.list"
  | "skills.list"
  | "session.command"
  | "session.skill"
  // forms
  | "forms.pending"
  | "form.reply"
  | "form.cancel"
  // CLI currency
  | "cli.update"
  // OpenCode Go subscription usage (account-wide, read from opencode.ai)
  | "usage.go"
  // session parity
  | "session.export"
  | "session.import"
  | "session.move"
  /** Create a child session and start it with a prompt (subagent launch). */
  | "subagent.launch"
  | "session.revert.stage"
  | "session.revert.clear"
  | "session.revert.commit"
  | "inbox.list"
  | "inbox.cancel"
  | "inbox.steer"
  | "inbox.queue"
  | "inbox.replace"
  // instructions
  | "instructions.list"
  | "instructions.put"
  | "instructions.remove"
  // saved permissions
  | "permissions.saved"
  | "permissions.saved.remove"
  | "permissions.saved.update"
  // policy explainer (read-only, no write route exists in this client)
  | "permissions.policies"
  // provider connect
  | "integration.connectKey"
  | "integration.connectExternal"
  | "integration.oauthConnect"
  | "integration.oauthStatus"
  // credentials
  | "credentials.removeLabeled"
  | "credentials.list"
  | "credentials.activate"
  | "credentials.update"
  | "credentials.remove"
  | "credentials.create"
  // environment surfaces
  | "plugins.list"
  | "plugins.check"
  | "plugins.update"
  /** Open the opencode config document in a VS Code editor (authoring surface). */
  | "config.open"
  | "websearch.providers"
  | "websearch.query"
  // session environment
  | "session.environment"
  | "session.shell"
  // shells (location-scoped command runner)
  | "shell.list"
  | "shell.get"
  | "shell.create"
  | "shell.output"
  | "shell.remove"
  // terminal (pty)
  | "pty.list"
  | "pty.create"
  | "pty.remove"
  | "pty.resize"
  | "pty.connect"
  | "pty.disconnect"
  // diagnostics
  | "debug.locations"
  | "debug.evictLocation"
  | "migration.status"
  // vcs & worktrees
  | "vcs.info"
  | "vcs.status"
  | "vcs.init"
  | "vcs.branches"
  | "worktree.list"
  | "worktree.create"
  | "worktree.remove"
  | "worktree.refresh"
  | "project.update"
  // providers & mcp
  | "providers.list"
  | "providers.authCli"
  | "providers.settings"
  | "providers.saveSettings"
  | "providers.connectCommand"
  | "jobs.list"
  | "jobs.cancel"
  | "schedules.list"
  | "schedules.create"
  | "schedules.set"
  | "schedules.remove"
  | "schedules.run"
  | "schedules.update"
  // session context usage (2.4.6, raw; no method in the locked client)
  | "session.context"
  // one skill file by relative path (2.4.2, raw)
  | "skills.file"
  // top-level daemon compaction config (no write route; global file merge)
  | "config.compaction"
  | "config.compaction.set"
  | "artifacts.list"
  | "artifacts.preview"
  | "artifacts.openExternal"
  | "assets.list"
  | "assets.open"
  | "mcp.list"
  | "mcp.add"
  | "mcp.serverConfig"
  | "mcp.remove"
  | "mcp.connect"
  | "mcp.disconnect"
  | "mcp.resources"
  | "mcp.resource.read"
  | "mcp.app.call"
  | "mcp.codemode"
  // misc
  | "files.find"
  | "files.pickFolder"
  | "references.list"
  | "service.restart"
  /**
   * Stop the service this extension owns and spawn the CLI now on disk.
   * `service.restart` only drops the client and reattaches to the healthy
   * daemon, which is why a freshly installed build never took effect from the
   * menu. Answers `{ restarted, detail? }`.
   */
  | "service.restartDaemon"
  /** Reload server config in place (location.reload) without a daemon restart. */
  | "location.reload"
  | "cli.start"
  | "cli.install"
  | "plan.read"
  | "plan.save"
  | "file.read"
  | "transcript.copy"
  /**
   * The text selected in the webview right now, so the transcript's own
   * context-menu Copy can write it without the webview doing the clipboard
   * write itself. Empty string when nothing is selected. Answers nothing.
   */
  | "ui.selection"
  | "ui.activeSession"
  | "ui.autoAcceptSessions"
  | "ui.lastModel"
  | "ui.lastModel.set"
  /** Absolute paths the current turn wrote to, for the Explorer badges. */
  | "ui.agentFiles"
  | "settings.update"
  | "settings.open"
  | "url.open"
  | "workspace.directory"
  | "project.current"
  | "dialog.saveText"
  | "dialog.openText"
  | "pick.folder"
  | "file.open"
  | "diff.open"
  | "diff.reviewRange"
  | "diff.previewPreApply"
  | "image.save"
  | "attachment.preview"
  // companion server (extension-owned)
  | "companion.status"
  | "companion.pair"
  | "companion.update"
  | "companion.devices"
  | "companion.revokeDevice"
  | "companion.restart" // mobile app release reminder (extension-owned, host-persisted)
  | "companion.autostart" // start-at-login (action: retry or remove)
  | "mobile.remind.get"
  | "mobile.remind.set"
  // optional voice sessions (off by default, page runs in a browser)
  | "voice.open"
  // stop watching a voice/dictation page (e.g. a dead tab)
  | "voice.cancel"
  // speech/transcription (2.6.0)
  | "speech.catalog"
  | "speech.speak"
  | "speech.dictate";

/**
 * What `voice.open` answers. Never carries the page URL or its token: both are
 * one-time credentials, and the webview is not a place for either. A refusal is
 * always explained, because every refusal here is something the user can fix
 * (turn the feature on, store a provider key, start the companion).
 */
export type VoiceOpenResult =
  { kind: "ok"; model: string } | { kind: "unavailable"; reason: string };

/** What `speech.dictate` answers: opened in the browser, or why it could not. */
export type SpeechDictateResult = { kind: "ok" } | { kind: "unavailable"; reason: string };

/** Additive health fields the phone tolerates; see AGENTS.md V2 rules. */
export interface CompanionDialAddress {
  url: string;
  address: string;
  /** Interface name ("WiFi", "Tailscale", ...) or "loopback". */
  label: string;
  /** `tunnel` marks the optional public `@opentunnel` hostname. */
  kind?: "local" | "tunnel";
}

/** Outcome of the most recent login-time launch attempt. */
export interface AutostartAttempt {
  at: number;
  ok: boolean;
  /** `disabled` is the expected "do nothing" outcome, not a fault. */
  reason?: "disabled" | "no-payload" | "bundle-missing" | "spawn-failed";
  detail?: string;
}

/** Effective start-at-login state (never the raw setting). */
export type AutostartState = "on" | "off" | "broken" | "unavailable";

export interface AutostartStatus {
  state: AutostartState;
  /** Artifacts exist, so "Remove" is meaningful. */
  installed: boolean;
  /** Plain-language reason for `broken` / `unavailable`. */
  reason?: string;
  lastAttempt?: AutostartAttempt;
  /** Why the login item cannot exist (companion switched off) — `off` only. */
  blockedBy?: string;
}

/** Actions the UI may offer — derived host-side so nothing meaningless shows. */
export type AutostartAction = "on" | "off" | "retry" | "remove";

/** What the drawer renders: the host formats the sentence (single wording). */
export interface CompanionAutostartInfo extends AutostartStatus {
  label: string;
  actions: AutostartAction[];
}

/** Detached-host reconciliation state, surfaced in the companion drawer. */
export interface CompanionHostStatus {
  /** True when a companion answers on the configured port. */
  running: boolean;
  /** True when this window owns the detached background process. */
  owned: boolean;
  /** True when another window/process serves the port. */
  external: boolean;
  /** True when the companion is configured to outlive VS Code. */
  /** True when a detached host (not an in-process listener) serves the port. */
  detached?: boolean;
  /** True when an in-process listener serves the port — no tray icon. */
  inProcess?: boolean;
  /** True when that in-process listener belongs to this window. */
  selfInProcess?: boolean;
  /**
   * HTTP status of the health probe: `undefined` when nothing answered, `401`
   * when the gate rejected us, `404` on a build without the route.
   */
  healthStatus?: number;
  /**
   * True when something serves the port that this window cannot name (a 401,
   * a 404, or an answer with no build version). The drawer says this instead of
   * claiming "another window", which asserted knowledge the probe never had.
   */
  ownerUnidentified?: boolean;
  /** Pid this profile's runtime file records for the port, when it is alive. */
  recordedPid?: number;
  /** Whether the background host has a tray icon (`false`: no tray on this desktop). */
  tray?: boolean;
  /** Why a stop or a spawn could not happen, when that is the honest answer. */
  blockedBy?: string;
  /** Outcome of the most recent stop attempt (absent when none was made). */
  lastStop?: { stopped: boolean; detail: string };
  /** Build answering on the port (undefined while starting or on old hosts). */
  hostVersion?: string;
  /** Configured bind address that is not on this machine yet (mesh/VPN down). */
  waitingFor?: string;
  global: boolean;
  pid?: number;
  startedAt?: number;
  /** Raw configured bind address — the source of truth. */
  bind: string;
  port: number;
  /** Phone-dialable URLs (`0.0.0.0` expanded; concrete binds verbatim). */
  dialUrls: CompanionDialAddress[];
  dialReachable: boolean;
  /** Additive: the public tunnel's live state (the setting mirror is `tunnel`). */
  tunnelState?: { state: string; url?: string; error?: string };
  /** Start-at-login item: effective state + the actions that apply to it. */
  autostart?: CompanionAutostartInfo;
  /** Mirror of `server.startAtLogin`: the checkbox state the drawer shows. */
  startAtLogin?: boolean;
}

/**
 * Single flip point for the Android companion release.
 * While the closed beta runs, `betaUrl` points at the joining instructions
 * (drawer chip + header pill). When the Play listing goes live, set
 * `status: "live"`, fill `storeUrl` and drop `betaUrl`; the beta UI then
 * disappears on its own. Both host (toast) and webview (hero CTA) read this
 * — no network check.
 */
export const MOBILE_APP_RELEASE: {
  status: "soon" | "live";
  storeUrl?: string;
  betaUrl?: string;
} = {
  status: "soon",
  betaUrl: "https://mrakulis.github.io/oc2-companion-beta/",
};

/** Host-persisted opt-in state for the mobile release reminder. */
export interface MobileRemindState {
  remind: boolean;
  notified: boolean;
  appLive: boolean;
  storeUrl?: string;
}

/** Pure gate for the one-time release toast (unit-tested, no I/O). */
export function shouldNotifyMobileRelease(state: MobileRemindState): boolean {
  return state.appLive && state.remind && !state.notified;
}

/** One per-tool usage row (present only when the server reports detail mode). */
export interface SessionStatsToolRow {
  name: string;
  calls: number;
  succeeded: number;
  failed: number;
  unfinished: number;
}

/** Normalized token totals (server `TokenUsageInfo` with cache flattened). */
export interface SessionStatsTokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Normalized `session.stats` payload — aggregated across ALL projects.
 * Shape verified live (scripts/stats-probe.mjs): the server answers the bare
 * call with tools.mode "summary"; per-tool detail rows render only if the
 * server default changes — the adapter normalizes them either way.
 * Date-bounded calls include `range` (echoed from `from`/`to` + `timezone`).
 */
export interface SessionStats {
  sessions: number;
  subagents: number;
  prompts: number;
  steps: number;
  cost: number;
  activeDays: number;
  streak: number;
  tokens: SessionStatsTokenTotals;
  tools:
    | { mode: "none" }
    | {
        mode: "summary";
        totals: {
          calls: number;
          succeeded: number;
          failed: number;
          unfinished: number;
        };
      }
    | {
        mode: "detail";
        totals: {
          calls: number;
          succeeded: number;
          failed: number;
          unfinished: number;
        };
        usage: SessionStatsToolRow[];
      };
  activity: Array<{ date: string; steps: number }>;
  models: Array<{
    model: string;
    steps: number;
    cost: number;
    tokens: SessionStatsTokenTotals;
  }>;
  /** Server-echoed range for date-bounded queries; absent for `All time`. */
  range?: { from?: number; to?: number };
}

/** Working-tree change summary for the header branch chip badge. */
export interface VcsStatusSummary {
  files: number;
  added: number;
  removed: number;
}

/**
 * One per-file row of `vcs.status`. `status` and the counts come straight from
 * the server; the changes editor is built from the file + its HEAD revision,
 * so no patch text is involved (see src/workingDiffPlan.ts).
 */
export interface VcsFileChange {
  file: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the shape of a host-to-webview message before the webview acts on
 * it. Known message types check their required fields; an unknown future type
 * still passes the type tag so older webviews ignore it rather than crash.
 */
export function isInbound(value: unknown): value is InboundMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  const optionalString = (v: unknown): boolean => v === undefined || typeof v === "string";
  switch (value.type) {
    case "ready":
      return isRecord(value.config);
    case "connection":
      return (
        (value.state === "connected" || value.state === "connecting" || value.state === "error") &&
        optionalString(value.detail) &&
        optionalString(value.lastSession)
      );
    case "resync":
    case "focusComposer":
    case "openSessions":
      return true;
    case "event":
      return "event" in value;
    case "selectSession":
      return typeof value.id === "string";
    case "prefill":
      return (
        optionalString(value.text) &&
        (value.files === undefined ||
          (Array.isArray(value.files) &&
            value.files.every(
              (f) => isRecord(f) && typeof f.uri === "string" && optionalString(f.name),
            ))) &&
        (value.autoSend === undefined || typeof value.autoSend === "boolean")
      );
    case "voiceDelegation":
      return typeof value.text === "string";
    case "form":
      return isRecord(value.form);
    case "cliUpdate":
      return isRecord(value.state);
    case "openDrawer":
      return typeof value.id === "string";
    case "cycleAgent":
      return value.step === undefined || value.step === 1 || value.step === -1;
    case "ptyData":
      return typeof value.ptyID === "string" && typeof value.data === "string";
    case "ptyExit":
      return (
        typeof value.ptyID === "string" &&
        (value.code === undefined || typeof value.code === "number")
      );
    case "error":
      return typeof value.message === "string";
    default:
      return true;
  }
}

export function isRpcRequest(value: unknown): value is RpcRequest {
  return isInbound(value) && (value as { type: string }).type === "rpc";
}

/** Result of checking a settings mutation from the wire. */
export type SettingCheck = { ok: true } | { ok: false; reason: string };

/** Validate one settings update arriving over the wire. */
export function validateSettingValue(key: SettingKey, value: unknown): SettingCheck {
  const isStrArr = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  switch (key) {
    case "models.hidden":
    case "models.favorites":
      return isStrArr(value)
        ? { ok: true }
        : { ok: false, reason: `${key} must be a string array` };
    case "models.default":
      return typeof value === "string" ? { ok: true } : { ok: false, reason: "must be a string" };
    case "ui.density":
      return value === "compact" || value === "comfortable"
        ? { ok: true }
        : { ok: false, reason: "density must be compact|comfortable" };
    case "ui.theme":
      return typeof value === "string" && (THEME_IDS as readonly string[]).includes(value)
        ? { ok: true }
        : { ok: false, reason: `theme must be one of ${THEME_IDS.join("|")}` };
    case "ui.chatWidth":
      return value === "comfortable" || value === "wide" || value === "full"
        ? { ok: true }
        : { ok: false, reason: "chatWidth must be comfortable|wide|full" };
    case "ui.textDirection":
      return typeof value === "string" && (TEXT_DIRECTIONS as readonly string[]).includes(value)
        ? { ok: true }
        : { ok: false, reason: `textDirection must be ${TEXT_DIRECTIONS.join("|")}` };
    case "ui.showReasoning":
      return value === "hide" || value === "collapsed" || value === "expanded"
        ? { ok: true }
        : {
            ok: false,
            reason: "showReasoning must be hide|collapsed|expanded",
          };
    case "composer.sendKey":
      return value === "enter" || value === "ctrlEnter"
        ? { ok: true }
        : { ok: false, reason: "sendKey must be enter|ctrlEnter" };
    case "cli.autoUpdate":
      return typeof value === "boolean"
        ? { ok: true }
        : { ok: false, reason: "cli.autoUpdate must be a boolean" };
    case "ui.sounds":
    case "ui.fullShellOutput":
    case "ui.messageStats":
      return typeof value === "boolean"
        ? { ok: true }
        : { ok: false, reason: `${key} must be boolean` };
    case "ui.shellToolCards":
    case "ui.editToolCards":
      return isToolCardMode(value)
        ? { ok: true }
        : { ok: false, reason: `${key} must be ${TOOL_CARD_MODES.join("|")}` };
    case "permissions.mode":
      return value === "askFirst" || value === "autoAllow"
        ? { ok: true }
        : {
            ok: false,
            reason: "permissions.mode must be askFirst|autoAllow",
          };
    case "shortcuts.sessionSwitcher":
    case "shortcuts.newSession":
    case "shortcuts.cycleAgentNext":
    case "shortcuts.cycleAgentPrev":
    case "shortcuts.focusComposer":
    case "shortcuts.dockAllow":
    case "shortcuts.dockAlways":
    case "shortcuts.dockDeny":
      // Syntax is enforced at parse time (`parseShortcut` falls back to the
      // built-in chord); the wire check only keeps the type and size sane.
      return typeof value === "string" && value.length <= 64
        ? { ok: true }
        : { ok: false, reason: `${key} must be a shortcut string` };
  }
}

/** Named keys a panel chord may end in, beyond single characters. */
const SHORTCUT_NAMED_KEYS = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "insert",
  "capslock",
  "pausebreak",
  ...Array.from({ length: 19 }, (_, i) => `f${i + 1}`),
]);

const SHORTCUT_KEY_ALIASES: Record<string, string> = {
  return: "enter",
  esc: "escape",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  del: "delete",
};

/** Single characters a chord key may be (letters, digits, punctuation). */
const SHORTCUT_SINGLE_KEYS = /^[a-z0-9.`=\-[\];',./\\]$/;

/**
 * Parse one `opencode2.shortcuts.*` value into a normalized chord
 * (`ctrl+shift+k`), `null` when disabled (empty, `none`, `off`, `disabled`),
 * or `fallback` when the value does not parse. Modifiers are reordered to
 * ctrl, alt, shift and `cmd` folds into `ctrl` (Ctrl-or-Cmd). Chords are a
 * single keypress with modifiers: a two-keypress chord (`ctrl+k ctrl+c` in
 * VS Code syntax) does not parse here and falls back.
 */
export function parseShortcut(value: unknown, fallback: string | null): string | null {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "" || trimmed === "none" || trimmed === "off" || trimmed === "disabled") {
    return null;
  }
  const tokens = trimmed.split("+").map((t) => t.trim());
  if (tokens.some((t) => t === "")) return fallback;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key: string | undefined;
  for (const token of tokens) {
    if (token === "ctrl" || token === "cmd" || token === "command" || token === "meta") {
      if (ctrl) return fallback;
      ctrl = true;
    } else if (token === "alt" || token === "option") {
      if (alt) return fallback;
      alt = true;
    } else if (token === "shift") {
      if (shift) return fallback;
      shift = true;
    } else if (key === undefined) {
      const named = SHORTCUT_KEY_ALIASES[token] ?? token;
      if (SHORTCUT_SINGLE_KEYS.test(named) || SHORTCUT_NAMED_KEYS.has(named)) key = named;
      else return fallback;
    } else {
      return fallback;
    }
  }
  if (key === undefined) return fallback;
  return `${ctrl ? "ctrl+" : ""}${alt ? "alt+" : ""}${shift ? "shift+" : ""}${key}`;
}

/** Every panel shortcut, with user values parsed over the built-in chords. */
export function resolveShortcutPrefs(raw: Record<string, unknown>): ShortcutPrefs {
  const out = {} as ShortcutPrefs;
  for (const id of Object.keys(BUILTIN_SHORTCUTS) as ShortcutID[]) {
    out[id] = parseShortcut(raw[id], BUILTIN_SHORTCUTS[id]);
  }
  return out;
}

/** A normalized chord in help-text form (`Ctrl+Shift+K`); `null` is "off". */
export function formatShortcut(chord: string | null): string {
  if (chord === null) return "off";
  return chord
    .split("+")
    .map((part) =>
      part.length === 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("+");
}
