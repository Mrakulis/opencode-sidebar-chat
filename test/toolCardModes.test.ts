import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { render } from "./reactHarness";
import { Feed } from "../webview-src/components/Feed";
import type { AnyMessage } from "../webview-src/lib/rpc";
import type { ToolCardMode } from "../src/protocol";

/**
 * Tool cards honour `opencode2.ui.shellToolCards` / `ui.editToolCards`.
 *
 * These settings shipped as booleans that nothing read: the feed threaded the
 * value through five components and hardcoded `false` at the last one. The
 * regression test therefore has to mount the real `Feed`, not the card, or the
 * discarded-at-the-end failure is invisible again.
 */

function user(id: string, at: number): AnyMessage {
  return { type: "user", id, text: "run it", time: { created: at } } as AnyMessage;
}

function shellCall(id: string, at: number): AnyMessage {
  return {
    type: "assistant",
    id,
    agent: "build",
    time: { created: at },
    content: [
      {
        type: "tool",
        id: `${id}-tool`,
        name: "bash",
        state: {
          status: "completed",
          input: { command: "echo hi" },
          content: [{ type: "text", text: "hi" }],
        },
      },
    ],
  } as unknown as AnyMessage;
}

function reply(id: string, at: number): AnyMessage {
  return {
    type: "assistant",
    id,
    agent: "build",
    time: { created: at },
    content: [{ type: "text", text: "done" }],
  } as unknown as AnyMessage;
}

function mount(messages: AnyMessage[], shell: ToolCardMode): HTMLElement {
  const mounted = render(
    createElement(Feed, {
      messages,
      sessionID: "ses_test",
      busy: false,
      showReasoning: "collapsed",
      shellToolCards: shell,
      editToolCards: shell,
      fullShellOutput: false,
      messageStats: false,
    }),
  );
  const container = mounted.container;
  // The harness keeps the root alive for the assertions below.
  roots.push(mounted.unmount);
  return container;
}

const roots: Array<() => void> = [];
process.on("exit", () => {
  for (const unmount of roots) unmount();
});

/** A card is open when its body rendered; the head is always present. */
function openCardCount(container: HTMLElement): number {
  return container.querySelectorAll(".tool-body").length;
}

describe("tool card modes", () => {
  it("keeps cards collapsed in collapsed mode, even in the newest turn", () => {
    const container = mount([user("u1", 1), shellCall("a1", 2)], "collapsed");
    assert.equal(openCardCount(container), 0);
  });

  it("opens cards in expanded mode", () => {
    const container = mount([user("u1", 1), shellCall("a1", 2)], "expanded");
    assert.equal(openCardCount(container), 1);
  });

  it("opens the newest turn in latest mode", () => {
    const container = mount([user("u1", 1), shellCall("a1", 2)], "latest");
    assert.equal(openCardCount(container), 1);
  });

  it("leaves an older turn closed in latest mode", () => {
    const container = mount([user("u1", 1), shellCall("a1", 2), user("u2", 3), reply("a2", 4)], "latest");
    assert.equal(openCardCount(container), 0);
  });

  it("opens a completed shell card in an older turn in expanded mode", () => {
    const container = mount([user("u1", 1), shellCall("a1", 2), user("u2", 3), reply("a2", 4)], "expanded");
    assert.equal(openCardCount(container), 1);
  });
});
