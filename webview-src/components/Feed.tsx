import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ToolCardMode, WireForm } from "../../src/protocol";
import { toolCardAutoOpens, toolCardInitialOpen, toolCardModeFor } from "../lib/toolCards";
import {
  isAssistant,
  isUser,
  type AnyMessage,
  type MessagePartText,
  type MessagePartReasoning,
  type MessagePartTool,
} from "../lib/rpc";
import { assistantFailed, isExpectedInterruption } from "../lib/failure";
import { renderMarkdown } from "../lib/markdown";
import {
  diffLines,
  formatCost,
  formatTokens,
  isFileLikeCode,
  toolTitle,
  truncate,
} from "../lib/format";
import { synthEditDiff, synthWriteDiff } from "../lib/difftext";
import { liveCompactionText } from "../lib/deltas";
import {
  anchorCorrection,
  needsQuestionJump,
  readerWasAtTail,
  recordsReaderDistance,
  resolveFeedScrollPin,
} from "../lib/feedScroll";
import { captureFormAnchor, isDurableMessageID, placeResolvedForm } from "../lib/formAnchors";
import { describeVoiceDelegation, parseVoiceDelegation } from "../../src/voiceDelegation";
import { AttachmentChip } from "./AttachmentPreview";
import { FormAnswerCard, FormCard, type FormResolution } from "./FormCard";
import type { FollowUpItem } from "../lib/inbox";
import type { FormAnswers } from "../lib/forms";
import { Icon } from "./icons";
import { rpc } from "../lib/rpc";
import { parseQuestionInput, questionAnswers, type QuestionToolState } from "../lib/questions";
import { isEditTool, type TurnChange } from "../lib/turnChanges";
import { isSubagentTool, subagentSessionIdOf } from "../lib/subagents";
import { describeSynthetic, movedShellID, noteSummary } from "../lib/backgroundWork";
import { finishedShellIDs, type SyntheticNote } from "../../src/backgroundNote";

/**
 * Shell ids the conversation already reports as finished. A moved shell's tool
 * part keeps `metadata.status === "running"` forever (the daemon never rewrites
 * it), so the card reads this to stop claiming the command is still running.
 */
const FinishedShellsContext = createContext<ReadonlySet<string>>(new Set());
import { outputTail, shellCommandOf } from "../lib/shells";

