/**
 * Explicit router for the V2 event union (Q18: wire ALL valuable events).
 *
 * Pure and dependency-free so the routing table stays unit-testable; App.tsx
 * executes the returned actions against its own refreshers. TUI and
 * Installation events are deliberately ignored (they belong to the V2 TUI
 * client / CLI self-update); the drift guard test enforces that ignored set.
 */

export type UiAction =
  | "sessions" // debounced session-list refetch
  | "messages" // debounced message refetch for the touched session
  | "pickers" // models/agents/default refetch
  | "permissions" // pending-permission sync
  | "forms" // pending-form sync
  | "mcp" // MCP drawer tick
  | "providers" // Providers drawer tick
  | "vcs" // branch chip / diff refresh
  | "worktrees" // worktree drawer tick
  | "instructions" // instructions drawer tick
  | "inbox" // inbox drawer tick (pending follow-ups)
  | "shells" // shell panel tick (server-owned commands)
  | "terminal" // terminal panel tick (pty lifecycle)
  | "assets" // session asset index tick
  | "artifacts" // published artifacts tick
  | "commands"; // slash-catalog reload

const TABLE: Record<string, UiAction[]> = {
  // execution lifecycle
  "session.execution.started": ["sessions", "messages"],
  "session.execution.succeeded": ["sessions", "messages"],
  "session.execution.failed": ["sessions", "messages"],
  "session.execution.interrupted": ["sessions", "messages"],
  "session.idle": ["sessions", "messages"],
  "session.status": ["sessions"],
  // Metadata rides on the same session record the list renders, so a
  // metadata-only change still needs the session refetch. It arrives from
  // 2.0.15's `session.metadata.updated` and from any client that edits
  // metadata (the TUI, the CLI, or us via `session.update`).
  "session.metadata.updated": ["sessions"],

  // streaming (deltas are handled by the accumulator, not refetches)
  "session.step.started": [],
  "session.step.streamed": [], // beta-18314 granular step stream
  "session.step.first-token": [], // first-token milestone; text deltas carry the content
  "session.step.ended": ["messages"],
  "session.step.failed": ["messages"],
  "session.text.started": ["messages"],
  "session.text.delta": [],
  "session.text.ended": ["messages"],
  "session.reasoning.started": ["messages"],
  "session.reasoning.delta": [],
  "session.reasoning.ended": ["messages"],
  "session.tool.input.started": [],
  "session.tool.input.delta": [],
  "session.tool.input.ended": ["messages"],
  "session.tool.called": ["messages"],
  "session.tool.progress": [],
  "session.tool.success": ["messages"],
  "session.tool.failed": ["messages"],
  "session.tool.durable": ["messages"], // 2.7 durable tool record update

  // session metadata
  "session.created": ["sessions"],
  "session.deleted": ["sessions"],
  "session.renamed": ["sessions"],
  "session.moved": ["sessions"],
  // Archiving is real server state from 2.1 on: the row leaves the active list
  // and appears in the archived scope, both of which read the session list.
  "session.archived": ["sessions"],
  "session.unarchived": ["sessions"],
  "session.forked": ["sessions"],
  "session.agent.selected": ["sessions"],
  "session.model.selected": ["sessions"],
  "session.viewed": [],

  // usage & context
  "session.usage.updated": ["sessions"],
  // session asset index (2.6.0; routed ahead of the locked SDK union)
  "session.asset.added": ["assets"],
  "session.asset.updated": ["assets"],
  "session.asset.removed": ["assets"],
  // NOTE: "session.usage.recorded" existed in the beta-18050 types file but
  // was NOT in its V2Event union, and is gone entirely in beta-18230 — do not
  // route it unless a future server reintroduces it (drift-guard enforces).

  // server-driven auto-retry (SessionRetry) — keep the UI aware
  "session.retry.scheduled": ["messages"],

  // compaction
  "session.compaction.started": ["messages"],
  "session.compaction.delta": [],
  "session.compaction.ended": ["sessions", "messages"],
  "session.compaction.failed": ["messages"],

  // revert (undo/redo)
  "session.revert.staged": ["messages", "vcs"],
  "session.revert.cleared": ["messages", "vcs"],
  "session.revert.committed": ["sessions", "messages", "vcs"],

  // inbox (pending follow-ups)
  "session.inbox.delivered": ["messages", "inbox"],
  "session.inbox.enqueued": ["sessions", "inbox"],
  "session.inbox.cancelled": ["sessions", "inbox"],
  "session.inbox.delivery.changed": ["sessions", "inbox"],

  // skills / shells
  "session.skill.activated": ["messages"],
  "session.shell.started": ["messages"],
  "session.shell.ended": ["messages"],
  "session.synthetic": ["messages"],
  "session.instructions.updated": ["instructions"],

  // server-owned shell commands (the shell panel owns their output)

  // permissions & forms
  "permission.asked": ["permissions"],
  "permission.replied": ["permissions"],
  // Forward-compat: a 2.0.x daemon may emit the v2 event spelling. Same refresh
  // action, so routing both is harmless if only one is emitted; the drift guard
  // allowlists this pair until the installed client union carries it.
  "permission.v2.asked": ["permissions"],
  "permission.v2.replied": ["permissions"],
  "session.permissions": ["permissions"], // GA 2.0: session permission rules changed
  "form.created": ["forms"],
  "form.replied": ["forms"],
  "form.cancelled": ["forms"],

  // environment surfaces
  "mcp.status.changed": ["mcp"],
  "mcp.resources.changed": ["mcp"],
  "integration.updated": ["providers"],
  "config.updated": [],
  "command.updated": ["commands"],
  "skill.updated": ["commands"],
  "plugin.updated": [],
  "reference.updated": [],
  "websearch.updated": [],
  "vcs.branch.updated": ["vcs"],
  "worktree.updated": ["worktrees", "sessions"],
  "worktree.resolved": ["worktrees"],
  "server.connected": ["pickers"],
  // catalog drift — model/agent lists can change without a reconnect
  "models-dev.refreshed": ["pickers"],
  "model.updated": ["pickers", "commands"], // GA 2.0 replacement for catalog.updated
  "provider.updated": ["providers", "pickers"],
  "agent.updated": ["pickers"],
  "filesystem.changed": ["vcs"],
  // beta-18230 additions
  "credential.updated": ["providers"],
  "credential.switched": ["providers"],
  "project.updated": ["sessions"],
  "persistent-pty.added": [],
  "persistent-pty.removed": [],
  "persistent-pty.updated": [],
  // 2.6/2.7 additions: background jobs, push devices, artifacts, MCP events
  // and space sync. Jobs and artifacts have live drawers; the rest have no
  // surface here (push devices are the phone's, space sync is the machine API).
  "experimental.job.updated": ["shells"],
  "experimental.push.updated": [],
  "artifact.updated": ["artifacts"],
  "experimental.mcp.event": ["mcp"],
  "experimental.space.resync": [],
  "experimental.space.updated": [],
  "experimental.space.deleted": [],
  // standalone pty/shell terminal surfaces (TUI terminal) — no-op until we
  // add a terminal UI; routed so the drift table stays exhaustive.
  "pty.created": ["terminal"],
  "pty.updated": ["terminal"],
  "pty.exited": ["terminal"],
  "pty.deleted": ["terminal"],
  // Server-owned commands: the shell panel renders their durable output.
  "shell.created": ["shells"],
  "shell.exited": ["shells"],
  "shell.deleted": ["shells"],
};

/** Actions the UI should run for one incoming V2 event type. */
export function actionsForEvent(type: string): UiAction[] {
  return Object.hasOwn(TABLE, type) ? (TABLE[type] ?? []) : [];
}

/** True when the event targets a specific session we can scope refreshes to. */
export function isSessionScopedAction(action: UiAction): boolean {
  return action === "messages";
}
