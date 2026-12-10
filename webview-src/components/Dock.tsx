import { useEffect, useMemo, useState } from "react";
import {
  alwaysSaveLines,
  autoReplyFor,
  canAlwaysAllow,
  isBroadSave,
  permissionNote,
  permissionTitle,
  type PermissionCardData,
  type PermissionMode,
  type WirePermissionFileDiff,
} from "../lib/permissions";
import { formatShortcut, resolveShortcutPrefs, type ShortcutPrefs } from "../../src/protocol";
import { eventMatchesShortcut } from "../lib/shortcuts";

interface DockProps {
  actionError?: string;
  permissions: PermissionCardData[];
  permissionMode: PermissionMode;
  /** Approval keys (`opencode2.shortcuts.dock*`); built-in chords when unset. */
  shortcuts?: ShortcutPrefs;
  /** Sessions the user put in auto-accept (per-session, in-memory). */
  autoAcceptedSessions: ReadonlySet<string>;
  onReplyPermission(
    requestID: string,
    reply: "once" | "always" | "reject" | "session",
    message?: string,
  ): void;
  onPreviewFile(f: WirePermissionFileDiff): void;
}

/**
 * Consolidated bottom dock: pending permission decisions. Forms render inline
 * in the transcript so their surrounding context stays visible.
 * Auto-answered requests render nothing here (the feed's tool cards already
 * show what ran) — only genuinely interactive requests keep the Allow/Deny
 * card, so the dock never shifts layout for something you needn't act on.
 */
