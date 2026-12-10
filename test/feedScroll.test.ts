import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anchorCorrection,
  needsQuestionJump,
  readerWasAtTail,
  recordsReaderDistance,
  resolveFeedScrollPin,
} from "../webview-src/lib/feedScroll";

describe("resolveFeedScrollPin: a replaced transcript must not release follow mode", () => {
  // The failing sequence: content above the viewport grows while content below
  // shrinks by the same amount when the transcript is replaced, so the
  // scrollable maximum barely moves but the browser clamps `scrollTop` up. The
  // reader is then 400px above the bottom having never touched the wheel.
  const clamp = {
    currentPinned: true,
    distanceFromBottom: 400,
    scrollDelta: -400,
    userScrollIntent: false,
    maxDelta: -1,
  };

  it("keeps following through the replace clamp on send", () => {
    assert.equal(resolveFeedScrollPin({ ...clamp, layoutRecent: true }), true);
  });

  it("would have released it before the guard existed", () => {
    assert.equal(resolveFeedScrollPin({ ...clamp, layoutRecent: false }), false);
  });

  it("still honours a real gesture during a layout change", () => {
    assert.equal(
      resolveFeedScrollPin({ ...clamp, layoutRecent: true, userScrollIntent: true }),
      false,
    );
  });

  it("still releases a scrollbar drag away from a layout change", () => {
    assert.equal(resolveFeedScrollPin({ ...clamp, scrollDelta: -120 }), false);
  });
});

describe("recordsReaderDistance", () => {
  it("records a plain scroll", () => {
    assert.equal(recordsReaderDistance({ maxDelta: 0 }), true);
    assert.equal(recordsReaderDistance({ maxDelta: 0.4 }), true);
  });

  it("refuses to record a clamp as the reader's position", () => {
    // The composer clearing grew the viewport, the browser pulled scrollTop
    // down: no gesture behind it, so it says nothing about the reader.
    assert.equal(recordsReaderDistance({ maxDelta: -120 }), false);
    assert.equal(recordsReaderDistance({ maxDelta: 240 }), false);
  });

  it("never records our own correction", () => {
    assert.equal(recordsReaderDistance({ maxDelta: 0, programmatic: true }), false);
  });

  it("keeps a reader who never moved at the tail across a send", () => {
    // The reported sequence: at the tail (0px), then a clamp event on send.
    let distance = 0;
    const clamp = { programmatic: false, maxDelta: -400 };
    if (recordsReaderDistance(clamp)) distance = 400;
    assert.equal(readerWasAtTail(distance), true);
    // Without the guard the clamp would have been recorded, and the prompt
    // effect would have refused to re-attach (the Jump pill on every send).
    assert.equal(readerWasAtTail(400), false);
  });
});

describe("readerWasAtTail", () => {
  it("treats the tail and a small drift as the tail", () => {
    assert.equal(readerWasAtTail(0), true);
    assert.equal(readerWasAtTail(1), true);
    assert.equal(readerWasAtTail(40), true);
  });

  it("treats a scroll into history as elsewhere", () => {
    assert.equal(readerWasAtTail(200), false);
    assert.equal(readerWasAtTail(5000), false);
  });

  it("never claims the tail from a distance it cannot know", () => {
    assert.equal(readerWasAtTail(Number.NaN), false);
    assert.equal(readerWasAtTail(Number.POSITIVE_INFINITY), false);
  });
});

describe("needsQuestionJump", () => {
  const feed = { feedTop: 0, feedBottom: 400, margin: 16 };

  it("stays quiet while the card is inside the feed", () => {
    assert.equal(needsQuestionJump({ ...feed, questionTop: 100, questionBottom: 200 }), false);
  });

  it("offers the pill once the card sits below the fold", () => {
    assert.equal(needsQuestionJump({ ...feed, questionTop: 500, questionBottom: 600 }), true);
  });

  it("offers the pill once the card sits above the fold", () => {
    assert.equal(needsQuestionJump({ ...feed, questionTop: -300, questionBottom: -200 }), true);
  });

  it("treats a card that reaches only into the edge margin as out of view", () => {
    // Bottom edge above the top margin band, and top edge below the bottom band.
    assert.equal(needsQuestionJump({ ...feed, questionTop: -60, questionBottom: 10 }), true);
    assert.equal(needsQuestionJump({ ...feed, questionTop: 390, questionBottom: 500 }), true);
    // A card that merely grazes an edge but is mostly inside stays visible.
    assert.equal(needsQuestionJump({ ...feed, questionTop: 8, questionBottom: 120 }), false);
  });
});

