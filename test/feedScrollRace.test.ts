import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, render } from "./reactHarness";
import { Feed } from "../webview-src/components/Feed";
import type { AnyMessage } from "../webview-src/lib/rpc";

/**
 * The feed's bottom glue is queued a frame late (ResizeObserver -> rAF), so a
 * scroll-up that lands between the resize and the frame must still win.
 *
 * Regression: the observer re-checked the pin when it SCHEDULED the frame but
 * the frame then scrolled unconditionally, so during streaming a wheel notch
 * was undone one frame later and the bottom position re-armed follow mode. The
 * reader could not stay up while deltas were arriving.
 */

type Frame = { id: number; cb: FrameRequestCallback };

let frames: Frame[] = [];
let nextFrameId = 1;
let observers: Array<() => void> = [];

function installEnvironment(): () => void {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const originalRo = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;

  frames = [];
  observers = [];
  nextFrameId = 1;

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextFrameId++;
    frames.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number): void => {
    frames = frames.filter((f) => f.id !== id);
  };
  class FakeResizeObserver {
    constructor(private readonly cb: () => void) {
      observers.push(cb);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      observers = observers.filter((o) => o !== this.cb);
    }
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;

  return () => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalRo;
  };
}

function runFrames(): void {
  const pending = frames;
  frames = [];
  for (const frame of pending) frame.cb(0);
}

/** Fake layout: a 400px viewport over `height`px of content, scrollTop writable. */
function layout(el: HTMLElement, metrics: { height: number; viewport: number; top: number }): void {
  Object.defineProperty(el, "scrollHeight", { get: () => metrics.height, configurable: true });
  Object.defineProperty(el, "clientHeight", { get: () => metrics.viewport, configurable: true });
  Object.defineProperty(el, "scrollTop", {
    get: () => metrics.top,
    set: (value: number) => {
      const max = Math.max(0, metrics.height - metrics.viewport);
      metrics.top = Math.min(Math.max(0, value), max);
    },
    configurable: true,
  });
}

function messages(text = "streaming answer"): AnyMessage[] {
  return [
    { type: "user", id: "u1", text: "hello", time: { created: 1 } },
    {
      type: "assistant",
      id: "a1",
      agent: "build",
      time: { created: 2 },
      content: [{ type: "text", text }],
    },
  ];
}

/** The same transcript plus the prompt that was just sent (newest message). */
function messagesAfterPrompt(text = "streaming answer"): AnyMessage[] {
  return [
    ...messages(text),
    { type: "user", id: "u2", text: "a follow-up prompt", time: { created: 3 } },
  ];
}

function feedOf(list: AnyMessage[]): ReturnType<typeof createElement> {
  return createElement(Feed, {
    messages: list,
    sessionID: "ses_test",
    busy: true,
    showReasoning: "collapsed",
    shellToolCards: "latest",
    editToolCards: "latest",
    fullShellOutput: false,
    messageStats: false,
  });
}

function feedElement(text = "streaming answer"): ReturnType<typeof createElement> {
  return feedOf(messages(text));
}

/** Fake box for one element, so the question geometry can be driven precisely. */
function box(el: HTMLElement, top: number, bottom: number): void {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top }),
  });
}

function mountFeed(): ReturnType<typeof render> {
  return render(feedElement());
}

function wheelUp(scroller: HTMLElement, metrics: { top: number }, pixels: number): void {
  const wheel = new Event("wheel") as Event & { deltaY: number };
  wheel.deltaY = -pixels;
  scroller.dispatchEvent(wheel);
  metrics.top = Math.max(0, metrics.top - pixels);
  scroller.dispatchEvent(new Event("scroll"));
}

