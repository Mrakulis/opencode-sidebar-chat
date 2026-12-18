import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, callsFor, render, stubRpc } from "./reactHarness";
import { App } from "../webview-src/App";

/**
 * Headless smoke of the real `App` component. It mounts, subscribes, runs its
 * mount effects against a stub rpc, and renders the shell, then drives host
 * pushes through the real event router. This is the closest we can get to
 * "open the sidebar" without a VS Code host; it catches import cycles,
 * hook-order mistakes and mount-time crashes that unit tests cannot.
 */
function defaultRpc(method: string): unknown {
  if (method.endsWith(".list") || method === "sessions.active") return [];
  if (method === "companion.status") return { running: false };
  return undefined;
}

async function flushFrame(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("App mount smoke", () => {
  it("mounts and renders the shell without throwing", async (t) => {
    const stub = stubRpc(defaultRpc, t);
    const mounted = render(createElement(App));
    try {
      await flushFrame();
      assert.ok(mounted.container.innerHTML.length > 0, "App rendered no markup");
      assert.match(mounted.container.innerHTML, /composer/);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("handles a connection push and a staged prefill through the router", async (t) => {
    const stub = stubRpc(defaultRpc, t);
    const mounted = render(createElement(App));
    try {
      await flushFrame();

      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "connection", state: "connected" } }),
      );
      await flushFrame();
      assert.ok(
        callsFor(stub, "session.list").length >= 1,
        "connected did not trigger a session list refresh",
      );

      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "prefill", text: "hello from test" } }),
      );
      await flushFrame();
      const textarea = mounted.container.querySelector("textarea");
      assert.ok(textarea, "composer textarea missing");
      assert.match(textarea.value, /hello from test/);
      assert.equal(textarea.getAttribute("dir"), "auto");
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});
