import * as vscode from "vscode";
import { createApi } from "./apiAdapter";
import type { OpenCodeController } from "./controller";
import { Log } from "./log";
import { canAutoTitle, isDefaultTitle, recordTitleAttempt, usableTitle } from "./autoTitleRules";

/** Short, terse instruction; the model replies with a bare title (no history). */
const TITLE_PROMPT =
  "Give this conversation a short, descriptive title (3–6 words, no quotes, no emoji). Reply with only the title.";

/**
 * Auto-title watcher (#3 from the Phase A plan): once a session finishes its
 * first completed turn, fire `session.generate` (transient, history-non-mutating)
 * and `session.rename` with the produced title — unless the user already named
 * it. Opt-in via `opencode2.sessions.autoTitle` (default off) because generate
 * spends real provider tokens.
 *
 * The rules that keep that spend bounded live in `./autoTitleRules` (pure and
 * tested): never a subagent session, and never the same session twice — an
 * unusable answer used to be requested again on every following turn.
 *
 * Mirrors the AutoCompactWatcher host-side pattern: subscribes to controller
 * events, does its client work through the api adapter, never touches the webview.
 */
export class AutoTitleWatcher implements vscode.Disposable {
  private readonly subscription: vscode.Disposable;
  private readonly inflight = new Set<string>();
  private readonly attempted = new Set<string>();

  constructor(
    private readonly controller: OpenCodeController,
    private readonly log: Log,
  ) {
    this.subscription = controller.onEvent((event) => {
      if (event.type === "session.execution.succeeded") {
        const sid = event.data?.sessionID;
        if (sid) void this.maybeTitle(sid);
      }
    });
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration("opencode2").get<boolean>("sessions.autoTitle", false);
  }

  private async maybeTitle(sessionID: string): Promise<void> {
    // Only the focused window titles: session.execution.succeeded is broadcast
    // to every open window, and each one would otherwise spend its own paid
    // session.generate request for the same rename.
    if (!vscode.window.state.focused) return;
    if (!this.enabled() || this.inflight.has(sessionID) || this.attempted.has(sessionID)) return;
    this.inflight.add(sessionID);
    try {
      const api = createApi({ getClient: () => this.controller.getClient() });
      let session = await api.sessionGet(sessionID);
      if (!canAutoTitle(session)) return;

      const generated = (await api.sessionGenerate(sessionID, TITLE_PROMPT)) ?? "";
      // Remembered before the answer is judged: an unusable one must not be paid
      // for again on the next turn of the same session.
      recordTitleAttempt(this.attempted, sessionID);
      const title = usableTitle(generated);
      if (!title) return;

      // Race guard: the user (or another client) may have renamed while we
      // generated — never clobber a deliberate title.
      session = await api.sessionGet(sessionID);
      if (!isDefaultTitle(session.title)) return;

      await api.sessionRename(sessionID, title);
      this.log.info(`auto-titled ${sessionID}: ${title}`);
    } catch (error) {
      // generate/rename are best-effort; a flaky call must never surface or block.
      this.log.debug("auto-title skipped", error);
    } finally {
      this.inflight.delete(sessionID);
    }
  }

  dispose(): void {
    this.subscription.dispose();
  }
}
