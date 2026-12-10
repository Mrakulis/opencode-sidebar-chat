import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, render } from "./reactHarness";
import { Feed } from "../webview-src/components/Feed";
import type { AnyMessage } from "../webview-src/lib/rpc";
import type { ShowReasoning } from "../src/protocol";

/**
 * `ui.showReasoning: "collapsed"` means collapsed.
 *
 * `Feed` hands the session-wide `busy` flag to every message, and `Reasoning`
 * used to open whenever it was set, so a running turn expanded the reasoning of
 * EVERY message in the transcript, history included, and each delta could undo
 * a manual click. The setting is the only thing that decides the initial state
 * now; `busy` drives the "streaming" label and caret alone. Mounting the real
 * `Feed` is the point: the flag is threaded through `Feed -> MessageGroup ->
 * Part -> Reasoning`, and a unit test of `Reasoning` would miss a regression in
 * that chain.
 */

function user(id: string, at: number): AnyMessage {
  return { type: "user", id, text: "go", time: { created: at } } as AnyMessage;
}

function thinking(id: string, at: number, text: string): AnyMessage {
  return {
    type: "assistant",
    id,
    agent: "build",
    time: { created: at },
    content: [{ type: "reasoning", text }],
  } as unknown as AnyMessage;
}

const turn = (at: number): AnyMessage[] => [
  user(`u${at}`, at),
  thinking(`a${at}`, at + 1, `thinking ${at}`),
];

function mount(
  messages: AnyMessage[],
  showReasoning: ShowReasoning,
  busy: boolean,
): ReturnType<typeof render> {
  return render(
    createElement(Feed, {
      messages,
      sessionID: "ses_reasoning",
      busy,
      showReasoning,
      shellToolCards: "collapsed",
      editToolCards: "collapsed",
      fullShellOutput: false,
      messageStats: false,
    }),
  );
}

/** One entry per reasoning block, in render order. */
function openBlocks(container: HTMLElement): boolean[] {
  return Array.from(container.querySelectorAll("details.reasoning")).map((el) =>
    el.hasAttribute("open"),
  );
}

/** Run `body` with a mounted feed, always unmounting. */
function withFeed(
  messages: AnyMessage[],
  showReasoning: ShowReasoning,
  busy: boolean,
  body: (view: ReturnType<typeof mount>) => void,
): void {
  const view = mount(messages, showReasoning, busy);
  try {
    body(view);
  } finally {
    view.unmount();
  }
}

describe("reasoning visibility", () => {
  it("keeps every block closed in collapsed mode while the session is idle", () => {
    withFeed([...turn(1), ...turn(3)], "collapsed", false, (view) => {
      assert.deepEqual(openBlocks(view.container), [false, false]);
    });
  });

  it("does not open history when the session goes busy", () => {
    withFeed([...turn(1), ...turn(3)], "collapsed", true, (view) => {
      assert.deepEqual(openBlocks(view.container), [false, false]);
    });
  });

  it("stays closed when the turn ends", () => {
    const messages = [...turn(1), ...turn(3)];
    withFeed(messages, "collapsed", false, (view) => {
      view.rerender(
        createElement(Feed, {
          messages,
          sessionID: "ses_reasoning",
          busy: true,
          showReasoning: "collapsed",
          shellToolCards: "collapsed",
          editToolCards: "collapsed",
          fullShellOutput: false,
          messageStats: false,
        }),
      );
      assert.deepEqual(openBlocks(view.container), [false, false]);
    });
  });

  it("keeps a block the reader opened while the step is still streaming", () => {
    const messages = turn(1);
    withFeed(messages, "collapsed", true, (view) => {
      const block = view.container.querySelector("details.reasoning");
      assert.ok(block, "the block renders");
      // What a click on the summary does.
      act(() => {
        block.setAttribute("open", "");
      });
      view.rerender(
        createElement(Feed, {
          messages: [...messages, thinking("a2", 5, "more thinking")],
          sessionID: "ses_reasoning",
          busy: true,
          showReasoning: "collapsed",
          shellToolCards: "collapsed",
          editToolCards: "collapsed",
          fullShellOutput: false,
          messageStats: false,
        }),
      );
      assert.equal(openBlocks(view.container)[0], true);
    });
  });

  it("opens blocks in expanded mode", () => {
    withFeed([...turn(1), ...turn(3)], "expanded", false, (view) => {
      assert.deepEqual(openBlocks(view.container), [true, true]);
    });
  });

  it("re-applies a visibility change to blocks already on screen", () => {
    const messages = [...turn(1), ...turn(3)];
    withFeed(messages, "collapsed", false, (view) => {
      view.rerender(
        createElement(Feed, {
          messages,
          sessionID: "ses_reasoning",
          busy: false,
          showReasoning: "expanded",
          shellToolCards: "collapsed",
          editToolCards: "collapsed",
          fullShellOutput: false,
          messageStats: false,
        }),
      );
      assert.deepEqual(openBlocks(view.container), [true, true]);
      view.rerender(
        createElement(Feed, {
          messages,
          sessionID: "ses_reasoning",
          busy: false,
          showReasoning: "collapsed",
          shellToolCards: "collapsed",
          editToolCards: "collapsed",
          fullShellOutput: false,
          messageStats: false,
        }),
      );
      assert.deepEqual(openBlocks(view.container), [false, false]);
    });
  });

  it("renders no block at all when hidden", () => {
    withFeed([...turn(1), ...turn(3)], "hide", true, (view) => {
      assert.equal(view.container.querySelectorAll("details.reasoning").length, 0);
    });
  });
});
