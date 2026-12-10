export interface QuestionJumpInput {
  feedTop: number;
  feedBottom: number;
  questionTop: number;
  questionBottom: number;
  /** Breathing room so a card half-cut by the edge still counts as out of view. */
  margin?: number;
}

/**
 * Should the "Jump to question" pill be offered?
 *
 * True when the pending question card is not inside the feed's visible box. The
 * card is the one thing in the transcript the reader MUST act on, so when it is
 * pushed below the fold there has to be a way back to it.
 *
 * This is a geometry rule on purpose: it is evaluated on every scroll AND on
 * every content resize. It used to run on scroll only, so a card pushed out of
 * view by streamed growth (no scroll involved) had no affordance at all.
 */
export function needsQuestionJump(input: QuestionJumpInput): boolean {
  const margin = input.margin ?? 16;
  const visible =
    input.questionBottom > input.feedTop + margin && input.questionTop < input.feedBottom - margin;
  return !visible;
}

/**
 * How far from the bottom still counts as "the reader is at the tail".
 *
 * Sending a prompt (or answering a question card) re-attaches the feed to the
 * tail: that is where the reply the reader just asked for will arrive. Someone
 * who deliberately scrolled up to read history must keep their place, so the
 * two are told apart by the distance observed BEFORE the new prompt landed -
 * never by the distance the new bubble itself added, which is the prompt's own
 * height (a long prompt is hundreds of pixels tall and would read as "scrolled
 * away").
 *
 * One wheel notch is roughly 100px, so 64px stays inside "I am looking at the
 * newest message".
 */
export const TAIL_SLACK_PX = 64;

/**
 * Was the reader at the tail, by the last OBSERVED distance?
 *
 * A layout clamp can move the feed up while the reader did nothing (the
 * transcript list is replaced on every send, which shortens the document above
 * the viewport and makes the browser clamp `scrollTop`). Such a reader is still
 * "at the tail" in intent, so a prompt re-attaches them; a reader who scrolled
 * up is not, and keeps their place.
 */
export function readerWasAtTail(distanceFromBottom: number): boolean {
  if (!Number.isFinite(distanceFromBottom)) return false;
  return distanceFromBottom <= TAIL_SLACK_PX;
}

export interface FeedScrollPinInput {
  currentPinned: boolean;
  distanceFromBottom: number;
  scrollDelta: number;
  userScrollIntent: boolean;
  /**
   * This scroll event is the echo of a position WE wrote (the bottom glue), not
   * a movement by the reader. An own write can neither arm nor release follow
   * mode: it is our own hand, and reading it back as a gesture is what let a
   * correction re-arm the pin and glue the reader to the tail for the rest of a
   * turn.
   */
  programmatic?: boolean;
  /**
   * Change in the scrollable maximum (`scrollHeight - clientHeight`) since the
   * previous observation of the scroll position. Negative means the document
   * above the viewport got shorter, which is what makes the browser clamp
   * `scrollTop` on its own.
   *
   * A negative change is the signature of a LAYOUT movement, not a gesture: the
   * transcript list is replaced on a refetch (the newest-window cap drops the
   * oldest turn) and an answered card is re-placed at its anchor, both of which
   * remove height above the reader while the browser pulls `scrollTop` down to
   * the new maximum. When a streamed delta then grows the transcript before the
   * scroll event is dispatched, `distanceFromBottom` is no longer ~0 at the time
   * it is read, so the movement alone cannot be told apart from a wheel notch.
   */
  maxDelta?: number;
  /**
   * A content change landed within the last few hundred milliseconds.
   *
   * The transcript is replaced on every send (the optimistic bubble gives way to
   * the server's message), and that clamp can move `scrollTop` up while the
   * scrollable height stays about the same - which reads exactly like a wheel
   * notch. It is not: no gesture is behind it, and releasing follow mode there
   * is why every send left the view short of the new message with the Jump pill
   * showing (reported 2026-11-13, length-independent because the trigger is the
   * replacement, not the prompt).
   */
  layoutRecent?: boolean;
}

/** A drop in the scrollable maximum bigger than any rounding, in pixels. */
const LAYOUT_SHRINK_PX = 2;

export interface AnchorCorrectionInput {
  /** The anchor element's top, relative to the scroller, when it was captured. */
  topBefore: number;
  /** The same element's top, relative to the scroller, now. */
  topAfter: number;
  scrollTop: number;
  /** The scroller's current maximum (`scrollHeight - clientHeight`). */
  max: number;
}