describe("feed scroll during streaming", () => {
  it("keeps a scroll-up that lands after a resize but before its frame", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1000, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(metrics.top, 600, "feed did not land at the bottom of the transcript");

      // A streamed chunk grows the content; the observer queues a glue frame.
      metrics.height = 1100;
      act(() => {
        for (const notify of [...observers]) notify();
      });
      assert.equal(frames.length, 1, "no bottom correction was queued for a pinned reader");

      // The reader scrolls up before that frame runs: wheel intent, then the
      // position change and its scroll event, exactly as a browser delivers them.
      act(() => {
        const wheel = new Event("wheel") as Event & { deltaY: number };
        wheel.deltaY = -120;
        scroller.dispatchEvent(wheel);
        metrics.top = 540;
        scroller.dispatchEvent(new Event("scroll"));
      });

      act(() => runFrames());

      assert.equal(metrics.top, 540, "a queued bottom correction undid the reader's scroll-up");
      const jump = mounted.container.querySelector(".feed-jump-stack .jump");
      assert.ok(jump, "the Jump to latest pill was not offered after scrolling up");
    } finally {
      mounted.unmount();
      restore();
    }
  });

  /**
   * Field report after the queued-frame fix: "still pinned to the bottom, I
   * cannot scroll up", timing it "on delta".
   *
   * A streamed update can make the transcript SHORTER (a tool row collapsing to
   * its summary, a live pane swapping to a final one). The browser then clamps
   * `scrollTop` to the new maximum, which reads as `distance 0` with no gesture
   * at all. Arming follow mode on position alone let that clamp silently undo
   * the reader's scroll-up and hide the Jump pill; the next delta then yanked
   * them to the tail, so the feed was unusable for the rest of the turn.
   */
  it("does not re-arm follow mode when a shrink clamps the reader to the new bottom", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1100, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(metrics.top, 700, "feed did not land at the bottom of the transcript");

      // The reader scrolls up while a turn is streaming.
      act(() => wheelUp(scroller, metrics, 200));
      assert.equal(metrics.top, 500, "the reader's scroll-up did not take effect");

      // A streamed update collapses a row: the content is now shorter than the
      // reader's position, so the browser clamps scrollTop to the new maximum.
      metrics.height = 700; // max = 300
      metrics.top = 300; // browser clamp, not a gesture
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });

      // The next delta grows the transcript again.
      mounted.rerender(feedElement("streaming answer with a lot more text now"));
      metrics.height = 900; // max = 500
      act(() => runFrames());

      assert.equal(
        metrics.top,
        300,
        "a shrink clamp re-armed follow mode, so the next delta yanked the reader",
      );
      const jump = mounted.container.querySelector(".feed-jump-stack .jump");
      assert.ok(jump, "the Jump to latest pill was hidden by a shrink clamp");
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("keeps following through a shrink clamp when the reader was already following", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1100, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(metrics.top, 700);

      // Shrink while pinned: the clamp must not be mistaken for a scroll-up.
      metrics.height = 800; // max = 400
      metrics.top = 400;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });

      // Next delta grows the transcript; a following reader belongs at the tail.
      mounted.rerender(feedElement("a longer answer after the shrink"));
      metrics.height = 1000; // max = 600
      act(() => runFrames());

      assert.equal(metrics.top, 600, "a pinned reader stopped following after a shrink clamp");
      const jump = mounted.container.querySelector(".feed-jump-stack .jump");
      assert.equal(jump, null, "the Jump pill appeared for a reader who never left the tail");
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("re-arms follow mode when the reader deliberately scrolls down to the bottom", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1100, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      act(() => wheelUp(scroller, metrics, 200));
      assert.equal(metrics.top, 500);

      // Scroll back down to the end on purpose.
      act(() => {
        metrics.top = 700;
        scroller.dispatchEvent(new Event("scroll"));
      });

      mounted.rerender(feedElement("another delta after returning to the tail"));
      metrics.height = 1200; // max = 800
      act(() => runFrames());

      assert.equal(metrics.top, 800, "a deliberate return to the bottom did not resume following");
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("never re-arms follow mode from its own correction", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1100, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      act(() => wheelUp(scroller, metrics, 300));
      assert.equal(metrics.top, 400);

      // A refresh re-renders without new content: nothing may move, and the
      // scroll event echoed by any correction may not restore follow mode.
      mounted.rerender(feedElement());
      act(() => runFrames());
      assert.equal(metrics.top, 400, "a re-render moved a reader who had scrolled up");

      const jump = mounted.container.querySelector(".feed-jump-stack .jump");
      assert.ok(jump, "the Jump pill disappeared after a re-render");
    } finally {
      mounted.unmount();
      restore();
    }
  });

  /**
   * Field report (2026-10-28, on 1.18.3): "when the chats are running I still
   * can't scroll up, I don't get Jump to latest, and it keeps jumping to the
   * latest message."
   *
   * Every test above mounts the feed with a transcript already present. A real
   * session does not: the empty state renders first, and the transcript replaces
   * it. Those are two different `div.feed-scroll` nodes, and the effects that
   * bind the scroll, wheel and resize listeners once (`[]`) stayed bound to the
   * unmounted empty-state node. Follow mode then never released, so the pill
   * never appeared and every delta yanked the reader to the tail.
   */
  /**
   * Field report (2026-11-11): "every time I press send, or click submit in a
   * card, it jumps to an earlier part of the conversation", with the Jump pill
   * showing and the reader at the bottom when they sent.
   *
   * Follow mode can be released without the reader moving (a replaced transcript
   * clamps `scrollTop`, a streamed delta rewrites the distance). Sending a prompt
   * has to re-attach the feed to the tail, because that is where the reply the
   * reader just asked for arrives.
   */
  /**
   * The lasting version of the same report, measured in a real browser with the
   * user's own transcript: the refetch after a send replaces the capped message
   * window, the browser clamps the view, and the run's deltas grow the content
   * before the scroll event is delivered. The reader must keep following.
   */
  it("keeps following when a replaced transcript clamps and a delta grows before the event", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1000, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(metrics.top, 600);

      // The list is replaced: the oldest turn falls out of the capped window, so
      // the document above the viewport is gone and the browser clamps.
      metrics.height = 600; // max = 200
      metrics.top = 200; // browser clamp, no gesture
      // A delta lands before the scroll event is dispatched.
      metrics.height = 620; // max = 220, so the distance is 20, not 0
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });

      // Following continues into the next delta.
      mounted.rerender(feedElement("a much longer streamed answer"));
      metrics.height = 900; // max = 500
      act(() => runFrames());

      assert.equal(metrics.top, 500, "a list-replacement clamp released follow mode");
      assert.equal(
        mounted.container.querySelector(".feed-jump-stack .jump"),
        null,
        "the Jump pill appeared for a reader who never left the tail",
      );
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("re-attaches to the tail when a prompt is sent from the tail", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1000, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(metrics.top, 600);

      // A small drift away from the tail (one clamp worth), not a deliberate
      // scroll into history.
      act(() => wheelUp(scroller, metrics, 20));
      assert.equal(metrics.top, 580);

      // The prompt lands and the transcript grows below it.
      mounted.rerender(feedOf(messagesAfterPrompt()));
      metrics.height = 1200; // max = 800
      act(() => runFrames());

      assert.equal(metrics.top, 800, "a sent prompt did not re-attach the feed to the tail");
      assert.equal(
        mounted.container.querySelector(".feed-jump-stack .jump"),
        null,
        "the Jump pill survived a prompt sent from the tail",
      );
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("leaves a reader who scrolled up in place when a prompt is sent", () => {
    const restore = installEnvironment();
    const mounted = mountFeed();
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "feed scroller missing");

      const metrics = { height: 1000, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      act(() => wheelUp(scroller, metrics, 400));
      assert.equal(metrics.top, 200);

      mounted.rerender(feedOf(messagesAfterPrompt()));
      metrics.height = 1400; // max = 1000
      act(() => runFrames());

      assert.equal(metrics.top, 200, "a sent prompt yanked a reader out of earlier history");
      assert.ok(
        mounted.container.querySelector(".feed-jump-stack .jump"),
        "the way back to the tail disappeared for a reader in history",
      );
    } finally {
      mounted.unmount();
      restore();
    }
  });

  it("keeps scroll handling after the empty state is replaced by the transcript", () => {
    const restore = installEnvironment();
    const empty = createElement(Feed, {
      messages: [],
      sessionID: "ses_test",
      busy: false,
      showReasoning: "collapsed",
      shellToolCards: "latest",
      editToolCards: "latest",
      fullShellOutput: false,
      messageStats: false,
    });
    const mounted = render(empty);
    try {
      // First paint is the empty state, exactly as a new or freshly opened
      // session renders it.
      assert.ok(mounted.container.querySelector(".feed-empty"), "the empty state did not render");

      // The first prompt lands: the transcript replaces the empty state.
      mounted.rerender(feedElement());
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement | null;
      assert.ok(scroller, "the transcript scroller did not render");

      const metrics = { height: 1000, viewport: 400, top: 0 };
      layout(scroller, metrics);
      act(() => runFrames());
      assert.equal(
        metrics.top,
        600,
        "the feed did not land at the bottom once the transcript arrived",
      );

      // The reader scrolls up while the turn is streaming.
      act(() => wheelUp(scroller, metrics, 200));
      assert.equal(metrics.top, 400, "the reader's own scroll-up did not take effect");
      const jump = mounted.container.querySelector(".feed-jump-stack .jump");
      assert.ok(jump, "no Jump to latest pill after scrolling up in a session that started empty");

      // The next streamed delta arrives. It must leave the reader where they are.
      mounted.rerender(feedElement("a longer streamed answer now"));
      metrics.height = 1200;
      act(() => runFrames());
      assert.equal(
        metrics.top,
        400,
        "a delta yanked the reader back to the bottom because the listeners were on the stale empty-state node",
      );
    } finally {
      mounted.unmount();
      restore();
    }
  });
});

