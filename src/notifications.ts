import * as vscode from "vscode";
import type { OpenCodeController } from "./controller";
import {
  actionLabel,
  CompletionCoalescer,
  COMPLETION_COALESCE_MS,
  permissionNeedsAttention,
  SeenIdTracker,
  type NotificationPermissionMode,
} from "./notificationRules";
import { sessionLabel, shortSessionId } from "./sessionLabel";

/** Best-effort session title + folder for toasts, plus the subagent parent. */
interface SessionToastInfo {
  /** `"<title> • <folder>"` (or a short-id fallback). */
  label: string;
  /** Set when this session is a subagent (child) run. */
  parentID?: string;
}

async function resolveSessionInfo(
  controller: OpenCodeController,
  sessionID: string,
): Promise<SessionToastInfo> {
  try {
    const s = (await controller.getClient().session.get({ sessionID })) as unknown as {
      title?: unknown;
      parentID?: unknown;
      location?: { directory?: unknown };
    };
    const title = typeof s?.title === "string" ? s.title : undefined;
    const dir = typeof s?.location?.directory === "string" ? s.location.directory : undefined;
    const parentID = typeof s?.parentID === "string" && s.parentID ? s.parentID : undefined;
    return { label: sessionLabel(title, dir, sessionID), ...(parentID ? { parentID } : {}) };
  } catch {
    return { label: shortSessionId(sessionID) };
  }
}

/**
 * Desktop notifications for agent lifecycle events, narrowed to what actually
 * needs the user: a completed run, or a permission that isn't auto-granted.
 *
 * Noise suppression:
 * - Toasts are skipped while the VS Code window is focused
 *   (`notifications.onlyWhenUnfocused`, default on) and for the session the
 *   user is already viewing (the webview shows it live).
 * - Subagent (child) sessions never toast on completion — a run with several
 *   subagents used to pop one toast per child.
 * - `question` gates, `autoAllow` mode, and sessions the user marked
 *   "Allow for session" produce no permission toast, and permission ids are
 *   deduped against event-stream re-delivery.
 * - Near-simultaneous completions merge into a single toast.
 */
export class NotificationService implements vscode.Disposable {
  private readonly subscription: vscode.Disposable;
  private readonly seenPermissions = new SeenIdTracker();
  private readonly completions = new CompletionCoalescer();
  private readonly completionLabels = new Map<string, string>();
  private completionTimer: NodeJS.Timeout | undefined;

  constructor(
    controller: OpenCodeController,
    private readonly getActiveSessionId: () => string | undefined,
    private readonly onReview?: (sessionID?: string) => void,
    /** True when the webview marked this session "Allow for session". */
    private readonly isSessionAutoAccepted?: (sessionID: string) => boolean,
  ) {
    this.subscription = controller.onEvent((event) => {
      const data = event.data as
        { sessionID?: string; action?: string; id?: string; requestID?: string } | undefined;
      const sid = data?.sessionID;
      if (!sid || sid === this.getActiveSessionId()) return;
      if (this.suppressedByFocus()) return;

      const cfg = vscode.workspace.getConfiguration("opencode2");

      switch (event.type) {
        case "session.execution.succeeded": {
          if (!cfg.get<boolean>("notifications.agentEvents", true)) return;
          void this.queueCompletion(controller, sid);
          return;
        }
        case "session.execution.failed": {
          if (!cfg.get<boolean>("notifications.errors", false)) return;
          void this.showRunFailed(controller, sid);
          return;
        }
        case "permission.asked": {
          if (!cfg.get<boolean>("notifications.permissions", true)) return;
          const mode: NotificationPermissionMode =
            cfg.get<string>("permissions.mode", "askFirst") === "autoAllow"
              ? "autoAllow"
              : "askFirst";
          if (!permissionNeedsAttention(data?.action, mode)) return;
          // The user already said "Allow for session" — nothing to review.
          if (this.isSessionAutoAccepted?.(sid)) return;
          const requestId = data?.id ?? data?.requestID;
          if (!this.seenPermissions.markSeen(requestId)) return;
          void this.showPermission(controller, sid, data?.action);
          return;
        }
        default:
          return;
      }
    });
  }

  /**
   * True when the user is looking at VS Code right now — a desktop toast is
   * redundant then (the sidebar badge already reflects it).
   */
  private suppressedByFocus(): boolean {
    if (!vscode.window.state.focused) return false;
    return vscode.workspace
      .getConfiguration("opencode2")
      .get<boolean>("notifications.onlyWhenUnfocused", true);
  }

  /** Buffer a completion; flush once the coalescing window elapses. */
  private async queueCompletion(controller: OpenCodeController, sid: string): Promise<void> {
    const info = await resolveSessionInfo(controller, sid);
    // Subagent runs are child sessions — toast only the top-level run.
    if (info.parentID) return;
    this.completionLabels.set(sid, info.label);
    if (!this.completions.add(sid)) return;
    this.completionTimer = setTimeout(() => void this.flushCompletions(), COMPLETION_COALESCE_MS);
  }

  private async flushCompletions(): Promise<void> {
    const ids = this.completions.due();
    if (!ids || ids.length === 0) return;
    const labels = ids.map((id) => {
      const label = this.completionLabels.get(id) ?? shortSessionId(id);
      this.completionLabels.delete(id);
      return label;
    });
    const body =
      labels.length === 1
        ? `agent finished (${labels[0]})`
        : `${labels.length} sessions finished (${labels.join(", ")})`;
    const pick = await vscode.window.showInformationMessage(`OpenCode: ${body}.`, "Show");
    if (pick === "Show") void vscode.commands.executeCommand("opencode2.focus");
  }

  private async showRunFailed(controller: OpenCodeController, sid: string): Promise<void> {
    const info = await resolveSessionInfo(controller, sid);
    const pick = await vscode.window.showErrorMessage(
      `OpenCode: agent run failed (${info.label}).`,
      "Show",
    );
    if (pick === "Show") void vscode.commands.executeCommand("opencode2.focus");
  }

  private async showPermission(
    controller: OpenCodeController,
    sid: string,
    action: string | undefined,
  ): Promise<void> {
    const info = await resolveSessionInfo(controller, sid);
    const pick = await vscode.window.showWarningMessage(
      `OpenCode: permission requested to ${actionLabel(action)} (${info.label}).`,
      "Review",
    );
    if (pick === "Review") this.onReview?.(sid);
  }

  dispose(): void {
    if (this.completionTimer) clearTimeout(this.completionTimer);
    this.subscription.dispose();
  }
}
