import assert from "node:assert/strict";
import { createElement } from "react";
import { describe, it } from "node:test";
import { act, callsFor, flush, render, stubRpc } from "./reactHarness";
import { BtwPanel } from "../webview-src/components/BtwPanel";

async function dispatchAsk(question: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "btwAsk", question } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(element: Element | null): Promise<void> {
  assert.ok(element, "expected an element to click");
  await act(async () => {
    (element as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("BtwPanel", () => {
  it("asks through btw.ask when the host posts a question and renders the markdown answer", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "btw.ask") return { text: "Because **step 2** failed." };
      return undefined;
    }, t);
    const mounted = render(
      createElement(BtwPanel, { data: { sessionID: "ses_1", sessionTitle: "Fix auth" } }),
    );
    try {
      await dispatchAsk("why did step 2 fail?");
      await flush();
      const calls = callsFor(stub, "btw.ask");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.params, {
        sessionID: "ses_1",
        question: "why did step 2 fail?",
      });
      const text = mounted.container.textContent ?? "";
      assert.match(text, /why did step 2 fail\?/);
      assert.match(text, /Because step 2 failed\./);
      assert.ok(mounted.container.querySelector(".md strong"), "markdown was rendered");
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("shows a failed answer with a retry button that recovers", async (t) => {
    let fail = true;
    const stub = stubRpc((method) => {
      if (method === "btw.ask") {
        if (fail) throw new Error("provider is down");
        return { text: "Recovered answer" };
      }
      return undefined;
    }, t);
    const mounted = render(createElement(BtwPanel, { data: { sessionID: "ses_1" } }));
    try {
      await dispatchAsk("why?");
      await flush();
      assert.match(mounted.container.textContent ?? "", /provider is down/);
      const retry = Array.from(mounted.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "retry",
      );
      fail = false;
      await click(retry ?? null);
      await flush();
      assert.match(mounted.container.textContent ?? "", /Recovered answer/);
      assert.doesNotMatch(mounted.container.textContent ?? "", /provider is down/);
      assert.equal(callsFor(stub, "btw.ask").length, 2);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("treats an empty answer as no answer rather than an error", async (t) => {
    const stub = stubRpc((method) => (method === "btw.ask" ? { text: "   " } : undefined), t);
    const mounted = render(createElement(BtwPanel, { data: { sessionID: "ses_1" } }));
    try {
      await dispatchAsk("anything?");
      await flush();
      assert.match(mounted.container.textContent ?? "", /No answer came back\./);
      assert.equal(mounted.container.querySelector(".btw-panel-error"), null);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("lets the user ask a follow-up question from the panel", async (t) => {
    const stub = stubRpc((method) => (method === "btw.ask" ? { text: "ok" } : undefined), t);
    const mounted = render(createElement(BtwPanel, { data: { sessionID: "ses_1" } }));
    try {
      await dispatchAsk("first?");
      await flush();
      const textarea = mounted.container.querySelector(
        "#btw-followup",
      ) as HTMLTextAreaElement | null;
      assert.ok(textarea, "follow-up box is present");
      await act(async () => {
        const proto = Object.getPrototypeOf(textarea) as object;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        setter?.call(textarea, "second?");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const askButton = Array.from(mounted.container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "ask",
      );
      await click(askButton ?? null);
      await flush();
      const calls = callsFor(stub, "btw.ask");
      assert.equal(calls.length, 2);
      assert.equal(calls[1]?.params.question, "second?");
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});