/**
 * A pending question card is the one thing in the transcript the reader has to
 * act on. Its affordance used to be recomputed only in the scroll handler, so a
 * card pushed below the fold by streamed growth (no scroll involved) had no way
 * back to it.
 */
describe("pending question affordance", () => {
  function formElement(): ReturnType<typeof createElement> {
    return createElement(Feed, {
      messages: messages("streaming answer"),
      sessionID: "ses_test",
      busy: true,
      showReasoning: "collapsed",
      shellToolCards: "latest",
      editToolCards: "latest",
      fullShellOutput: false,
      messageStats: false,
      questionForms: [
        {
          id: "form_1",
          sessionID: "ses_test",
          title: "Which approach?",
          fields: [{ key: "choice", type: "string", title: "Choice" }],
        },
      ],
    });
  }

  it("offers Jump to question when a resize pushes the card below the fold", () => {
    const restore = installEnvironment();
    const mounted = render(formElement());
    try {
      const scroller = mounted.container.querySelector(".feed-scroll") as HTMLElement;
      const card = mounted.container.querySelector(".inline-question") as HTMLElement | null;
      assert.ok(card, "the pending question card was not rendered");

      // On screen: no pill.
      box(scroller, 0, 400);
      box(card, 100, 200);
      act(() => {
        for (const notify of [...observers]) notify();
      });
      assert.equal(
        mounted.container.querySelector(".question-jump"),
        null,
        "the pill was offered for a card that is already visible",
      );

      // Streamed growth moves the card out of view; there is no scroll event.
      box(card, 520, 620);
      act(() => {
        for (const notify of [...observers]) notify();
      });

      const pill = mounted.container.querySelector(".feed-jump-stack .question-jump");
      assert.ok(pill, "no Jump to question affordance after the card left the viewport");
    } finally {
      mounted.unmount();
      restore();
    }
  });
});