describe("resolveFeedScrollPin", () => {
  it("keeps following only at the actual bottom", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 0,
        scrollDelta: 0,
        userScrollIntent: false,
      }),
      true,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 1,
        scrollDelta: 0,
        userScrollIntent: false,
      }),
      true,
    );
  });

  it("releases follow mode for a small upward scroll", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 12,
        scrollDelta: -12,
        userScrollIntent: false,
      }),
      false,
    );
  });

  it("honors wheel or touch intent even before the scroll event arrives", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 80,
        scrollDelta: 0,
        userScrollIntent: true,
      }),
      false,
    );
  });

  it("does not silently re-pin while scrolling down near the bottom", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 20,
        scrollDelta: 10,
        userScrollIntent: false,
      }),
      false,
    );
  });

  it("preserves the current state for non-user scroll movement", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 200,
        scrollDelta: 4,
        userScrollIntent: false,
      }),
      true,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 200,
        scrollDelta: 4,
        userScrollIntent: false,
      }),
      false,
    );
  });

  it("does not invent a bottom pin from an invalid distance", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: Number.NaN,
        scrollDelta: 0,
        userScrollIntent: false,
      }),
      false,
    );
  });

  /**
   * Follow mode is armed by a deliberate move back to the tail, never by the
   * mere fact of being at the bottom. A content shrink clamps `scrollTop` to
   * the new maximum, which is a `distance 0` observation with no gesture behind
   * it; arming there silently restored follow mode and hid the Jump pill, and
   * the next streamed delta pulled the reader back down.
   */
  it("keeps a reader who scrolled up unpinned when a shrink clamps them to the bottom", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 0,
        scrollDelta: -200,
        userScrollIntent: false,
      }),
      false,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 0,
        scrollDelta: 0,
        userScrollIntent: false,
      }),
      false,
    );
  });

  it("keeps a following reader following through a shrink clamp", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 0,
        scrollDelta: -120,
        userScrollIntent: false,
      }),
      true,
    );
  });

  it("arms follow mode only for a deliberate downward move to the bottom", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 0,
        scrollDelta: 120,
        userScrollIntent: false,
      }),
      true,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 3,
        scrollDelta: 120,
        userScrollIntent: false,
      }),
      false,
    );
  });

  /**
   * Field report (2026-11-11): "every time I press send, it jumps to an earlier
   * part of the conversation". The transcript list is replaced on a refetch and
   * the window is capped, so the document above the viewport gets shorter and
   * the browser clamps `scrollTop` by hundreds of pixels. When a streamed delta
   * lands before that scroll event is dispatched, the distance read here is no
   * longer 0, so the movement looked like a wheel notch and released follow
   * mode for the rest of the run.
   */
  it("keeps follow mode when a shortened document clamps the view", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 21,
        scrollDelta: -910,
        userScrollIntent: false,
        maxDelta: -889,
      }),
      true,
    );
    // A gesture still wins during a shrink: it is captured before it moves.
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 21,
        scrollDelta: -910,
        userScrollIntent: true,
        maxDelta: -889,
      }),
      false,
    );
  });

  it("still releases for a real upward move when the document did not shrink", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 120,
        scrollDelta: -120,
        userScrollIntent: false,
        maxDelta: 40,
      }),
      false,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 120,
        scrollDelta: -120,
        userScrollIntent: false,
      }),
      false,
    );
  });

  it("never lets our own correction move the pin", () => {
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: false,
        distanceFromBottom: 0,
        scrollDelta: 120,
        userScrollIntent: false,
        programmatic: true,
      }),
      false,
    );
    assert.equal(
      resolveFeedScrollPin({
        currentPinned: true,
        distanceFromBottom: 0,
        scrollDelta: -120,
        userScrollIntent: false,
        programmatic: true,
      }),
      true,
    );
  });
});

describe("anchorCorrection: a reader's place survives a transcript change", () => {
  // The reported failure: a reader scrolled back to re-read something, typed a
  // follow-up and sent it. The transcript is replaced on send, so the content
  // above the viewport changed height and the reader landed in another turn
  // ("jumps quite far up the chat, not just one turn").
  it("holds the line when content above the viewport grows", () => {
    // The transcript gained 1800px above the reader: their line slid 1800px DOWN
    // the viewport (which reads as a jump up the chat), so the scroller owes them
    // 1800px more of scroll to put it back.
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: 1760, scrollTop: 2000, max: 9000 }),
      3800,
    );
  });

  it("holds the line when content above shrinks and the browser clamps", () => {
    // A shorter list: the reader's line slid UP the viewport, and the browser may
    // also have clamped `scrollTop` to a smaller maximum. Both are undone by the
    // same correction, so the reader is not left at the new bottom.
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: -1840, scrollTop: 2000, max: 2100 }),
      200,
    );
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: 120, scrollTop: 2000, max: 2400 }),
      2160,
    );
  });

  it("clamps a correction that would run past either end", () => {
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: 4000, scrollTop: 10, max: 2400 }),
      2400,
    );
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: -1840, scrollTop: 500, max: 2400 }),
      0,
    );
  });

  it("leaves the position alone when nothing moved", () => {
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: -40, scrollTop: 1234, max: 2400 }),
      1234,
    );
    // Sub-pixel layout noise must not nudge the reader.
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: -40.4, scrollTop: 1234, max: 2400 }),
      1234,
    );
  });

  it("survives a non-finite reading instead of writing NaN to scrollTop", () => {
    assert.equal(
      anchorCorrection({ topBefore: -40, topAfter: Number.NaN, scrollTop: 1234, max: 2400 }),
      1234,
    );
  });
});