export function Dock({
  actionError,
  permissions,
  permissionMode,
  shortcuts,
  autoAcceptedSessions,
  onReplyPermission,
  onPreviewFile,
}: DockProps) {
  const sc = useMemo(() => shortcuts ?? resolveShortcutPrefs({}), [shortcuts]);
  const pending = permissions.filter((p) => p.action.toLowerCase() !== "question");
  // Auto-answered requests render NOTHING (the feed's tool cards already show
  // what ran) — only genuinely interactive ones keep the Allow/Deny card.
  const isAutoPerm = (p: PermissionCardData): boolean =>
    autoReplyFor(permissionMode, p.action, autoAcceptedSessions.has(p.sessionID)) !== undefined;
  const interactivePerms = useMemo(
    () => pending.filter((p) => !isAutoPerm(p)),
    // `isAutoPerm` is rebuilt every render; its inputs are the real dependencies.
    [pending, permissionMode, autoAcceptedSessions],
  );
  const showPermissions = interactivePerms.length > 0;
  /**
   * The card the keyboard acts on. Focus (Tab, a click, or the reject box) moves
   * it, and it falls back to the first card, so Enter/A/D always have a target
   * the user can see highlighted.
   */
  const [activePermId, setActivePermId] = useState<string | undefined>(undefined);
  const firstPermId = interactivePerms[0]?.requestID;
  useEffect(() => {
    setActivePermId((current) =>
      current && permissions.some((p) => p.requestID === current) ? current : firstPermId,
    );
  }, [permissions, firstPermId]);

  /**
   * The approval keys answer the active card from anywhere that is not a text
   * field, which is what the dock used to get wrong: the handler sat on
   * `.perm-scroll` and bailed on buttons, so tabbing to Allow (or clicking a
   * card) disabled the shortcuts exactly when the user was about to use them.
   * Typing is still sacred, and a focused button keeps its own Enter.
   */
  useEffect(() => {
    if (!showPermissions) return;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      // The composer, the reject-feedback box and every search field live in
      // this panel: a keystroke headed for a text field is never a shortcut.
      if (target?.closest("textarea, input, [contenteditable='true']")) return;
      const inDock = !!target?.closest(".perm-scroll");
      const focused = document.activeElement as HTMLElement | null;
      // Answer when the dock is the surface in use, or when nothing in
      // particular is focused (reading the transcript). A drawer, popover or the
      // composer keeps its own keys.
      const idle = !focused || focused === document.body || focused === document.documentElement;
      if (!inDock && !idle) return;
      const card = target?.closest(".perm-card") as HTMLElement | null;
      const id = card?.dataset.permissionId ?? activePermId ?? firstPermId;
      const perm = interactivePerms.find((p) => p.requestID === id) ?? interactivePerms[0];
      if (!perm) return;
      const onButton = !!target?.closest("button");
      if (eventMatchesShortcut(event, sc.dockAllow) && !onButton) {
        // A focused button already answers Enter itself; replying here too would
        // send two answers for one keypress.
        event.preventDefault();
        onReplyPermission(perm.requestID, "once");
      } else if (eventMatchesShortcut(event, sc.dockAlways) && canAlwaysAllow(perm.save)) {
        event.preventDefault();
        onReplyPermission(perm.requestID, "always");
      } else if (eventMatchesShortcut(event, sc.dockDeny)) {
        event.preventDefault();
        onReplyPermission(perm.requestID, "reject");
      } else if (event.key === "Escape" && inDock) {
        // Esc stays dock-scoped on purpose: the panel uses it to close drawers,
        // and denying a request while dismissing a menu would be a destructive
        // surprise.
        event.preventDefault();
        onReplyPermission(perm.requestID, "reject");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showPermissions, interactivePerms, activePermId, firstPermId, onReplyPermission, sc]);

  return (
    <div className="dock">
      {actionError && <div className="composer-error dock-error">{actionError}</div>}

      {showPermissions && (
        <header className="dock-head">
          <div className="dock-head-copy">
            <strong>Approval required</strong>
            <span>
              {interactivePerms.length} request{interactivePerms.length === 1 ? "" : "s"} waiting
              for your decision
            </span>
          </div>
          <span className="kbd-hint">
            <kbd>{formatShortcut(sc.dockAllow)}</kbd> allow
            {canAlwaysAllow(interactivePerms[0]?.save) ? (
              <>
                {" · "}
                <kbd>{formatShortcut(sc.dockAlways)}</kbd> always
              </>
            ) : null}
            {" · "}
            <kbd>{formatShortcut(sc.dockDeny)}</kbd> deny
          </span>
        </header>
      )}

      {showPermissions && interactivePerms.some((p) => p.files?.length) && (
        /* Review-Diffs summary strip (Module 1): every proposed file
           change across pending interactive edit permissions with ± counts. */
        <div className="dock-status dock-status-col">
          <span
            className="micro dock-status-label"
            title="Proposed changes waiting for approval (nothing is written to disk yet)"
          >
            Proposed changes
          </span>
          {interactivePerms
            .flatMap((p) => (p.files ?? []).map((f) => ({ perm: p, f })))
            .map(({ perm, f }, i) => (
              <div key={`${perm.requestID}:${i}`} className="dock-filerow">
                <code className="dock-filecell">
                  {f.status === "added" ? "+" : f.status === "deleted" ? "−" : ""}
                  {f.file}
                </code>
                <span className="micro">
                  {typeof f.additions === "number" ? `+${f.additions}` : ""}{" "}
                  {typeof f.deletions === "number" ? `−${f.deletions}` : ""}
                </span>
                <button
                  type="button"
                  className="chip"
                  title="Open side-by-side diff of the proposed changes"
                  onClick={() => onPreviewFile(f)}
                >
                  Review
                </button>
              </div>
            ))}
        </div>
      )}

      {showPermissions && (
        <div
          className="perm-scroll"
          tabIndex={0}
          aria-label={`Permission requests: ${formatShortcut(sc.dockAllow)} allow once · ${formatShortcut(sc.dockAlways)} allow always · ${formatShortcut(sc.dockDeny)} or Esc reject`}
          onFocus={(e) => {
            const card = (e.target as HTMLElement).closest(".perm-card") as HTMLElement | null;
            const id = card?.dataset.permissionId;
            if (id) setActivePermId(id);
          }}
        >
          {interactivePerms.map((p) => (
            <PermissionRow
              key={p.requestID}
              perm={p}
              active={p.requestID === (activePermId ?? firstPermId)}
              allowLabel={formatShortcut(sc.dockAllow)}
              onReply={(r, m) => onReplyPermission(p.requestID, r, m)}
              onPreviewFile={onPreviewFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PermissionRow({
  perm,
  active,
  allowLabel,
  onReply,
  onPreviewFile,
}: {
  perm: PermissionCardData;
  /** The card the approval keys answer; highlighted so the target is never a guess. */
  active?: boolean;
  allowLabel: string;
  onReply: (reply: "once" | "always" | "reject" | "session", message?: string) => void;
  onPreviewFile: (f: WirePermissionFileDiff) => void;
}) {
  // Reject is two-stage: the button opens an optional feedback box (the server
  // hands it to the agent), while Esc/D stay a one-press deny.
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const title = permissionTitle(perm.action);
  const note = permissionNote(perm.action);
  const saveLines = alwaysSaveLines(perm.save);
  const showAlways = canAlwaysAllow(perm.save);
  const kind = perm.action.toLowerCase().includes("shell")
    ? "shell"
    : perm.action.toLowerCase().includes("edit") || perm.action.toLowerCase().includes("write")
      ? "edit"
      : perm.action.toLowerCase().includes("read")
        ? "read"
        : perm.action.toLowerCase().includes("question")
          ? "question"
          : "other";
  return (
    <div
      className="perm-card"
      data-permission-id={perm.requestID}
      data-active={active ? "true" : undefined}
      data-action={
        perm.action.toLowerCase().includes("shell")
          ? "shell"
          : perm.action.toLowerCase().includes("edit")
            ? "edit"
            : perm.action.toLowerCase().includes("read")
              ? "read"
              : perm.action.toLowerCase().includes("question")
                ? "question"
                : "other"
      }
    >
      <div className="perm-header">
        <span className={`perm-badge ${kind}`}>{perm.action}</span>
        <span>{title}</span>
      </div>
      {note && <div className="perm-hint">{note}</div>}
      {perm.files && perm.files.length > 0 ? (
        /* Proposed changes (server-provided FileDiff metadata): file list with
           ±counts and a native side-by-side preview per file — nothing has
           been written to disk yet. */
        <div className="perm-resources scroll">
          {perm.resources.length > 0 &&
            !perm.files.some((f) => perm.resources.includes(f.file)) && (
              <>
                {perm.resources.map((r, i) => (
                  <code key={`r${i}`} className="perm-res">
                    {r}
                  </code>
                ))}
              </>
            )}
          {perm.files.map((f, i) => (
            <div key={i} className="dock-filerow">
              <code className="perm-res dock-filecell">
                {f.status === "added" ? "+" : f.status === "deleted" ? "−" : ""}
                {f.file}
              </code>
              <span
                className="micro"
                title={`${f.additions ?? 0} additions, ${f.deletions ?? 0} deletions`}
              >
                {typeof f.additions === "number" ? `+${f.additions}` : ""}{" "}
                {typeof f.deletions === "number" ? `−${f.deletions}` : ""}
              </span>
              <button
                type="button"
                className="chip"
                title="Open side-by-side diff of the proposed changes (nothing is written yet)"
                onClick={() => onPreviewFile(f)}
              >
                Review
              </button>
            </div>
          ))}
        </div>
      ) : perm.resources.length > 0 ? (
        <div className="perm-resources scroll-sm">
          {perm.resources.map((r, i) => (
            <code key={i} className="perm-res">
              {r}
            </code>
          ))}
        </div>
      ) : (
        <div className="perm-hint">Agent wants to perform this action.</div>
      )}
      {showAlways && saveLines && (
        <div className={`perm-save${isBroadSave(perm.save) ? " broad" : ""}`}>
          <span className="micro">
            {isBroadSave(perm.save)
              ? "Allow always saves a wildcard for this project:"
              : "Allow always saves these patterns for this project:"}
          </span>
          {saveLines.map((s, i) => (
            <code key={i} className="perm-res">
              {s}
            </code>
          ))}
        </div>
      )}
      {rejecting ? (
        <div className="perm-reject">
          <textarea
            className="perm-reject-input"
            rows={2}
            placeholder="Optional: tell the agent why (it sees this)"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              // Escape backs out of the stage; the container handler ignores
              // keys from a textarea so this does not reject by accident.
              if (e.key === "Escape") {
                e.stopPropagation();
                setRejecting(false);
                setFeedback("");
              }
            }}
          />
          <div className="perm-actions">
            <button
              type="button"
              className="danger"
              onClick={() => onReply("reject", feedback.trim() || undefined)}
            >
              Confirm reject
            </button>
            <button
              type="button"
              onClick={() => {
                setRejecting(false);
                setFeedback("");
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="perm-actions">
          <button
            type="button"
            className="primary"
            onClick={() => onReply("once")}
            title={`Allow this time (${allowLabel})`}
          >
            Allow once
          </button>
          {showAlways && (
            <button
              type="button"
              onClick={() => onReply("always")}
              title="Always allow, saves the patterns above for this project"
            >
              Allow always
            </button>
          )}
          <button
            type="button"
            onClick={() => onReply("session")}
            title="Allow for this session. Future requests in this session auto-allow"
          >
            Allow for session
          </button>
          <span className="spacer" />
          <button
            type="button"
            className="danger"
            onClick={() => setRejecting(true)}
            title="Deny, optionally with a reason (Esc denies immediately)"
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}