/**
 * The `scrollTop` that puts a reader back on the line they were reading.
 *
 * `scrollTop` is a number about the document, not about the reader: the same
 * number points at different content as soon as anything above the viewport
 * changes height. The transcript list is replaced on every send (the optimistic
 * bubble gives way to the server's message) and a refetch can return a shorter
 * or a longer one, so a send can move the whole transcript under a fixed number
 * - thousands of pixels of it in a long session. The reader then lands in an
 * unrelated turn and reads it as a jump.
 *
 * Preserving the anchor element's offset instead keeps the reading still, in
 * both directions: content growing above the viewport (the jump up a reader
 * reports) and content shrinking above it (the browser's clamp to the new
 * maximum, which drops a reader who was near - but not at - the tail).
 *
 * The result is clamped into the scroller's range, because the anchor may now
 * sit closer to either end than its recorded offset allows.
 */
export function anchorCorrection(input: AnchorCorrectionInput): number {
  const max = Math.max(0, input.max);
  const current = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
  const delta = input.topAfter - input.topBefore;
  if (!Number.isFinite(delta) || Math.abs(delta) < 1) return Math.min(current, max);
  return Math.min(Math.max(0, current + delta), max);
}

/**
 * Should this scroll event's distance be recorded as the READER's position?
 *
 * No when the scrollable height changed in the same event. That is a layout
 * clamp: the browser pulled `scrollTop` down because the document got shorter
 * or the viewport grew, and the reader never moved. Recording that reading is
 * what made a sent prompt stop re-attaching to the tail - the clamp looked like
 * a 400px scroll into history, so `readerWasAtTail` said no, follow mode stayed
 * released, and every send left the view short of the new message with the Jump
 * pill showing (reported 2026-11-13, and length-independent because the trigger
 * is the composer clearing rather than the prompt).
 *
 * Our own corrections are excluded for the same reason they are ignored by
 * `resolveFeedScrollPin`: we know where we put the viewport.
 */
export function recordsReaderDistance(input: {
  programmatic?: boolean;
  maxDelta?: number;
}): boolean {
  if (input.programmatic === true) return false;
  return Math.abs(input.maxDelta ?? 0) <= 0.5;
}

/**
 * Decide whether the feed should keep following appended output.
 *
 * Follow mode is a DECISION, never an observation:
 *
 * - Releasing it: any upward gesture or upward move always wins.
 * - Arming it: only a deliberate downward move that lands on the real bottom.
 *   Merely BEING at the bottom is not enough. A streamed update can make the
 *   transcript shorter (a tool row collapsing to its summary, a live pane
 *   swapping to a final one); the browser then clamps `scrollTop` to the new
 *   maximum, which reads as `distance 0` with no gesture behind it. Arming on
 *   that clamp silently restored follow mode and hid the Jump pill, and the
 *   next delta yanked the reader to the tail - the "still pinned to the bottom
 *   during a turn" report.
 * - Our own corrections are ignored entirely (see `programmatic`).
 */
export function resolveFeedScrollPin(input: FeedScrollPinInput): boolean {
  if (input.programmatic === true) return input.currentPinned;
  const distance = Number.isFinite(input.distanceFromBottom)
    ? Math.max(0, input.distanceFromBottom)
    : Number.POSITIVE_INFINITY;
  // A gesture always wins, even before the position change it caused arrives.
  if (input.userScrollIntent) return false;
  // An upward move that arrived together with a content change is the layout,
  // not the reader: keep whatever mode they were in. Only upward moves are
  // reinterpreted, so returning to the bottom still re-arms follow mode.
  if (input.layoutRecent === true && input.scrollDelta < -1) return input.currentPinned;
  if (distance <= 1) {
    // At the maximum. Either the reader came back on purpose (the view moved
    // DOWN) or the content shrank and the browser clamped `scrollTop` to the
    // new bottom (the view moved up or not at all). Only the deliberate move
    // may arm follow mode; a clamp keeps whatever mode the reader was in.
    if (input.scrollDelta > 0) return true;
    return input.currentPinned;
  }
  if (input.scrollDelta < -1) {
    // The document above the viewport got shorter, so the browser moved the
    // viewport up itself: this is a layout clamp, not a wheel notch, and it
    // must not release follow mode (a delta that landed between the clamp and
    // this event is enough to hide the clamp behind a non-zero distance). A
    // reader's own scroll is captured as a gesture before it moves, which the
    // branch above handles, so nothing is lost here.
    if ((input.maxDelta ?? 0) < -LAYOUT_SHRINK_PX) return input.currentPinned;
    return false;
  }
  return input.currentPinned;
}
