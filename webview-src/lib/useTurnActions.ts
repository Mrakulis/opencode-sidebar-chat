import { useCallback, useEffect, useState, type RefObject } from "react";
import { isAssistant, rpc, type AnyMessage, type SessionSummary } from "./rpc";
import { lastTurnChanges } from "./turnChanges";

/**
 * The turn-level actions surfaced on the newest reply's chip and the overflow
 * menu: review this turn's files, export/import a session, undo/redo the last
 * turn, and open the working-tree diff.
 *
 * Extracted from `App` as actions only: they own no state, so every input is
 * passed in. Callbacks keep the same dependency arrays they had inline, so
 * their identities are unchanged.
 */
export interface TurnActionDeps {
  activeId: string | undefined;
  activeTitle: string | undefined;
  workspaceDir: string | undefined;
  composerDirectory: string | undefined;
  vcsBranch: string | undefined;
  turnChanges: ReturnType<typeof lastTurnChanges>;
  messagesRef: RefObject<AnyMessage[]>;
  revertTargetRef: RefObject<string | undefined>;
  refreshSessions: (all?: boolean) => Promise<SessionSummary[]>;
  selectSession: (id: string | undefined) => void;
  notify: (message: string) => void;
  setActionError: (value: string | undefined) => void;
}

export interface TurnActions {
  reviewTurnChanges(): void;
  exportSession(): Promise<void>;
  undoLastTurn(): Promise<void>;
  redoRevert(): Promise<void>;
  /** A revert is staged, so Redo can actually restore something. */
  hasStagedRevert: boolean;
  /** Abandon the staged revert without undoing (menu: Discard staged revert). */
  discardStagedRevert(): Promise<void>;
  importSessionFile(): Promise<void>;
  openWorkingDiff(): Promise<void>;
  /**
   * Branch or commit review. The ref picker is the host's (QuickPick / input
   * box), so this only names which mode and which scope.
   */
  reviewRange(mode: "branch" | "committed"): Promise<void>;
}

