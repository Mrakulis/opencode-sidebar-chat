import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StatusStrip } from "../webview-src/components/StatusStrip";

/**
 * The background control is the only way to move running work out of the way
 * (there is no keybinding), so its visibility rules are worth pinning: it shows
 * only while there is work to move, and the label counts that work.
 */
function render(props: Partial<Parameters<typeof StatusStrip>[0]>): string {
  // createElement rather than JSX: the test runner compiles this file with the
  // root tsconfig, which has no JSX setting.
  return renderToStaticMarkup(
    createElement(StatusStrip, { connected: true, ctxPct: null, ...props }),
  );
}

describe("StatusStrip background control", () => {
  it("is hidden when nothing is running", () => {
    const html = render({ runningWork: 0, onBackgroundWork: () => undefined });
    assert.equal(html.includes("session-background"), false);
  });

  it("is hidden when no handler is wired", () => {
    const html = render({ runningWork: 2 });
    assert.equal(html.includes("session-background"), false);
  });

  it("counts one running tool", () => {
    const html = render({ runningWork: 1, onBackgroundWork: () => undefined });
    assert.ok(html.includes("session-background"));
    assert.ok(html.includes("1 running"));
    assert.ok(html.includes('aria-label="Send 1 running tool to the background"'));
  });

  it("counts several running tools", () => {
    const html = render({ runningWork: 3, onBackgroundWork: () => undefined });
    assert.ok(html.includes("3 running"));
    assert.ok(html.includes('aria-label="Send 3 running tools to the background"'));
  });
});