export function Feed({
  messages,
  sessionID,
  questionForms = [],
  busy,
  turnChanges,
  onReviewTurnChanges,
  showReasoning,
  shellToolCards,
  editToolCards,
  fullShellOutput,
  messageStats,
  onRetry,
  retryPendingLast,
  retryNote,
  retryInfo,
  compacting,
  compactionText,
  queued,
  onQueuedOpen,
  onUnqueue,
  onCopyMessage,
  onRegenerate,
  onEditMessage,
  onForkAt,
  onSpeakMessage,
  agentKind,
  suppressQuestions,
  onAnswer,
  onOpenSubagents,
}: {
  messages: AnyMessage[];
  /** Active session key, used to discard locally remembered answered forms on switch. */
  sessionID?: string;
  /** Pending V2 forms rendered inline at the end of the active conversation. */
  questionForms?: WireForm[];
  /** Files the current turn wrote to (attribution lives in `lib/turnChanges`). */
  turnChanges?: TurnChange[];
  /** Opens those files in VS Code's changes editor. */
  onReviewTurnChanges?: () => void;
  busy: boolean;
  showReasoning: "hide" | "collapsed" | "expanded";
  shellToolCards: ToolCardMode;
  editToolCards: ToolCardMode;
  fullShellOutput: boolean;
  messageStats: boolean;
  /** Called when the user clicks an inline Retry pill on a failed message. */
  onRetry?: () => void;
  /** Transport-level failure with no errored message to attach to. */
  retryPendingLast?: boolean;
  /** Server auto-retry status shown under the newest assistant message. */
  retryNote?: string | null;
  /** Server auto-retry card state (attempt/message/action) — in-feed row. */
  retryInfo?: {
    attempt?: number;
    message?: string;
    action?: {
      title?: string;
      message?: string;
      label?: string;
      link?: string;
    };
  };
  /** True while the server is compacting this session's context. */
  compacting?: boolean;
  /** Live compaction text streamed by the server (session.compaction.delta). */
  compactionText?: string;
  /** Pending follow-ups (session inbox) rendered as delivery-aware ghost bubbles. */
  queued?: Array<Pick<FollowUpItem, "id" | "text" | "files" | "delivery">>;
  /** Opens the Inbox drawer (bubble click). */
  onQueuedOpen?: () => void;
  /** Removes one queued item. */
  onUnqueue?: (id: string) => void;
  /** Per-message actions. */
  onCopyMessage?: (m: AnyMessage) => void;
  onRegenerate?: () => void;
  onEditMessage?: (text: string) => void;
  /** Fork the session at a message boundary (`session.fork` with `before`). */
  onForkAt?: (messageID: string) => void;
  /** Read an assistant reply aloud through the daemon's speech model. */
  onSpeakMessage?: (text: string) => void;
  /** Live agent kind - seeds trailing pending user when no following assistant yet */
  agentKind?: "plan" | "build" | "other";
  /** Hide legacy `question` cards while a V2 form owns the turn (form.reply). */
  suppressQuestions?: boolean;
  /** Click a question option → send the answer as a normal chat message. */
  onAnswer?: (text: string) => void;
  /** A subagent card is a jump into the Subagents drawer, not an inline expander. */
  onOpenSubagents?: (sessionID?: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  /**
   * The rendered scroller and content nodes, mirrored into state.
   *
   * The empty state and the transcript are two different `div.feed-scroll`
   * nodes, so the live one changes when the first prompt lands. Effects that
   * bound listeners once (`[]`) stayed attached to the unmounted empty-state
   * node, which meant wheel and scroll were never seen again: follow mode never
   * released, the Jump pill never appeared and every delta yanked the reader to
   * the tail (field report 2026-10-28, on 1.18.3). Depending on these nodes makes
   * the effects re-bind to whichever element is actually on screen.
   */
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScroller(node);
  }, []);
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setContentNode(node);
  }, []);
  const pinnedRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  /**
   * Distance from the bottom as last OBSERVED, i.e. from a scroll event or from
   * one of our own corrections - never recomputed from layout growth.
   *
   * "Was the reader at the tail?" is a question about the reader, not about the
   * content: a streamed chunk can add hundreds of pixels between two frames, and
   * a replaced transcript can shorten the document above the viewport so the
   * browser clamps `scrollTop` with no gesture behind it. Reading either of those
   * back as "the reader left the tail" is what left a freshly sent prompt
   * stranded in earlier history with the Jump pill showing.
   */
  const lastDistRef = useRef(0);
  /**
   * The scrollable maximum last observed, so a scroll event can say whether the
   * document above the viewport just got shorter (a layout clamp) or the reader
   * moved. See `maxDelta` in `resolveFeedScrollPin`.
   */
  const lastMaxRef = useRef(0);
  const userScrollIntentRef = useRef(false);
  /**
   * What the reader's eyes are on while they are NOT following the tail: a
   * message id and its offset from the top of the scroller.
   *
   * `scrollTop` alone cannot survive a transcript change. The list is replaced
   * on every send (the optimistic bubble gives way to the server's message) and
   * a refetch can come back shorter or longer, so the same number ends up
   * pointing at different content - thousands of pixels of it in a long
   * session. The reader lands in an unrelated turn and reports a jump. Anchoring
   * the reading instead keeps it still in both directions; see
   * `anchorCorrection`.
   */
  const anchorRef = useRef<{ id: string; top: number } | null>(null);
  /** One anchor read per frame at most: a scroll burst must not re-walk the list. */
  const anchorFrameRef = useRef<number | undefined>(undefined);
  /** When the transcript last changed, so a clamp can be told from a gesture. */
  const contentChangedAtRef = useRef(0);
  const followRafRef = useRef<number | undefined>(undefined);
  /**
   * The `scrollTop` value we wrote last, if its scroll event has not arrived
   * yet. Used to tell our own correction apart from the reader's movement: if
   * the browser reports a position we did not write, someone else moved the
   * feed, and that scroll must never be read as our own glue.
   */
  const writtenTopRef = useRef<number | null>(null);
  const questionRef = useRef<HTMLDivElement | null>(null);
  const lastQuestionIdRef = useRef<string | undefined>(undefined);
  const [showJump, setShowJump] = useState(false);
  const [showQuestionJump, setShowQuestionJump] = useState(false);
  const [resolvedForms, setResolvedForms] = useState<
    Array<{ form: WireForm; values: FormAnswers; candidates: string[] }>
  >([]);
  const formAnchorsRef = useRef<Map<string, string[]>>(new Map());
  /** Rung ladder for a RESOLVED card, grown once when its stored ladder is all
   * dead (see `placedForms`). Separate from `formAnchorsRef` because that one
   * tracks pending forms and is dropped at submit; this one outlives the answer. */
  const resolvedAnchorsRef = useRef<Map<string, string[]>>(new Map());
  const sessionKeyRef = useRef(sessionID);

  useEffect(() => {
    if (sessionKeyRef.current === sessionID) return;
    sessionKeyRef.current = sessionID;
    formAnchorsRef.current.clear();
    resolvedAnchorsRef.current.clear();
    setResolvedForms([]);
  }, [sessionID]);

  // Ensure chronological order: oldest at top, newest at bottom. Timeless
  // messages sort LAST, never first (Android FeedMerger parity): a missing
  // timestamp means "unknown", and pinning unknowns at the top pushed real
  // history down. The optimistic pending bubble carries time.created, so it
  // still lands at the tail.
  //
  // Memoised on `messages`: without this every unrelated re-render (the 1.5s
  // transcript poll in `App`, a Jump-pill state change) produced a new array
  // and re-ran the follow effect, so a refresh that changed nothing could still
  // move the feed.
  const sortedMessages = useMemo(
    () =>
      [...messages].sort((a, b) => {
        const ta =
          (a as unknown as { time?: { created?: number } }).time?.created ??
          Number.POSITIVE_INFINITY;
        const tb =
          (b as unknown as { time?: { created?: number } }).time?.created ??
          Number.POSITIVE_INFINITY;
        if (ta === tb) return 0;
        return ta - tb;
      }),
    [messages],
  );
  const latestMessageId = sortedMessages[sortedMessages.length - 1]?.id;
  // Ids a card can actually be placed on: present, and not the optimistic
  // bubble. Every placement decision below reads this set.
  const messageIds = new Set(
    sortedMessages.map((message) => message.id).filter(isDurableMessageID),
  );
  // The same ids in transcript order, plus just the user ones. Placement needs
  // them ordered because the fallback rung is "the newest user message" (a
  // conversation turn starts at one) and "the newest message" - both of which
  // are ends of a list, not members of a set.
  const orderedMessageIds = sortedMessages.map((message) => message.id).filter(isDurableMessageID);
  const orderedUserIds = sortedMessages
    .filter(isUser)
    .map((message) => message.id)
    .filter(isDurableMessageID);
  const resolvedIds = new Set(resolvedForms.map((entry) => entry.form.id));
  const pendingForms = questionForms.filter((form) => !resolvedIds.has(form.id));
  // Capture where a form first appeared. Using the latest message at submit
  // time would move the answered card after any response appended by form.reply.
  // Only a real, present id may anchor: the optimistic `pending-*` bubble is
  // replaced by the server id on the next refetch, and an anchor that dies
  // before the answer drops the card into the trailing stack at the feed's end.
  for (const form of pendingForms) {
    captureFormAnchor(formAnchorsRef.current, form.id, latestMessageId, messageIds);
  }
  const firstQuestionId = pendingForms[0]?.id;
  // Placement is re-resolved on every render against the live message list, so
  // a card whose anchor left the transcript (revert, fork, pruning) falls
  // through to its next candidate instead of jumping to the bottom.
  //
  // The stored ladder is frozen, so a card whose every rung died has nothing
  // left to fall through to and would sit in the trailing stack - the last
  // child of the feed, under every later message, for the rest of the session.
  // That is the pinned card. `placeResolvedForm` derives one rung from the live
  // transcript, appends it ONCE, and then resolves against it, so the card gets
  // a home and stops moving as the conversation grows. A stored rung outranks a
  // derived one (it sits earlier in the array), so a card whose real anchor only
  // arrives late still steps back up to the exact spot.
  const placedForms = resolvedForms.map((entry) => ({
    ...entry,
    afterMessageId: placeResolvedForm(
      resolvedAnchorsRef.current,
      entry.form.id,
      entry.candidates,
      orderedUserIds,
      orderedMessageIds,
    ),
  }));
  const positionedResolvedForms = placedForms.filter((entry) => entry.afterMessageId !== undefined);
  const trailingResolvedForms = placedForms.filter((entry) => entry.afterMessageId === undefined);
  const rememberResolvedForm = (
    form: WireForm,
    values: FormAnswers,
    outcome: FormResolution,
  ): void => {
    // First-seen tail first (it must not move), submit-time tail as the ladder
    // rung that survives when the first one is gone.
    const candidates = [...(formAnchorsRef.current.get(form.id) ?? []), latestMessageId].filter(
      isDurableMessageID,
    );
    formAnchorsRef.current.delete(form.id);
    if (outcome !== "submitted") return;
    // Answering the card continues the run, so the tail is where the reader
    // now wants to be: the reply lands there, while the answered card is
    // re-placed at its anchor above (which on its own left the viewport sitting
    // in earlier history with the Jump pill showing).
    followTail();
    setResolvedForms((prev) => [
      ...prev.filter((entry) => entry.form.id !== form.id),
      { form, values, candidates },
    ]);
  };

  // Sticky plan/build per user message — explicit tag only.
  // `plan`/`build` get accent, `custom/other` stays plain. No else coercion.
  const userPlanById = (() => {
    const map = new Map<string, "plan" | "build">();
    try {
      // 1) explicit tags (overlay from App + any future server planAtSend)
      for (const m of sortedMessages) {
        if (!isUser(m)) continue;
        const raw = (m as unknown as { planAtSend?: unknown }).planAtSend;
        const id = (m as { id?: string }).id;
        if (!id) continue;
        if (raw === "plan") map.set(id, "plan");
        if (raw === "build") map.set(id, "build");
        if (raw === true) map.set(id, "plan");
        if (raw === false) map.set(id, "build");
      }
      // 2) fallback inference from next assistant's agent for untagged history
      // Seed with live agentKind for trailing pending (no following assistant yet)
      let next: "plan" | "build" | undefined;
      if (agentKind === "plan") next = "plan";
      if (agentKind === "build") next = "build";
      for (let i = sortedMessages.length - 1; i >= 0; i--) {
        const m = sortedMessages[i]!;
        if (isAssistant(m)) {
          const a = ((m as { agent?: unknown }).agent as string | undefined) ?? "";
          const low = a.toLowerCase();
          if (low.includes("plan")) next = "plan";
          if (low.includes("build")) next = "build";
          if (!low.includes("plan") && !low.includes("build")) next = undefined;
        }
        if (isUser(m)) {
          const id = (m as { id?: string }).id;
          if (!id) continue;
          if (map.has(id)) continue;
          if (next === "plan") map.set(id, "plan");
          if (next === "build") map.set(id, "build");
        }
      }
    } catch {
      return new Map<string, "plan" | "build">();
    }
    return map;
  })();

  const updateQuestionVisibility = (el: HTMLDivElement): void => {
    const question = questionRef.current;
    if (!question) {
      setShowQuestionJump(false);
      return;
    }
    const feedRect = el.getBoundingClientRect();
    const questionRect = question.getBoundingClientRect();
    setShowQuestionJump(
      needsQuestionJump({
        feedTop: feedRect.top,
        feedBottom: feedRect.bottom,
        questionTop: questionRect.top,
        questionBottom: questionRect.bottom,
      }),
    );
  };

  const focusQuestion = (): void => {
    const el = scrollRef.current;
    const question = questionRef.current;
    if (!el || !question) return;
    pinnedRef.current = false;
    setShowJump(true);
    setShowQuestionJump(false);
    const target =
      question.getBoundingClientRect().top -
      el.getBoundingClientRect().top +
      el.scrollTop -
      Math.max(16, (el.clientHeight - question.getBoundingClientRect().height) / 2);
    el.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
    lastScrollTopRef.current = el.scrollTop;
  };

  /**
   * The message the reader's eyes are on: the first one still visible at the top
   * of the viewport, with its offset from the scroller's top edge.
   *
   * Ref-based on purpose: the scroll listener is bound once per scroller node,
   * so it keeps calling whichever render's copy it captured.
   */
  function readAnchor(el: HTMLDivElement): { id: string; top: number } | null {
    const content = contentRef.current;
    if (!content) return null;
    const top = el.getBoundingClientRect().top;
    const nodes = content.querySelectorAll<HTMLElement>(".msg[data-message-id]");
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top + 4) {
        const id = node.getAttribute("data-message-id");
        return id ? { id, top: rect.top - top } : null;
      }
    }
    return null;
  }

  useEffect(() => {
    if (!scroller) return;
    const el = scroller;
    lastScrollTopRef.current = el.scrollTop;
    lastMaxRef.current = el.scrollHeight - el.clientHeight;
    // A marker left over from a previous node would make this node's first
    // scroll event look like our own write.
    writtenTopRef.current = null; /**
     * Bottom-first pin logic.
     *
     * A real upward scroll always wins over streaming growth. Wheel and touch
     * intent is captured before layout changes can rewrite scrollTop, while the
     * scroll handler also catches scrollbar drags and keyboard/programmatic
     * movement. Returning to the bottom re-pins the feed.
     */
    const markUserScrollUp = (): void => {
      userScrollIntentRef.current = true;
      pinnedRef.current = false;
      // A correction queued a frame ago must not outlive this gesture: the
      // resize fired while the reader was still pinned, the reader is not any
      // more. Drop it instead of letting one more frame undo the scroll-up.
      cancelFollow();
      setShowJump(true);
    };
    const onScroll = (): void => {
      const top = el.scrollTop;
      const prev = lastScrollTopRef.current;
      const dy = top - prev;
      lastScrollTopRef.current = top;
      // Is this the echo of our own write? If the reported position is the one
      // we assigned, it is; anything else means the browser or the reader moved
      // the feed. Clear the marker either way: a write has exactly one echo.
      const written = writtenTopRef.current;
      const programmatic = written !== null && Math.abs(top - written) <= 1;
      writtenTopRef.current = null;
      const dist = el.scrollHeight - el.clientHeight - top;
      const maxNow = el.scrollHeight - el.clientHeight;
      const maxDelta = maxNow - lastMaxRef.current;
      lastMaxRef.current = maxNow;
      // Remember where the READER is, for the "was at the tail?" question a sent
      // prompt asks (see `lastDistRef`). Only a position that nothing else moved
      // under counts: a clamp would otherwise be recorded as a scroll into
      // history, and the next send would refuse to re-attach.
      if (recordsReaderDistance({ programmatic, maxDelta })) {
        lastDistRef.current = dist;
      }

      const pinned = resolveFeedScrollPin({
        currentPinned: pinnedRef.current,
        distanceFromBottom: dist,
        scrollDelta: dy,
        userScrollIntent: userScrollIntentRef.current,
        programmatic,
        maxDelta,
        layoutRecent: performance.now() - contentChangedAtRef.current < 300,
      });
      pinnedRef.current = pinned;
      userScrollIntentRef.current = false;
      // A frame queued while we were still following must not survive the
      // release: the reader owns the position now.
      if (!pinned) cancelFollow();
      setShowJump(!pinned);
      updateQuestionVisibility(el);
      // Keep the reading current while the reader is away from the tail, so a
      // transcript change can be measured against it. One read per frame: a
      // wheel burst fires far more scroll events than there are frames.
      if (pinned) {
        anchorRef.current = null;
      } else if (anchorFrameRef.current === undefined) {
        anchorFrameRef.current = requestAnimationFrame(() => {
          anchorFrameRef.current = undefined;
          const scrollerNow = scrollRef.current;
          if (!scrollerNow || pinnedRef.current) return;
          anchorRef.current = readAnchor(scrollerNow);
        });
      }
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) markUserScrollUp();
    };
    // Keyboard scrolling is a gesture too. Without this, the layout guard above
    // would swallow PageUp/ArrowUp presses that land just after a content
    // change, which is most of a streaming turn.
    const onKeyDown = (event: KeyboardEvent): void => {
      // ArrowUp/Home/PageUp inside a text field move the caret, not the feed.
      const target = event.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")
      )
        return;
      if (
        event.key === "PageUp" ||
        event.key === "ArrowUp" ||
        event.key === "Home" ||
        event.key === "PageDown" ||
        event.key === "End"
      ) {
        if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") {
          markUserScrollUp();
        }
      }
    };
    let touchY: number | undefined;
    const onTouchStart = (event: TouchEvent): void => {
      touchY = event.touches[0]?.clientY;
    };
    const onTouchMove = (event: TouchEvent): void => {
      const nextY = event.touches[0]?.clientY;
      if (touchY !== undefined && nextY !== undefined && nextY > touchY) markUserScrollUp();
      touchY = nextY;
    };
    // Dragging the scrollbar is a gesture too, and it is the one case the
    // layout guard would otherwise swallow during a busy turn. Only a press in
    // the scroller's own gutter counts: a click on a message is not a scroll.
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target !== el) return;
      if (event.offsetX >= el.clientWidth) markUserScrollUp();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    // Window-level: the page scroll keys act on the feed even while the composer
    // has focus, so the gesture must be seen wherever focus happens to be.
    window.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKeyDown);
      // A pending anchor read belongs to the old node's geometry.
      if (anchorFrameRef.current !== undefined) {
        cancelAnimationFrame(anchorFrameRef.current);
        anchorFrameRef.current = undefined;
      }
    };
  }, [scroller]);

  useEffect(() => {
    if (!firstQuestionId) {
      lastQuestionIdRef.current = undefined;
      setShowQuestionJump(false);
      return;
    }
    if (lastQuestionIdRef.current === firstQuestionId) return;
    lastQuestionIdRef.current = firstQuestionId;
    pinnedRef.current = false;
    setShowJump(true);
    requestAnimationFrame(() => focusQuestion());
  }, [firstQuestionId]);

  // Put the reader back on the line they were reading when the transcript
  // changes under a reader who is NOT following the tail.
  //
  // This is the other half of the send rule below: that one decides whether a
  // sent prompt re-attaches to the tail, and it deliberately keeps the place of
  // someone reading history. Keeping "the place" as a `scrollTop` number is what
  // broke: the replaced list can be taller or shorter above the viewport, so the
  // number survived while the content under it did not, and the reader was
  // thrown across the transcript. Runs before paint, so the correction is never
  // seen as the jump it prevents.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    const anchor = anchorRef.current;
    if (!el || !content || !anchor || pinnedRef.current) return;
    const node = content.querySelector<HTMLElement>(
      `.msg[data-message-id="${CSS.escape(anchor.id)}"]`,
    );
    // The anchored message left the transcript (revert, fork, pruning): there is
    // nothing honest to hold on to, so leave the position alone.
    if (!node) return;
    const elTop = el.getBoundingClientRect().top;
    const next = anchorCorrection({
      topBefore: anchor.top,
      topAfter: node.getBoundingClientRect().top - elTop,
      scrollTop: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
    });
    if (Math.abs(next - el.scrollTop) > 1) {
      el.scrollTop = next;
      // Ours, not the reader's: the echo must not be read as a gesture, nor as a
      // reading of where the reader moved to.
      writtenTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      lastMaxRef.current = el.scrollHeight - el.clientHeight;
      lastDistRef.current = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    }
    anchorRef.current = {
      id: anchor.id,
      top: node.getBoundingClientRect().top - el.getBoundingClientRect().top,
    };
  }, [sortedMessages]);

  // Glue to the bottom whenever the CONTENT or available viewport resizes while
  // pinned. This catches streaming growth, image loads, expanded details, and
  // composer/dock height changes. A reader who intentionally scrolled up is
  // never dragged along.
  useEffect(() => {
    if (!scroller || !contentNode) return;
    const el = scroller;
    const content = contentNode;
    const ro = new ResizeObserver(() => {
      // Content moved under a fixed viewport: a pending question card can go
      // below the fold with no scroll at all, so its affordance is recomputed
      // here and not only in the scroll handler.
      updateQuestionVisibility(el);
      if (!pinnedRef.current) return;
      scheduleFollow();
    });
    ro.observe(content);
    // Also watch the scroller itself: dock pills appearing/disappearing
    // change the feed height, which would otherwise leave you shy of the
    // latest after Jump.
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelFollow();
    };
  }, [scroller, contentNode]);

  // Follow appended content whenever the user remains pinned to the latest
  // message. This continues across the busy -> idle boundary so a final layout
  // change cannot leave a still-following reader just above the bottom.
  //
  // Deferred like the resize path: this effect fires on the commit that carries
  // a streamed delta, and a synchronous write here beat the reader's own
  // gesture whenever the two landed in the same frame. One scheduler, one
  // correction per frame, re-checked when the frame actually runs.
  useEffect(() => {
    // Stamp every content change: a clamp that arrives within the window is the
    // layout moving, not the reader (see `layoutRecent` in `resolveFeedScrollPin`).
    contentChangedAtRef.current = performance.now();
    if (pinnedRef.current) {
      scheduleFollow();
      setShowJump(false); // actively following → the pill must be hidden
    }
  }, [sortedMessages, busy]);

  // Land at the bottom when this session's transcript first arrives. Do NOT use
  // the oldest message id as the sentinel: replacing an optimistic `pending-*`
  // prompt with its real server id must not re-pin a reader who already moved
  // up while the first turn was streaming.
  const landedSessionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!sessionID || sortedMessages.length === 0) return;
    if (landedSessionRef.current === sessionID) return;
    landedSessionRef.current = sessionID;
    if (firstQuestionId) return;
    pinnedRef.current = true;
    setShowJump(false);
    scheduleFollow();
  }, [sessionID, sortedMessages.length, firstQuestionId]);

  /**
   * Exact, guarded scroll-to-bottom.
   *
   * Assigning `scrollTop = scrollHeight` over-assigns (the browser clamps)
   * and re-assigning every render combined with the browser's scroll
   * anchoring produced the end-of-feed jitter. Now: compute the real max,
   * skip entirely when already within 1px, and disable scroll anchoring on
   * the scroller via CSS.
   */
  function scrollToBottom(el: HTMLDivElement | null): void {
    if (!el) return;
    // Floor to an integer: at display zoom the raw max is fractional, and
    // assigning it made every write land ±1px off the browser's rounding,
    // which read back as "not at the end yet" → endless 1px re-writes
    // (the jitter). Floored target + 1px tolerance converges and stops.
    const max = Math.max(0, Math.floor(el.scrollHeight - el.clientHeight));
    if (Math.abs(el.scrollTop - max) > 1) {
      el.scrollTop = max;
      // Remember what we wrote so the scroll event it produces is recognised as
      // ours. Reading it back as a gesture is what re-armed follow mode after a
      // correction had already glued the reader to the tail.
      writtenTopRef.current = el.scrollTop;
    }
    lastScrollTopRef.current = el.scrollTop;
    // A correction lands on the tail by definition: that is the reader's
    // position from here on, whatever the content does next.
    lastDistRef.current = Math.max(0, max - el.scrollTop);
    lastMaxRef.current = el.scrollHeight - el.clientHeight;
  }

  /**
   * Follow the tail again, deliberately: the reader is back at the bottom (or
   * just acted in a way that means "show me what happens next").
   */
  function followTail(): void {
    pinnedRef.current = true;
    setShowJump(false);
    scheduleFollow();
  }

  /**
   * One correction per frame, for every writer (resize, delta commit, landing).
   * The frame re-checks follow mode when it RUNS: a reader who scrolled up
   * between the schedule and the frame must win.
   */
  function scheduleFollow(): void {
    if (followRafRef.current !== undefined) return;
    followRafRef.current = requestAnimationFrame(() => {
      followRafRef.current = undefined;
      if (!pinnedRef.current) return;
      scrollToBottom(scrollRef.current);
      const el = scrollRef.current;
      // The correction moved the viewport, so the question card's place moved
      // with it: recompute the affordance from the new position.
      if (el) updateQuestionVisibility(el);
    });
  }

  function cancelFollow(): void {
    if (followRafRef.current === undefined) return;
    cancelAnimationFrame(followRafRef.current);
    followRafRef.current = undefined;
  }

  // A newly sent prompt re-attaches the feed to the tail, because that is where
  // the reply will arrive - but only when the reader WAS at the tail before the
  // prompt landed (a long prompt adds its own height, and someone reading
  // history keeps their place; the pill already offers the way back). Sending
  // used to re-pin unconditionally, which yanked a reader out of history, and
  // the rule that replaced it trusted the live position, which a clamp or a
  // streamed delta rewrites without the reader moving at all.
  const lastMessage = sortedMessages[sortedMessages.length - 1];
  const lastPromptId =
    lastMessage && isUser(lastMessage) ? (lastMessage as { id: string }).id : undefined;
  useEffect(() => {
    if (!lastPromptId) return;
    const el = scrollRef.current;
    if (!el) return;
    if (!pinnedRef.current && !readerWasAtTail(lastDistRef.current)) {
      // Stay put, but make sure the way back is offered.
      setShowJump(true);
      return;
    }
    followTail();
  }, [lastPromptId]);

  const conversationTurns: AnyMessage[][] = [];
  for (const message of sortedMessages) {
    if (isUser(message) || conversationTurns.length === 0) conversationTurns.push([message]);
    else conversationTurns[conversationTurns.length - 1]!.push(message);
  }

  const inlineQuestions =
    pendingForms.length > 0 || trailingResolvedForms.length > 0 ? (
      <div className="inline-question-stack">
        {pendingForms.map((form, index) => (
          <div
            key={form.id}
            ref={index === 0 ? questionRef : undefined}
            className={`inline-question${index === 0 ? " first" : ""}`}
          >
            <FormCard form={form} onResolved={rememberResolvedForm} />
          </div>
        ))}
        {trailingResolvedForms.map((entry) => (
          <div className="resolved-question" key={entry.form.id}>
            <FormAnswerCard form={entry.form} values={entry.values} />
          </div>
        ))}
      </div>
    ) : null;

  // Above the empty-state return: a hook may not be skipped on a render.
  const finishedShells = useMemo(() => finishedShellIDs(messages), [messages]);

  if (sortedMessages.length === 0 && !busy && !pendingForms.length && !resolvedForms.length) {
    return (
      <div className="feed-scroll" ref={attachScroller}>
        <div className="feed-empty">
          <div className="feed-empty-icon">✦</div>
          <div className="feed-empty-title">Start a conversation</div>
          <div className="feed-empty-hint">
            Ask anything about this workspace: explain a file, fix a bug, or plan a feature. Your
            context is the open folder.
          </div>
        </div>
      </div>
    );
  }

  return (
    <FinishedShellsContext.Provider value={finishedShells}>
      <div className="feed-scroll" ref={attachScroller}>
        <div className="feed-content" ref={attachContent}>
          {(() => {
            const lastId = sortedMessages[sortedMessages.length - 1]?.id;
            return conversationTurns.map((turn, turnIndex) => (
              <section
                className={`conversation-turn${turnIndex > 0 ? " separated" : ""}`}
                key={turn[0]!.id}
                aria-label={isUser(turn[0]!) ? "Conversation turn" : undefined}
              >
                {turn.map((m) => (
                  <Fragment key={m.id}>
                    <MessageGroup
                      message={m}
                      busy={busy}
                      showReasoning={showReasoning}
                      shellToolCards={shellToolCards}
                      editToolCards={editToolCards}
                      fullShellOutput={fullShellOutput}
                      messageStats={messageStats}
                      isLast={m.id === lastId}
                      isLatestTurn={turnIndex === conversationTurns.length - 1}
                      onRetry={onRetry}
                      retryPendingLast={retryPendingLast}
                      retryNote={retryNote ?? null}
                      onCopyMessage={onCopyMessage}
                      onRegenerate={onRegenerate}
                      onEditMessage={onEditMessage}
                      onForkAt={onForkAt}
                      onSpeakMessage={onSpeakMessage}
                      userPlan={isUser(m) ? userPlanById.get((m as { id: string }).id) : undefined}
                      suppressQuestions={suppressQuestions}
                      onAnswer={onAnswer}
                      onOpenSubagents={onOpenSubagents}
                      compactionText={compactionText}
                      turnChanges={turnChanges}
                      onReviewTurnChanges={onReviewTurnChanges}
                    />
                    {positionedResolvedForms
                      .filter((entry) => entry.afterMessageId === m.id)
                      .map((entry) => (
                        <div className="resolved-question" key={entry.form.id}>
                          <FormAnswerCard form={entry.form} values={entry.values} />
                        </div>
                      ))}
                  </Fragment>
                ))}
              </section>
            ));
          })()}
          {inlineQuestions}
          {/* Visual only: the live region in App already says "OpenCode is
              working", so this node would be a second, emptier announcement. */}
          {busy && <div className="streaming-caret" aria-hidden="true" />}

          {/* Transient run-state rows — in the transcript so they scroll with
            history and resolve away naturally (no dock pills). */}
          {busy && retryInfo && (
            <div className="sys-row" role="status">
              <span className="retry-pill">
                ↻ retrying
                {retryInfo.attempt ? ` (attempt ${retryInfo.attempt})` : ""}
                {retryInfo.message ? `: ${truncate(retryInfo.message, 120)}` : ""}
              </span>
              {retryInfo.action?.link && (
                <a
                  onClick={(e) => {
                    e.preventDefault();
                    const url = retryInfo.action?.link;
                    if (url) void rpc.call("url.open", { url }).catch(() => undefined);
                  }}
                  style={{ color: "var(--oc2-link)", cursor: "pointer" }}
                >
                  {retryInfo.action.label ?? "Open"}
                </a>
              )}
            </div>
          )}
          {compacting && !compactionText?.trim() && (
            <div className="sys-row" role="status">
              <span className="retry-pill">↻ compacting context…</span>
            </div>
          )}

          {/* Pending follow-ups: delivery-aware ghosts of messages waiting to
            enter the current run or run after it. */}
          {(queued ?? []).map((q) => {
            const delivery = q.delivery ?? "queue";
            const steering = delivery === "steer";
            return (
              <div key={q.id} className={`msg-user queued ${delivery}`}>
                {q.files && q.files.length > 0 && (
                  <div className="user-files">
                    {q.files.map((f, i) => (
                      <AttachmentChip
                        key={i}
                        file={{
                          uri: f.uri,
                          name: f.name,
                          mime: f.mime,
                          preview:
                            f.mime?.startsWith("image/") && f.uri.startsWith("data:image/")
                              ? f.uri
                              : undefined,
                        }}
                      />
                    ))}
                  </div>
                )}
                <div className="queued-body">
                  <span
                    className={`queued-badge ${delivery}`}
                    title={
                      steering
                        ? "Steering: enters the current run at the next safe point"
                        : "Queued: waits until the current run ends"
                    }
                    aria-label={steering ? "Steering into the current run" : "Queued for later"}
                  >
                    <span aria-hidden>{steering ? "↪" : "⏳"}</span>
                    <span>{steering ? "Steering" : "Queued"}</span>
                  </span>
                  <span
                    className="queued-text"
                    title={onQueuedOpen ? "Open follow-up inbox" : undefined}
                    onClick={() => onQueuedOpen?.()}
                  >
                    {truncate(
                      q.text ??
                        (q.files?.length
                          ? `📎 ${q.files.length} attachment${q.files.length === 1 ? "" : "s"}`
                          : "(attachment)"),
                      140,
                    )}
                  </span>
                  {onUnqueue && (
                    <button
                      type="button"
                      className="queued-x"
                      title="Remove waiting follow-up"
                      onClick={() => onUnqueue(q.id)}
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {(showJump || showQuestionJump) && (
          <div className="feed-jump-stack">
            {showQuestionJump && (
              <button
                type="button"
                className="jump question-jump"
                aria-label="Jump to pending question"
                onClick={focusQuestion}
              >
                ↑ Jump to question
              </button>
            )}
            {showJump && (
              <button
                type="button"
                className="jump"
                onClick={() => {
                  const el = scrollRef.current;
                  pinnedRef.current = true;
                  setShowJump(false);
                  scrollToBottom(el);
                  if (el) lastScrollTopRef.current = el.scrollTop;
                }}
              >
                ↓ Jump to latest
              </button>
            )}
          </div>
        )}
      </div>
    </FinishedShellsContext.Provider>
  );
}

type MessagePart = MessagePartText | MessagePartReasoning | MessagePartTool;
type MessagePartEntry =
  | { kind: "part"; key: string; part: MessagePart }
  | { kind: "exploration"; key: string; parts: MessagePartTool[] };

const EXPLORATION_TOOLS = new Set(["read", "glob", "grep"]);

function isExplorationPart(part: MessagePart): part is MessagePartTool {
  return part.type === "tool" && EXPLORATION_TOOLS.has(part.name.toLowerCase());
}

/**
 * A finished background job, collapsed to one row.
 *
 * The completion note holds the job's entire body and the daemon resumes the
 * turn right after it, so rendering every line buried whatever the reader was
 * doing. The collapsed row carries what finished, how it ended and the last line
 * of output; the body is one click away, bounded by `outputTail` so a huge log
 * cannot lock the render.
 */
function BackgroundDoneNote({
  note,
}: {
  note: Extract<SyntheticNote, { kind: "background-done" }>;
}) {
  const summary = noteSummary(note);
  const [expanded, setExpanded] = useState(false);
  if (!summary) return null;
  const meta = [summary.subject, summary.outcome]
    .filter((v): v is string => Boolean(v))
    .join(" · ");
  const toggleLabel = expanded
    ? "hide output"
    : summary.hidden > 0
      ? `show all ${note.lines.length} lines`
      : "show full line";
  return (
    <article className="msg note note-background-done" data-status="synthetic">
      <div className="note-head">
        <span className="note-label">{summary.label}</span>
        {meta.length > 0 && (
          <span className="note-outcome" title={summary.subject}>
            {meta}
          </span>
        )}
      </div>
      {(summary.preview !== undefined || summary.expandable) && (
        <div className="note-preview-row">
          {summary.hidden > 0 && <span className="note-more">+{summary.hidden} earlier lines</span>}
          {summary.preview !== undefined && <code className="note-preview">{summary.preview}</code>}
          {summary.expandable && (
            <button
              type="button"
              className="note-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
            >
              {toggleLabel}
            </button>
          )}
        </div>
      )}
      {expanded && <pre className="note-body">{outputTail(note.lines.join("\n"), 400)}</pre>}
    </article>
  );
}

/** Match the TUI's adjacent exploration grouping, without grouping aliases or edits. */
function groupMessageParts(parts: readonly MessagePart[]): MessagePartEntry[] {
  const entries: MessagePartEntry[] = [];
  for (let index = 0; index < parts.length;) {
    const part = parts[index]!;
    const partKey = part.type === "tool" ? `tool:${part.id}` : `part:${index}`;
    if (!isExplorationPart(part)) {
      entries.push({
        kind: "part",
        key: partKey,
        part,
      });
      index++;
      continue;
    }

    const grouped = [part];
    let next = index + 1;
    while (next < parts.length) {
      const candidate = parts[next];
      if (!candidate || !isExplorationPart(candidate)) break;
      grouped.push(candidate);
      next++;
    }
    entries.push({
      kind: "exploration",
      key: `exploration:${grouped[0]!.id}`,
      parts: grouped,
    });
    index = next;
  }
  return entries;
}

function explorationLabel(parts: readonly MessagePartTool[]): string {
  const counts = new Map<string, number>();
  for (const part of parts) {
    const name = part.name.toLowerCase();
    const label = name === "glob" || name === "grep" ? "search" : name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(
      ([name, count]) =>
        `${count} ${count === 1 ? name : name === "search" ? "searches" : `${name}s`}`,
    )
    .join(", ");
}

function explorationComplete(parts: readonly MessagePartTool[]): boolean {
  return parts.every((part) => part.state.status === "completed" || part.state.status === "error");
}

function ExplorationGroup({
  parts,
  shellToolCards,
  editToolCards,
  isLatestTurn,
  fullShellOutput,
  suppressQuestions,
  onAnswer,
}: {
  parts: MessagePartTool[];
  shellToolCards: ToolCardMode;
  editToolCards: ToolCardMode;
  isLatestTurn: boolean;
  fullShellOutput: boolean;
  suppressQuestions?: boolean;
  onAnswer?: (text: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const complete = explorationComplete(parts);
  const label = `${complete ? "Explored" : "Exploring"} · ${explorationLabel(parts)}`;

  return (
    <div
      className={`tool-card kind-read exploration-group ${complete ? "st-completed" : "st-running"}`}
      data-status={complete ? "completed" : "running"}
      role="group"
      aria-label={label}
    >
      <button
        type="button"
        className="tool-head exploration-group-head"
        aria-expanded={expanded}
        title={expanded ? "Hide exploration tools" : "Show exploration tools"}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="exploration-group-icon" aria-hidden>
          {complete ? "→" : "✱"}
        </span>
        <span className="exploration-group-label">{label}</span>
        <span className={`chev exploration-group-chevron${expanded ? " open" : ""}`} aria-hidden>
          ▸
        </span>
      </button>
      {expanded && (
        <div className="exploration-group-body">
          {parts.map((part) => (
            <ToolCard
              key={part.id}
              part={part}
              shellToolCards={shellToolCards}
              editToolCards={editToolCards}
              isLatestTurn={isLatestTurn}
              fullShellOutput={fullShellOutput}
              suppressQuestions={suppressQuestions}
              onAnswer={onAnswer}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function MessageGroup({
  message,
  busy,
  turnChanges,
  onReviewTurnChanges,
  showReasoning,
  shellToolCards,
  editToolCards,
  fullShellOutput,
  messageStats,
  isLast,
  isLatestTurn,
  onRetry,
  retryPendingLast,
  retryNote,
  onCopyMessage,
  onRegenerate,
  onEditMessage,
  onForkAt,
  onSpeakMessage,
  userPlan,
  suppressQuestions,
  onAnswer,
  onOpenSubagents,
  compactionText,
}: {
  message: AnyMessage;
  /** Files the current turn wrote to; only the last group renders the chip. */
  turnChanges?: TurnChange[];
  /** Opens those files in VS Code's changes editor. */
  onReviewTurnChanges?: () => void;
  busy: boolean;
  showReasoning: "hide" | "collapsed" | "expanded";
  shellToolCards: ToolCardMode;
  editToolCards: ToolCardMode;
  fullShellOutput: boolean;
  messageStats: boolean;
  isLast: boolean;
  /** True for every group inside the newest turn (drives `latest` card mode). */
  isLatestTurn: boolean;
  onRetry?: () => void;
  retryPendingLast?: boolean;
  retryNote?: string | null;
  onCopyMessage?: (m: AnyMessage) => void;
  onRegenerate?: () => void;
  onEditMessage?: (text: string) => void;
  onForkAt?: (messageID: string) => void;
  onSpeakMessage?: (text: string) => void;
  userPlan?: "plan" | "build";
  suppressQuestions?: boolean;
  onAnswer?: (text: string) => void;
  onOpenSubagents?: (sessionID?: string) => void;
  compactionText?: string;
}) {
  if (isUser(message)) {
    // A voice call sends its requests as Voice delegation prompts, and shown raw
    // they are a header plus JSON. Render them the way every other OpenCode
    // client does: the agent's framing (or what was said) under a small Voice
    // label. Detection is the prompt text itself, so it survives reloads and
    // sessions made by the phone.
    const voice = parseVoiceDelegation(message.text ?? "");
    const shown = voice ? describeVoiceDelegation(voice) : message.text;
    return (
      <article className="msg user" data-message-id={message.id}>
        {message.files && message.files.length > 0 && (
          <div className="user-files">
            {message.files.map((f, i) => (
              <AttachmentChip key={i} file={{ uri: f.uri, name: f.name }} />
            ))}
          </div>
        )}
        <div
          className="bubble"
          dir="auto"
          {...(userPlan === "plan"
            ? { "data-plan": "plan" }
            : userPlan === "build"
              ? { "data-plan": "build" }
              : {})}
        >
          {voice ? (
            <div className="voice-delegation" title={voice.raw}>
              <span className="voice-label">Voice</span>
              <span className="voice-text">{shown}</span>
            </div>
          ) : (
            shown
          )}
        </div>
        <MessageActions
          // Copy what is on screen, not the raw prompt: the same rule the iOS,
          // desktop and web clients follow for a Voice message.
          onCopy={
            shown && onCopyMessage ? () => onCopyMessage({ ...message, text: shown }) : undefined
          }
          onEdit={onEditMessage ? () => onEditMessage(message.text) : undefined}
          onFork={onForkAt && message.id ? () => onForkAt(message.id) : undefined}
        />
      </article>
    );
  }
  if (!isAssistant(message)) {
    // Deliberate rendering for V2 meta message types (system, compaction,
    // skill, shell, agent/model selected, location switched) — shown as a
    // quiet status line instead of being dropped.
    const label: Record<string, string> = {
      system: "system",
      compaction: "context compacted",
      skill: "skill ran",
      shell: "shell command",
      // real payload types (SDK + live): *-switched; older betas used *-selected
      "agent-switched": "agent switched",
      "agent-selected": "agent switched",
      "location-switched": "location switched",
    };
    const type =
      typeof (message as { type?: string }).type === "string"
        ? (message as { type: string }).type
        : "";
    if (type.length === 0) return null;
    // Compaction gets a real card, not a status line: the server streams the
    // summary while it works, so render it like the TUI does.
    if (type === "compaction") {
      return (
        <article className="msg compaction">
          <CompactionBlock
            message={message as unknown as CompactionLike}
            liveText={compactionText}
            showReasoning={showReasoning}
          />
        </article>
      );
    }
    // Synthetic messages are usually token-less checkpoint markers (compaction
    // bookkeeping) and render nothing. The exception is background work: the
    // daemon notes what it moved out of the way, and notes again when a moved
    // command finishes (that note is what resumes the run, so a user who saw
    // nothing would watch a turn start for no visible reason). The move note is
    // a short list of jobs; the completion note carries a whole log and is
    // collapsed to one row.
    if (type === "synthetic") {
      const note = describeSynthetic(message);
      if (!note) return null;
      if (note.kind === "background-done") return <BackgroundDoneNote note={note} />;
      return (
        <article className={`msg note note-${note.kind}`} data-status="synthetic">
          <span className="note-label">Moved to the background</span>
          {note.lines.length > 0 && (
            <ul className="note-lines">
              {note.lines.map((line, index) => (
                <li key={`${index}:${line}`}>
                  <code>{line}</code>
                </li>
              ))}
            </ul>
          )}
        </article>
      );
    }
    // Model/agent switches are reflected in the header/StatusStrip — no chat noise.
    if (["model-switched", "model-selected", "agent-switched", "agent-selected"].includes(type))
      return null;
    // Only genuine system reminder rows are suppressed; ordinary transcript text
    // that happens to contain the phrase is user/agent content and stays.
    if (type === "system") {
      const raw =
        typeof (message as unknown as { text?: unknown }).text === "string"
          ? (message as unknown as { text: string }).text
          : "";
      if (raw && /<system-reminder>|You are (?:in|NO LONGER in)\b/i.test(raw)) return null;
    }
    return (
      <article className="msg meta" title={type}>
        <span className="meta-label">{label[type] ?? type}</span>
      </article>
    );
  }

  const visibleContent =
    message.content?.filter(
      (p) =>
        !(
          typeof (p as { text?: unknown }).text === "string" &&
          /<system-reminder>/i.test((p as { text: string }).text)
        ),
    ) ?? [];
  const contentEntries = groupMessageParts(visibleContent);
  const speakText = visibleContent
    .map((part) => {
      const record = part as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter((text) => text.trim().length > 0)
    .join("\n\n")
    .trim();

  return (
    <article className="msg assistant" data-message-id={message.id}>
      <header
        className="msg-head"
        title={message.model?.id ? `Model: ${message.model.id}` : undefined}
      >
        <span className="msg-role">OpenCode</span>
        {message.agent && <span>{message.agent}</span>}
        {message.model?.id && <span className="msg-model">{message.model.id}</span>}
      </header>
      {contentEntries.map((entry) =>
        entry.kind === "exploration" ? (
          <ExplorationGroup
            key={`${message.id}:${entry.key}`}
            parts={entry.parts}
            shellToolCards={shellToolCards}
            editToolCards={editToolCards}
            isLatestTurn={isLatestTurn}
            fullShellOutput={fullShellOutput}
            suppressQuestions={suppressQuestions}
            onAnswer={onAnswer}
          />
        ) : (
          <Part
            key={`${message.id}:${entry.key}`}
            part={entry.part}
            busy={busy}
            showReasoning={showReasoning}
            shellToolCards={shellToolCards}
            editToolCards={editToolCards}
            isLatestTurn={isLatestTurn}
            fullShellOutput={fullShellOutput}
            suppressQuestions={suppressQuestions}
            onAnswer={onAnswer}
            onOpenSubagents={onOpenSubagents}
          />
        ),
      )}
      <MessageActions
        onCopy={onCopyMessage ? () => onCopyMessage(message) : undefined}
        onReview={
          isLast && onReviewTurnChanges && turnChanges && turnChanges.length > 0
            ? onReviewTurnChanges
            : undefined
        }
        reviewLabel={`Review ${turnChanges?.length ?? 0} changed file${
          turnChanges?.length === 1 ? "" : "s"
        }`}
        onRegenerate={isLast ? onRegenerate : undefined}
        onSpeak={onSpeakMessage && speakText ? () => onSpeakMessage(speakText) : undefined}
      />
      {messageStats && (message.cost !== undefined || message.tokens !== undefined) && (
        <footer className="msg-foot">
          {message.tokens && (
            <span
              title={`input ${message.tokens.input} · output ${message.tokens.output} · reasoning ${message.tokens.reasoning} · cache read ${message.tokens.cache?.read ?? 0} · cache write ${message.tokens.cache?.write ?? 0}`}
            >
              ↑{formatTokens(message.tokens.input)} ↓{formatTokens(message.tokens.output)}
              {message.tokens.reasoning > 0 ? ` ✻${formatTokens(message.tokens.reasoning)}` : ""}
            </span>
          )}
          {message.cost !== undefined && <span>{formatCost(message.cost)}</span>}
        </footer>
      )}
      {message.error != null &&
        !isTransientNetworkError(message.error) &&
        (isExpectedInterruption(message) ? (
          // Only a live hand-back/Stop deserves the "interrupted" status note:
          // the moment a newer message exists (the answer, or the next turn)
          // the note is stale history and disappears. Real failures below.
          isLast ? (
            <div className="sys-row" role="status">
              <span className="retry-pill">↷ turn interrupted</span>
            </div>
          ) : null
        ) : (
          <pre className="tool-error">{stringifyError(message.error)}</pre>
        ))}
      {isTransientNetworkError(message.error) && (
        <pre className="tool-error" style={{ opacity: 0.7 }}>
          Connection briefly dropped, retrying automatically.{" "}
          {stripVerboseHint(String((message.error as { message?: string })?.message ?? ""))}
        </pre>
      )}
      {(() => {
        // In-chat retry affordance attached to THIS message: shows only while
        // it is the newest one, then scrolls away as history grows.
        // Transient network errors (ECONNRESET) are non-retryable via manual chip — server auto-retry handles them.
        const failed =
          assistantFailed(message) &&
          !isTransientNetworkError(message.error) &&
          !isExpectedInterruption(message);
        const showButton =
          !busy &&
          isLast &&
          (failed || (!!retryPendingLast && !!onRetry && !isTransientNetworkError(message.error)));
        const showNote = busy && isLast && !!retryNote;
        if ((!showButton || !onRetry) && !showNote) return null;
        return (
          <div className="msg-retry">
            {showNote && <span className="retry-pill">{retryNote}</span>}
            {showButton && onRetry && (
              <button
                type="button"
                className="chip on"
                title={
                  message.error != null &&
                  typeof message.error === "object" &&
                  "message" in message.error &&
                  typeof message.error.message === "string"
                    ? `${message.error.message}. Click to send the last prompt again.`
                    : "The last prompt failed. Click to send it again."
                }
                onClick={onRetry}
              >
                ↻ Retry
              </button>
            )}
          </div>
        );
      })()}
    </article>
  );
}

function MessageActions({
  onCopy,
  onEdit,
  onReview,
  reviewLabel = "Review changes",
  onRegenerate,
  onFork,
  onSpeak,
}: {
  onCopy?: () => void;
  onEdit?: () => void;
  onReview?: () => void;
  reviewLabel?: string;
  onRegenerate?: () => void;
  /** Fork the session so this message is the last one carried over. */
  onFork?: () => void;
  /** Read this reply aloud through the daemon's speech model. */
  onSpeak?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const actions = [
    onEdit ? { label: "Edit and resend", run: onEdit } : undefined,
    onCopy ? { label: "Copy", run: onCopy } : undefined,
    onSpeak ? { label: "Read aloud", run: onSpeak } : undefined,
    onReview ? { label: reviewLabel, run: onReview } : undefined,
    onRegenerate ? { label: "Regenerate response", run: onRegenerate } : undefined,
    onFork ? { label: "Fork from here", run: onFork } : undefined,
  ].filter((action): action is { label: string; run: () => void } => Boolean(action));

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (actions.length === 0) return null;
  return (
    <div className="message-actions msg-actions" ref={rootRef}>
      <button
        type="button"
        className={`iconbtn message-action-trigger${open ? " active" : ""}`}
        title="Message actions"
        aria-label="Message actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="overflow" />
      </button>
      {open && (
        <div className="menu message-action-menu" role="menu">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                action.run();
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function handleFileClick(e: React.MouseEvent) {
  const target = e.target as HTMLElement;
  // 0) markdown code-block copy button (injected by renderMarkdown)
  const copyBtn = target.closest(".md-copy");
  if (copyBtn) {
    e.preventDefault();
    const block = copyBtn.closest(".md-code");
    const code = block?.querySelector("pre code") ?? block?.querySelector("pre");
    const text = (code?.textContent ?? "").replace(/\n$/, "");
    if (text) {
      void rpc.call("transcript.copy", { markdown: text }).catch(() => undefined);
      copyBtn.textContent = "copied";
      window.setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = "copy";
      }, 1200);
    }
    return;
  }
  // 1) markdown links <a href="...">
  const anchor = target.closest("a") as HTMLAnchorElement | null;
  if (anchor) {
    const raw = (anchor.getAttribute("href") ?? "").trim();
    if (!raw) return;
    if (/^https?:\/\//i.test(raw) || /^mailto:/i.test(raw) || /^vscode:/i.test(raw)) {
      e.preventDefault();
      void rpc.call("url.open", { url: raw }).catch(() => undefined);
      return;
    }
    // everything else is a file-like href (relative path, file://)
    e.preventDefault();
    let p = raw.replace(/^file:\/\//, "");
    try {
      p = decodeURIComponent(p);
    } catch {}
    if (p) void rpc.call("file.open", { path: p }).catch(() => undefined);
    return;
  }
  // 2) inline <code> file paths like `src/foo.ts:12` — only file-like code is clickable
  const code = target.closest("code");
  if (code) {
    const txt = (code.textContent ?? "").trim();
    if (isFileLikeCode(txt)) {
      e.preventDefault();
      const m = txt.match(/^(.+?)(?::\d+.*)?$/);
      const p = m ? m[1] : txt;
      void rpc.call("file.open", { path: p }).catch(() => undefined);
    }
  }
}

const MarkdownText = memo(function MarkdownText({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <div
      className="md"
      dir="auto"
      onClick={handleFileClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function Part(props: {
  part: MessagePartText | MessagePartReasoning | MessagePartTool;
  busy: boolean;
  showReasoning: "hide" | "collapsed" | "expanded";
  shellToolCards: ToolCardMode;
  editToolCards: ToolCardMode;
  isLatestTurn: boolean;
  fullShellOutput: boolean;
  suppressQuestions?: boolean;
  onAnswer?: (text: string) => void;
  onOpenSubagents?: (sessionID?: string) => void;
}) {
  const {
    part,
    busy,
    showReasoning,
    shellToolCards,
    editToolCards,
    isLatestTurn,
    fullShellOutput,
    suppressQuestions,
    onAnswer,
    onOpenSubagents,
  } = props as {
    part: MessagePartText | MessagePartReasoning | MessagePartTool;
    busy: boolean;
    showReasoning: "hide" | "collapsed" | "expanded";
    shellToolCards: ToolCardMode;
    editToolCards: ToolCardMode;
    isLatestTurn: boolean;
    fullShellOutput: boolean;
    suppressQuestions?: boolean;
    onAnswer?: (text: string) => void;
    onOpenSubagents?: (sessionID?: string) => void;
  };
  if (part.type === "text") {
    return <MarkdownText text={part.text} />;
  }
  if (part.type === "reasoning") {
    if (showReasoning === "hide") return null;
    return <Reasoning text={part.text} defaultOpen={showReasoning === "expanded"} busy={busy} />;
  }
  if (part.type === "tool") {
    return (
      <ToolCard
        part={part}
        shellToolCards={shellToolCards}
        editToolCards={editToolCards}
        isLatestTurn={isLatestTurn}
        fullShellOutput={fullShellOutput}
        suppressQuestions={suppressQuestions}
        onAnswer={onAnswer}
        onOpenSubagents={onOpenSubagents}
      />
    );
  }
  return null;
}

/**
 * The `compaction` message the server persists (and streams into): the summary
 * is the text the TUI shows while the context is being compacted.
 */
interface CompactionLike {
  id?: string;
  status?: string;
  reason?: string;
  summary?: string;
  recent?: string;
  cost?: number;
  tokens?: { input?: number; output?: number };
  error?: { message?: string; type?: string } | undefined;
}

/**
 * Compaction rendered the way the TUI renders it: the summary streams into an
 * open block while the server works, then the block collapses to a single
 * line. The persisted `summary` is the source of truth; `liveText` covers the
 * window before the snapshot catches up.
 */
function CompactionBlock({
  message,
  liveText,
  showReasoning,
}: {
  message: CompactionLike;
  liveText?: string;
  /** `hide` keeps the one-line status but drops the summary body. */
  showReasoning: "hide" | "collapsed" | "expanded";
}) {
  const status = typeof message.status === "string" ? message.status : "completed";
  const failed = status === "failed";
  const busy = status === "running";
  const text = liveCompactionText(message.summary, liveText);
  const [open, setOpen] = useState(busy);
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (busy) {
      wasBusy.current = true;
      if (text.trim()) setOpen(true);
      return;
    }
    // Collapse when the run ends; the user can still reopen it.
    if (wasBusy.current) {
      wasBusy.current = false;
      setOpen(false);
    }
  }, [busy, text]);

  const label = failed
    ? "context compaction failed"
    : busy
      ? "compacting context"
      : "context compacted";
  const meta: string[] = [];
  if (message.reason === "auto" || message.reason === "manual") meta.push(message.reason);
  if (typeof message.tokens?.input === "number" && message.tokens.input > 0) {
    meta.push(`in ${formatTokens(message.tokens.input)}`);
  }
  if (typeof message.tokens?.output === "number" && message.tokens.output > 0) {
    meta.push(`out ${formatTokens(message.tokens.output)}`);
  }
  if (typeof message.cost === "number" && message.cost > 0) meta.push(formatCost(message.cost));
  const errorText =
    failed && typeof message.error?.message === "string" ? message.error.message : undefined;

  return (
    <details
      className="reasoning compaction"
      data-busy={busy ? "true" : "false"}
      data-status={failed ? "failed" : busy ? "running" : "completed"}
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary>
        {label}
        {meta.length > 0 && <span className="compaction-meta">{meta.join(" · ")}</span>}
        {busy && <span className="reasoning-caret" aria-hidden />}
      </summary>
      {showReasoning !== "hide" &&
        (text.trim() ? (
          <div className="reasoning-body">{text}</div>
        ) : (
          <div className="reasoning-body compaction-empty">
            {busy ? "waiting for the compaction summary…" : "no summary was recorded"}
          </div>
        ))}
      {errorText && showReasoning !== "hide" && (
        <div className="reasoning-body compaction-error">{errorText}</div>
      )}
    </details>
  );
}

function Reasoning({
  text,
  defaultOpen,
  busy,
}: {
  text: string;
  defaultOpen: boolean;
  busy: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // The setting alone decides the initial state: `collapsed` means collapsed
  // while the step streams and after it ends, and a click is the only thing
  // that opens a block. `busy` used to force it open, which reopened every
  // reasoning block in the transcript (Feed passes the session-wide flag to
  // every message) and undid a manual collapse on each delta. It now drives the
  // "streaming" label and the caret only.
  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);
  if (!text.trim()) return null;
  return (
    <details
      className="reasoning"
      data-busy={busy ? "true" : "false"}
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary>
        thinking{busy ? " · streaming" : ""}
        {busy && <span className="reasoning-caret" aria-hidden />}
      </summary>
      <div className="reasoning-body">{text}</div>
    </details>
  );
}

const SHELL_TOOLS = new Set(["bash", "shell", "terminal", "exec", "command", "powershell"]);
// EDIT_TOOLS lives in `lib/turnChanges` so the feed's classification and the
// turn-to-files attribution cannot drift apart.
const READ_TOOLS = new Set([
  "read",
  "read_file",
  "view",
  "open",
  "grep",
  "search",
  "find",
  "glob",
  "glob_search",
  "list",
  "ls",
  "cat",
  "glob_files",
  "file_search",
]);

/**
 * Tools that are neither risky nor semantically interesting on their own:
 * wrappers, bookkeeping and external reads. They render with a neutral head
 * tint so they read as tool cards without adding a colour to the feed.
 */
const NEUTRAL_TOOLS = new Set([
  "execute",
  "skill",
  "task",
  "todo",
  "todowrite",
  "todoread",
  "batch",
  "agent",
  "webfetch",
  "websearch",
]);

type ToolKind = "read" | "edit" | "shell" | "question" | "neutral" | "unknown";

/** Hover description for the (colour-only) kind indicator. */
const KIND_TITLE: Record<ToolKind, string> = {
  read: "Read · inspects files, no changes",
  edit: "Edit · writes to files",
  shell: "Shell · runs commands",
  question: "Question · waiting for your answer",
  neutral: "Tool call",
  unknown: "Tool call · unrecognized tool",
};

function toolKind(name: string): ToolKind {
  const n = name.toLowerCase();
  if (n === "question") return "question";
  if (NEUTRAL_TOOLS.has(n)) return "neutral";
  if (SHELL_TOOLS.has(n)) return "shell";
  if (isEditTool(n)) return "edit";
  if (READ_TOOLS.has(n) || /read|grep|find|glob|search|list/.test(n)) return "read";
  return "unknown";
}

type ToolPart = MessagePartTool;

/** One nested MCP tool call inside a CodeMode `execute` run. */
interface CodeModeCall {
  tool?: string;
  status?: string;
  input?: unknown;
}

function extractCodeModeState(part: ToolPart): {
  code?: string;
  calls: CodeModeCall[];
} {
  const st = part.state as {
    status: string;
    input?: Record<string, unknown> | string;
    metadata?: { [k: string]: unknown };
  };
  let raw = st.input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      raw = { code: raw };
    }
  }
  const code =
    typeof (raw as { code?: unknown })?.code === "string"
      ? (raw as { code: string }).code
      : undefined;
  const callsRaw = st.metadata?.toolCalls;
  const calls = Array.isArray(callsRaw) ? (callsRaw as CodeModeCall[]) : [];
  return { code, calls };
}

/**
 * Minimal JS tokenizer for display purposes — keywords, strings, numbers,
 * comments, and tool namespace calls get distinct colors. Purely cosmetic.
 */
function renderHighlightedCode(code: string): React.ReactNode[] {
  const tokens: Array<{ cls?: string; text: string }> = [];
  const re =
    /(\/\/[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(const|let|var|function|return|await|async|for|of|in|if|else|while|try|catch|throw|new|typeof|null|undefined|true|false)\b|\b(\d+(?:\.\d+)?)\b/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    if (m.index > last) tokens.push({ text: code.slice(last, m.index) });
    if (m[1]) tokens.push({ cls: "cm-com", text: m[0] });
    else if (m[2]) tokens.push({ cls: "cm-str", text: m[0] });
    else if (m[3]) tokens.push({ cls: "cm-kw", text: m[0] });
    else tokens.push({ cls: "cm-num", text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < code.length) tokens.push({ text: code.slice(last) });
  return tokens.map((t, i) =>
    t.cls ? (
      <span key={i} className={t.cls}>
        {t.text}
      </span>
    ) : (
      <span key={i}>{t.text}</span>
    ),
  );
}

/** Split an execute result into its value part and the trailing Logs block. */
function splitLogs(output: string): { value: string; logs?: string } {
  const idx = output.indexOf("\n\nLogs:\n");
  if (idx === -1) return { value: output };
  return { value: output.slice(0, idx), logs: output.slice(idx + 8) };
}

function ToolOutput({
  text,
  terminal = false,
  full = false,
  error = false,
}: {
  text: string;
  terminal?: boolean;
  full?: boolean;
  error?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const clipped = !full && text.length > 4000;
  return (
    <>
      <pre
        className={`tool-out${terminal ? " terminal" : ""}${full ? " full" : ""}${error ? " tool-error" : ""}`}
        onClick={handleFileClick}
      >
        {clipped && !expanded ? truncate(text, 4000) : text}
      </pre>
      {clipped && (
        <button
          type="button"
          className="chip tool-output-more"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

/**
 * Output of a tool that is still running.
 *
 * Shows the tail, not the head: a running command's interesting part is what it
 * just printed, and `ToolOutput`'s "Show more" would keep the first 4000 chars
 * of a build log on screen. The pane follows the newest line only while the
 * reader is already at the bottom, so scrolling up to read does not get yanked.
 */
function LiveToolOutput({ text, terminal }: { text: string; terminal: boolean }) {
  const ref = useRef<HTMLPreElement | null>(null);
  const pinnedRef = useRef(true);
  const tail = outputTail(text, 300);
  useEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [tail]);
  return (
    <pre
      ref={ref}
      className={`tool-out${terminal ? " terminal" : ""}`}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinnedRef.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
      }}
      onClick={handleFileClick}
    >
      {tail}
    </pre>
  );
}

function CodeModeCard({ part }: { part: ToolPart }) {
  const { code, calls } = extractCodeModeState(part);
  const status = part.state.status;
  const [expanded, setExpanded] = useState(status !== "completed");

  useEffect(() => {
    if (status === "completed") setExpanded(false);
  }, [status]);

  // Result / live output panes.
  let value = "";
  let logs: string | undefined;
  let error: string | undefined;
  if (status === "completed") {
    const texts = (part.state as { content?: Array<{ type: string; text?: string }> }).content
      ?.filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    const split = splitLogs(texts ?? "");
    value = split.value;
    logs = split.logs;
  } else if (status === "error") {
    error = (part.state as { error?: { message?: string } }).error?.message ?? "execution failed";
  }

  return (
    <div className={`tool-card kind-neutral st-${status} codemode`}>
      <button
        type="button"
        className="tool-head"
        title={KIND_TITLE.neutral}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className={`chev${expanded ? " open" : ""}`}>▸</span> ⚡ Code Mode{" "}
        <span className="micro">
          {calls.length > 0 ? `· ${calls.length} tool call${calls.length === 1 ? "" : "s"}` : ""}
        </span>
      </button>
      {expanded && (
        <div className="tool-body">
          {code !== undefined && (
            <pre className="tool-cmd codemode-code">
              <code>{renderHighlightedCode(code)}</code>
            </pre>
          )}
          {calls.length > 0 && (
            <div className="codemode-calls">
              {calls.map((c, i) => (
                <div key={i} className="codemode-call">
                  <span className={`call-dot ${c.status ?? "pending"}`} />
                  <code>{c.tool}</code>
                </div>
              ))}
            </div>
          )}
          {(value || error) && <ToolOutput text={error ?? value} terminal error={Boolean(error)} />}
          {logs && (
            <>
              <div className="micro" style={{ marginTop: 4 }}>
                Sandbox output
              </div>
              <ToolOutput text={logs} terminal />
            </>
          )}
          {status === "running" && !calls.length && (
            <div className="micro">…executing sandboxed program</div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A dispatched subagent as a launcher instead of an expandable tool card.
 * The prompt and the run's output are the inspector's job (it streams the child
 * session's own tail), so the card only names the run and jumps to it —
 * preselected on the child session the part points at when it carries one.
 */
function SubagentCard({ part, onOpen }: { part: ToolPart; onOpen?: (sessionID?: string) => void }) {
  const status = part.state.status;
  const input = ((part.state as unknown as { input?: Record<string, unknown> }).input ??
    {}) as Record<string, unknown>;
  const agent = typeof input.agent === "string" ? input.agent : undefined;
  const description = typeof input.description === "string" ? input.description : undefined;
  const childID = subagentSessionIdOf(part);
  const running = status === "running" || status === "streaming";
  const failed = status === "error";
  const title = description ?? agent ?? "subagent";
  return (
    <div className={`tool-card subagent-card st-${status}`}>
      <button
        type="button"
        className="tool-head"
        title="Open the subagent inspector"
        aria-label={`Open ${title} in the subagent inspector`}
        onClick={() => onOpen?.(childID)}
      >
        <span className={`subagent-status-dot${running ? " active" : ""}`} />
        <span className="subagent-card-title">{truncate(title, 90)}</span>
        {agent && description && <span className="subagent-card-agent">{agent}</span>}
        <span className={`subagent-card-state${running ? " active" : ""}`}>
          {failed ? "Failed" : running ? "Running" : "Finished"}
        </span>
      </button>
    </div>
  );
}

function ToolCard({
  part,
  shellToolCards,
  editToolCards,
  isLatestTurn,
  fullShellOutput,
  suppressQuestions,
  onAnswer,
  onOpenSubagents,
}: {
  part: ToolPart;
  shellToolCards: ToolCardMode;
  editToolCards: ToolCardMode;
  /** True when this card belongs to the newest turn (drives `latest` mode). */
  isLatestTurn: boolean;
  fullShellOutput: boolean;
  suppressQuestions?: boolean;
  onAnswer?: (text: string) => void;
  onOpenSubagents?: (sessionID?: string) => void;
}) {
  const kind = toolKind(part.name);
  const mode = toolCardModeFor(kind, { shell: shellToolCards, edit: editToolCards });
  const finishedShells = useContext(FinishedShellsContext);
  const [expanded, setExpanded] = useState(() => toolCardInitialOpen(mode, isLatestTurn));
  const userToggledRef = useRef(false);
  // A card keeps its identity while a run streams but a different tool can
  // reuse the node; reset then, and only then (this effect must not undo the
  // initial open state of a card that just mounted).
  const lastNameRef = useRef(part.name);
  useEffect(() => {
    if (lastNameRef.current === part.name) return;
    lastNameRef.current = part.name;
    userToggledRef.current = false;
    setExpanded(toolCardInitialOpen(mode, isLatestTurn));
  }, [part.name, mode, isLatestTurn]);
  // Keep completed neutral/unknown tools compact. Shell and edit/write cards
  // stay under the user's explicit click-to-expand control.
  const toolStatus = part.state.status;
  useEffect(() => {
    if (toolStatus === "completed" && kind !== "shell" && kind !== "edit") setExpanded(false);
  }, [kind, toolStatus]);
  // Follow the setting and the turn boundary: `latest` must close a card when a
  // newer turn starts, and any mode change applies to cards already on screen.
  // A card the reader opened or closed by hand is left where they put it.
  useEffect(() => {
    if (!userToggledRef.current) setExpanded(toolCardInitialOpen(mode, isLatestTurn));
  }, [mode, isLatestTurn]);
  // A running command is meant to be watched: open its card so the command and
  // the output collected so far are visible without a click. An explicit
  // collapse wins for the rest of that run, and `collapsed` means collapsed.
  const live = toolStatus === "running" || toolStatus === "streaming";
  useEffect(() => {
    if (kind === "shell" && toolCardAutoOpens(mode, live, userToggledRef.current)) {
      setExpanded(true);
    }
  }, [kind, live, mode]);

  // CodeMode dispatcher: the server funnels MCP tools through one `execute`
  // tool whose input is {code} and metadata streams nested {toolCalls}.
  if (part.name === "execute") {
    return <CodeModeCard part={part} />;
  }

  // A subagent dispatch is a jump into the inspector, never an inline expand:
  // the prompt and the run's output live there, and a click on the run should
  // land on that run (`state.metadata.sessionID`, verified live on 2.1.2).
  if (isSubagentTool(part.name)) {
    return <SubagentCard part={part} onOpen={onOpenSubagents} />;
  }

  // Reads aren't worth expanding — just announce the file being read.
  if (kind === "read") {
    const st = part.state as {
      status: string;
      input?: Record<string, unknown>;
      error?: { message?: string };
    };
    const target =
      typeof st.input?.filePath === "string"
        ? st.input.filePath
        : typeof st.input?.path === "string"
          ? st.input.path
          : typeof st.input?.pattern === "string"
            ? `“${st.input.pattern}”`
            : undefined;
    const failed = st.status === "error";
    const busy = st.status === "running" || st.status === "streaming";
    return (
      <div className={`tool-card kind-read st-${st.status} static`}>
        <div className="tool-head" role="presentation" title={KIND_TITLE.read}>
          {failed ? "✗ " : busy ? "…" : ""}
          {target ? `${part.name} ${target}` : truncate(part.name, 40)}
          {failed && (
            <span className="tool-error-inline">{(st.error?.message ?? "").slice(0, 120)}</span>
          )}
        </div>
      </div>
    );
  }

  // Agent-asked questions render as clickable option buttons (safe: clicking
  // sends a normal chat message via `onAnswer`, never a question-reply route).
  // The V2 server has no question-reply endpoint, so there is no tool-channel
  // round-trip — the answer travels through the same send path as the composer.
  if (part.name === "question") {
    // A pending V2 form owns the answer path; hide the legacy chat-answer card
    // so it can't compete with (or steer instead of) `form.reply`.
    if (suppressQuestions) return null;
    return <QuestionAsText state={part.state as QuestionToolState} onAnswer={onAnswer} />;
  }

  let title = part.name;
  let body: React.ReactNode = null;

  if (part.state.status === "completed") {
    // shell header should just say "shell" — command goes inside the body as terminal
    // A moved shell call is completed for the tool but its command still runs,
    // until the conversation carries that shell's completion note.
    const movedShell = kind === "shell" ? movedShellID(part.state) : undefined;
    const moved = movedShell !== undefined && !finishedShells.has(movedShell);
    title = moved
      ? "shell: running in background"
      : kind === "shell"
        ? "shell"
        : toolTitle(part.name, part.state.input ?? {});
    const input = (part.state.input ?? {}) as Record<string, unknown>;
    const fileHint =
      typeof input.filePath === "string"
        ? input.filePath
        : typeof input.path === "string"
          ? input.path
          : typeof input.file === "string"
            ? input.file
            : undefined;
    // V2 edit/write results carry no diff — synthesize one from their inputs.
    // (write tools classify as kind "edit"; detect by input shape, not name)
    const synth =
      typeof input.oldString === "string" || typeof input.newString === "string"
        ? synthEditDiff(
            typeof input.oldString === "string" ? input.oldString : "",
            typeof input.newString === "string" ? input.newString : "",
          )
        : typeof input.content === "string"
          ? synthWriteDiff(input.content)
          : "";
    const shellCmd = kind === "shell" ? shellCommandOf(input) : undefined;
    body = (
      <>
        {kind === "shell" && shellCmd && <pre className="tool-cmd">{`$ ${shellCmd}`}</pre>}
        {part.state.content?.map((c, i) => {
          if (c.type === "text") {
            const txt = String(c.text);
            // Edit summary like "Edited webview-src/styles.css (1 replacement)" — file name opens the file
            if (kind === "edit" && txt.startsWith("Edited ")) {
              const m = txt.match(/Edited\s+([^\s(]+)/);
              const file = m?.[1];
              if (file) {
                const idx = txt.indexOf(file);
                return (
                  <pre key={i} className="tool-out" onClick={handleFileClick}>
                    {txt.slice(0, idx)}
                    <a
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void rpc.call("file.open", { path: file }).catch(() => undefined);
                      }}
                      style={{
                        color: "var(--oc2-link)",
                        cursor: "pointer",
                        textDecoration: "underline",
                      }}
                      title="Open file"
                    >
                      {file}
                    </a>
                    {txt.slice(idx + file.length)}
                  </pre>
                );
              }
            }
            return (
              <ToolOutput key={i} text={txt} terminal={kind === "shell"} full={fullShellOutput} />
            );
          }
          // Explicit diffs from the server are rendered once below via DiffView.
          if (typeof (c as { diff?: unknown }).diff === "string") return null;
          // Tool-produced files (screenshots, exports): render images inline,
          // everything else as a clickable file chip.
          if (c.type === "file") {
            const f = c as { uri?: string; mime?: string; name?: string };
            if (!f.uri) return null;
            const isImage =
              typeof f.mime === "string"
                ? f.mime.startsWith("image/")
                : /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.uri);
            return isImage ? (
              <AttachmentChip key={i} file={{ uri: f.uri, name: f.name, mime: f.mime }} />
            ) : (
              <pre key={i} className="tool-out" onClick={handleFileClick}>
                <a
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const path = f.uri;
                    if (path) void rpc.call("file.open", { path }).catch(() => undefined);
                  }}
                  style={{ color: "var(--oc2-link)", cursor: "pointer" }}
                >
                  ⤒ {f.name ?? f.uri}
                </a>
              </pre>
            );
          }
          return null;
        })}
        {(() => {
          // Prefer an explicit server-provided diff; otherwise synthesize one
          // from the edit/write inputs so every change shows what replaced what.
          const explicit = part.state.content?.find(
            (c) => typeof (c as { diff?: unknown }).diff === "string",
          ) as { diff: string } | undefined;
          const diff = explicit?.diff ?? synth;
          if (!diff) return null;
          return <DiffView diff={diff} file={fileHint ?? "edit.diff"} />;
        })()}
      </>
    );
  } else if (part.state.status === "error") {
    title = `${part.name}: failed`;
    body = <pre className="tool-error">{part.state.error?.message ?? "error"}</pre>;
  } else {
    // Live call. Show what it is doing instead of an empty card: the command a
    // shell runs, and whatever output has arrived. A shell's text is not in the
    // event or the snapshot (`useShellWatches` polls the shell route for it), so
    // this branch is the only place it can reach the feed while running.
    title = kind === "shell" ? "shell: running" : `${part.name}: ${part.state.status}`;
    const liveState = part.state as unknown as {
      input?: Record<string, unknown>;
      content?: Array<{ type?: string; text?: string }>;
    };
    const command = kind === "shell" ? shellCommandOf(liveState.input) : undefined;
    const liveText = (liveState.content ?? [])
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("");
    body = (
      <>
        {command && <pre className="tool-cmd">{`$ ${command}`}</pre>}
        {liveText ? (
          <LiveToolOutput text={liveText} terminal={kind === "shell"} />
        ) : (
          <div className="tool-live-wait">
            {kind === "shell" ? "waiting for output…" : "running…"}
          </div>
        )}
      </>
    );
  }

  return (
    <div className={`tool-card st-${part.state.status} kind-${kind}`}>
      <button
        type="button"
        className="tool-head"
        title={KIND_TITLE[kind]}
        aria-expanded={expanded}
        onClick={() => {
          userToggledRef.current = true;
          setExpanded((v) => !v);
        }}
      >
        <span className={`chev${expanded ? " open" : ""}`}>▸</span> {title}
      </button>
      {expanded && <div className="tool-body">{body}</div>}
    </div>
  );
}

function isTransientNetworkError(error: unknown): boolean {
  const msg =
    typeof error === "string"
      ? error
      : typeof (error as { message?: unknown })?.message === "string"
        ? (error as { message: string }).message
        : "";
  return /ECONNRESET|socket.*closed/i.test(msg);
}

function stripVerboseHint(text: string): string {
  return text.replace(/\s*For more information, pass `verbose:\s*true`.*$/s, "").trim();
}

function stringifyError(error: unknown): string {
  let raw: string;
  if (typeof error === "string") raw = error;
  else
    try {
      raw = JSON.stringify(error, null, 1);
    } catch {
      raw = String(error);
    }
  return stripVerboseHint(raw);
}

/** Agent-asked questions (`question` tool parts) rendered with safe option
 *  buttons: clicking sends a normal chat message via `onAnswer`. There is no
 *  question-reply endpoint, so the answer travels through the same send path
 *  as the composer (steer/plain decided from server truth) — never a
 *  `question.reply` / `form.reply` route.
 *
 *  One `question` tool call can carry several questions (`input.questions[]`),
 *  plus `multiple: true` for multi-choice. Each question is selected
 *  independently here; a multi-question (or multi-select) card collects the
 *  choices and sends them as ONE combined message (N separate prompts would
 *  spawn N agent turns), while a single-question card keeps the one-click
 *  fast path. */
function QuestionAsText({
  state,
  onAnswer,
}: {
  state: QuestionToolState;
  onAnswer?: (text: string) => void;
}) {
  const qs = parseQuestionInput(state.input);
  // Per-question chosen labels, keyed by question index; empty = unanswered.
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  // Per-question free-text "Other" answer + whether its input is revealed.
  const [otherText, setOtherText] = useState<Record<number, string>>({});
  const [otherOpen, setOtherOpen] = useState<Record<number, boolean>>({});
  const [sent, setSent] = useState(false);

  if (qs.length === 0) {
    // A question tool can park (status flips to running) before its input has
    // finished streaming — `state.input` is a raw JSON string that only parses
    // once complete. Render a neutral "waiting" placeholder then; only a
    // terminal (errored/aborted) question with no input is a real problem.
    const live = state.status === "running" || state.status === "streaming";
    return (
      <div className="tool-card kind-question static">
        <div className="tool-head">❓ question</div>
        <div className="tool-body">
          <pre className={live ? "tool-out" : "tool-error"}>
            {live ? "waiting for question…" : (state.error?.message ?? "no question data")}
          </pre>
        </div>
      </div>
    );
  }

  const interactive = onAnswer !== undefined;
  const selectionArrays = qs.map((_, i) => picked[i] ?? []);
  const others = qs.map((_, i) => otherText[i]);
  const answeredCount = qs.filter(
    (_, i) => (selectionArrays[i]?.length ?? 0) > 0 || (others[i] ?? "").trim().length > 0,
  ).length;
  // A lone single-choice question keeps the immediate-send UX; anything with
  // more than one question, a multi-select question, or an active "Other"
  // free-text answer batches behind a Submit button so the user can finish
  // writing before sending.
  const batch = qs.length > 1 || qs[0]?.multiple === true;
  const anyOther =
    Object.values(otherOpen).some(Boolean) || others.some((t) => (t ?? "").trim().length > 0);

  const pick = (qi: number, label: string, multiple: boolean): void => {
    if (sent || !interactive) return;
    const current = picked[qi] ?? [];
    const nextLabels = multiple
      ? current.includes(label)
        ? current.filter((l) => l !== label)
        : [...current, label]
      : [label];
    const nextPicked = { ...picked, [qi]: nextLabels };
    setPicked(nextPicked);
    if (!batch && !anyOther) {
      setSent(true);
      onAnswer?.(
        questionAnswers(
          qs,
          qs.map((_, i) => nextPicked[i] ?? []),
          others,
        ),
      );
    }
  };

  const sendAll = (): void => {
    if (sent || answeredCount === 0) return;
    setSent(true);
    onAnswer?.(questionAnswers(qs, selectionArrays, others));
  };

  return (
    <div className="tool-card kind-question static">
      <div className="tool-head">❓ question {qs.length > 1 ? `(${qs.length})` : ""}</div>
      <div className="tool-body">
        {qs.map((q, qi) => {
          const qTitle = q.header ?? q.question ?? `Question ${qi + 1}`;
          const opts = Array.isArray(q.options) ? q.options : [];
          const hasButtons = interactive && opts.length > 0;
          const chosen = picked[qi] ?? [];
          return (
            <div key={qi} className="q-item">
              <div className="q-title">❓ {qTitle}</div>
              {q.header && q.question && <div className="q-desc">{q.question}</div>}
              {hasButtons ? (
                <div className="q-options">
                  {opts.map((o, oi) => {
                    const label = o.label ?? `Option ${oi + 1}`;
                    const isChosen = chosen.includes(label);
                    return (
                      <button
                        key={oi}
                        type="button"
                        className="q-option"
                        disabled={sent}
                        title={o.description}
                        onClick={() => pick(qi, label, q.multiple === true)}
                      >
                        <span className="q-option-label">
                          {isChosen ? "✓ " : "▸ "}
                          {label}
                        </span>
                        {o.description ? (
                          <span className="q-option-desc">{o.description}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : (
                opts.map((o, oi) => (
                  <div key={oi} className="q-note">
                    {String.fromCharCode(97 + oi)}) {o.label ?? `Option ${oi + 1}`}
                    {o.description ? `: ${o.description}` : ""}
                  </div>
                ))
              )}
              {interactive && (
                <div className="q-other">
                  {otherOpen[qi] ? (
                    <>
                      <input
                        className="q-other-input"
                        autoFocus
                        placeholder={
                          batch ? "Type your own answer…" : "Type your own answer… (Enter to send)"
                        }
                        value={otherText[qi] ?? ""}
                        disabled={sent}
                        onChange={(e) => setOtherText((t) => ({ ...t, [qi]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            if (answeredCount > 0) sendAll();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="q-other-x"
                        title="Remove this answer"
                        onClick={() => {
                          setOtherText((t) => ({ ...t, [qi]: "" }));
                          setOtherOpen((o) => ({ ...o, [qi]: false }));
                        }}
                      >
                        ✕
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="q-option q-other-toggle"
                      disabled={sent}
                      title="Answer with something not listed"
                      onClick={() => setOtherOpen((o) => ({ ...o, [qi]: true }))}
                    >
                      <span className="q-option-label">✎ Other…</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {(batch || anyOther) && interactive && (
          <div style={{ marginTop: "var(--oc2-space-3)" }}>
            <button
              type="button"
              className="primary"
              disabled={sent || answeredCount === 0}
              onClick={sendAll}
            >
              {sent ? "Sent" : qs.length > 1 ? "Send answers" : "Send answer"}
            </button>
            {!sent && answeredCount < qs.length && (
              <div className="q-note">
                {answeredCount} of {qs.length} answered — reply in chat for the rest.
              </div>
            )}
          </div>
        )}
        <div className="q-note">Or reply in chat with something else.</div>
      </div>
    </div>
  );
}

/** Colored diff body + editor actions. Primary action opens VS Code's
 *  side-by-side diff for the real file; the patch text is only passed
 *  along when there is no real file to diff against. */
function DiffView({ diff, file }: { diff: string; file?: string }) {
  const openSideBySide = (): void => {
    void rpc
      .call("diff.open", file ? { file } : { file: "edit.diff", diff })
      .catch(() => undefined);
  };
  return (
    <div>
      <pre className="diff">
        {diffLines(diff).map((l, j) => (
          <span key={j} className={`line ${l.cls}`}>
            {l.text}
            {"\n"}
          </span>
        ))}
      </pre>
      <button
        type="button"
        className="chip"
        style={{ marginTop: "6px" }}
        onClick={openSideBySide}
        title="Open side-by-side diff in the editor"
      >
        ⇔ Open diff
      </button>
      {file && !file.endsWith(".diff") && (
        <button
          type="button"
          className="chip"
          style={{ marginLeft: "6px" }}
          onClick={() => void rpc.call("file.open", { path: file }).catch(() => undefined)}
          title="Open file"
        >
          ↗ Open file
        </button>
      )}
    </div>
  );
}