export function useTurnActions(deps: TurnActionDeps): TurnActions {
  const {
    activeId,
    activeTitle,
    workspaceDir,
    composerDirectory,
    vcsBranch,
    turnChanges,
    messagesRef,
    revertTargetRef,
    refreshSessions,
    selectSession,
    notify,
    setActionError,
  } = deps;

  /**
   * Whether a revert is staged right now. `revertTargetRef` tracks the target
   * for redo, but a ref cannot re-render the menu, and a Redo row that fires
   * and then does nothing is worse than a disabled one. A staged revert
   * belongs to one session, so switching sessions clears it.
   */
  const [hasStagedRevert, setHasStagedRevert] = useState(false);
  useEffect(() => {
    setHasStagedRevert(false);
  }, [activeId]);

  /**
   * Open just this turn's files in VS Code's changes editor. The host filters
   * the working-tree rows to this list, so a clean or already-committed file
   * says so instead of opening an empty diff.
   */
  const reviewTurnChanges = useCallback(() => {
    if (turnChanges.length === 0) return;
    void rpc
      .call("diff.open", {
        ...(workspaceDir ? { directory: workspaceDir } : {}),
        files: turnChanges.map((c) => c.path),
      })
      .catch(() => undefined);
  }, [turnChanges, workspaceDir]);

  /** Export the session in V2 transfer format (JSON, re-importable). */
  const exportSession = useCallback(async () => {
    if (!activeId) return;
    try {
      const data = await rpc.call<unknown>("session.export", {
        sessionID: activeId,
      });
      const res = await rpc.call<{ saved: boolean; path?: string }>("dialog.saveText", {
        content: JSON.stringify(data, null, 2),
        suggestedName: `${(activeTitle ?? "session").replace(/[^\w.-]+/g, "_")}.json`,
      });
      if (!res.saved && res.path === undefined) return; // user cancelled
    } catch (e) {
      console.warn("[oc2] session.export failed", e);
      notify(`Couldn't export session: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [activeId, activeTitle, notify]);

  /** Undo the last turn: stage a revert at the newest assistant message + commit. */
  const undoLastTurn = useCallback(async () => {
    if (!activeId) return;
    const lastAssistant = [...messagesRef.current].reverse().find(isAssistant);
    if (!lastAssistant) return;
    try {
      await rpc.call("session.revert.stage", {
        sessionID: activeId,
        messageID: lastAssistant.id,
        files: true,
      });
      await rpc.call("session.revert.commit", { sessionID: activeId });
      revertTargetRef.current = lastAssistant.id;
      setHasStagedRevert(true);
    } catch {
      /* surfaced via refresh */
    }
  }, [activeId, messagesRef, revertTargetRef]);

  /**
   * Redo: restore to the most recent snapshot after an undo - stage + commit at
   * the latest assistant message again.
   */
  const redoRevert = useCallback(async () => {
    if (!activeId) return;
    const lastAssistant = [...messagesRef.current].reverse().find(isAssistant);
    if (!lastAssistant || lastAssistant.id === revertTargetRef.current) return;
    try {
      await rpc.call("session.revert.stage", {
        sessionID: activeId,
        messageID: lastAssistant.id,
        files: true,
      });
      await rpc.call("session.revert.commit", { sessionID: activeId });
      setHasStagedRevert(false);
    } catch {
      /* surfaced via refresh */
    }
  }, [activeId, messagesRef, revertTargetRef]);

  /** Abandon a staged revert without undoing anything. */
  const discardStagedRevert = useCallback(async () => {
    if (!activeId) return;
    try {
      await rpc.call("session.revert.clear", { sessionID: activeId, files: true });
      revertTargetRef.current = undefined;
      setHasStagedRevert(false);
    } catch (e) {
      notify(`Couldn't abandon staged changes: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [activeId, notify, revertTargetRef]);

  /** Import a previously exported V2 session transfer file (JSON). */
  const importSessionFile = useCallback(async () => {
    try {
      const text = await rpc.call<string | undefined>("dialog.openText", {
        filters: { "OpenCode session export": ["json"] },
      });
      if (!text) return; // cancelled
      const payload = JSON.parse(text) as unknown;
      const created = await rpc.call<{ id: string }>("session.import", {
        payload,
      });
      await refreshSessions();
      if (created?.id) selectSession(created.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
      setTimeout(() => setActionError(undefined), 5000);
    }
  }, [refreshSessions, selectSession, setActionError]);

  /**
   * Open the working-tree changes in VS Code's native multi-file changes
   * editor (file tree, per-file diffs, navigation). The host builds both sides
   * from the files on disk + their HEAD revisions, so nothing large crosses
   * the RPC bridge and files whose diff the server truncates still render.
   */
  const openWorkingDiff = useCallback(async () => {
    try {
      await rpc.call("diff.open", {
        directory: composerDirectory,
        branch: vcsBranch || undefined,
      });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
      setTimeout(() => setActionError(undefined), 5000);
    }
  }, [composerDirectory, vcsBranch, setActionError]);

  /**
   * Review against a base ref instead of HEAD. `vcs.diff` carries the file list
   * for the range and VS Code renders the comparison, so the webview only picks
   * the mode; the host resolves the ref.
   */
  const reviewRange = useCallback(
    async (mode: "branch" | "committed") => {
      try {
        await rpc.call("diff.reviewRange", {
          mode,
          ...(composerDirectory ? { directory: composerDirectory } : {}),
        });
      } catch (e) {
        setActionError(e instanceof Error ? e.message : String(e));
        setTimeout(() => setActionError(undefined), 5000);
      }
    },
    [composerDirectory, setActionError],
  );

  return {
    reviewTurnChanges,
    exportSession,
    undoLastTurn,
    redoRevert,
    hasStagedRevert,
    discardStagedRevert,
    importSessionFile,
    openWorkingDiff,
    reviewRange,
  };
}
