import { act, callsFor, flush, render, stubRpc } from "./reactHarness";
import { createElement } from "react";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SchedulesDrawer } from "../webview-src/components/SchedulesDrawer";
import { AssetsDrawer } from "../webview-src/components/AssetsDrawer";

async function click(element: Element | null): Promise<void> {
  assert.ok(element, "expected an element to click");
  await act(async () => {
    (element as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;
}

describe("SchedulesDrawer edit", () => {
  it("keeps the daemon refusal visible instead of reloading it away", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "schedules.list") {
        return {
          available: true,
          kind: "automation",
          rows: [
            {
              id: "aut_1",
              name: "prompt auto",
              status: "active",
              trigger: { type: "every", every: "1h" },
              action: { type: "prompt", prompt: "review", to: { session: "ses_1" } },
              actionKind: "prompt",
            },
          ],
        };
      }
      if (method === "schedules.update") {
        return { ok: false, message: "timeout is only allowed for code and shell actions" };
      }
      return undefined;
    }, t);
    const mounted = render(createElement(SchedulesDrawer, { onClose: () => undefined }));
    try {
      await flush();
      await click(buttonByText(mounted.container, "edit") ?? null);
      assert.equal(
        mounted.container.querySelector('[aria-label="Automation timeout"]'),
        null,
        "a prompt automation has no timeout field",
      );
      const input = mounted.container.querySelector(
        '[aria-label="Automation name"]',
      ) as HTMLInputElement | null;
      assert.ok(input, "the name field is visible while editing");
      await act(async () => {
        const proto = Object.getPrototypeOf(input) as object;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        setter?.call(input, "renamed auto");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(buttonByText(mounted.container, "save") ?? null);
      await flush();
      assert.match(
        mounted.container.textContent ?? "",
        /timeout is only allowed for code and shell actions/,
      );
      assert.equal(callsFor(stub, "schedules.update").length, 1);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("SchedulesDrawer timeout edits", () => {
  it("clears a code automation timeout with false and leaves the name out when unchanged", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "schedules.list") {
        return {
          available: true,
          kind: "automation",
          rows: [
            {
              id: "aut_code",
              name: "code auto",
              status: "active",
              trigger: { type: "every", every: "1h" },
              action: { type: "code", code: "1" },
              timeout: "1 minute",
              actionKind: "code",
            },
          ],
        };
      }
      if (method === "schedules.update") return { ok: true };
      return undefined;
    }, t);
    const mounted = render(createElement(SchedulesDrawer, { onClose: () => undefined }));
    try {
      await flush();
      await click(buttonByText(mounted.container, "edit") ?? null);
      const timeout = mounted.container.querySelector(
        '[aria-label="Automation timeout"]',
      ) as HTMLInputElement | null;
      assert.ok(timeout, "code automations expose a timeout field");
      await act(async () => {
        const proto = Object.getPrototypeOf(timeout) as object;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        setter?.call(timeout, "");
        timeout.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(buttonByText(mounted.container, "save") ?? null);
      await flush();
      const calls = callsFor(stub, "schedules.update");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.params, {
        id: "aut_code",
        name: "code auto",
        trigger: { type: "every", every: "1h" },
        action: { type: "code", code: "1" },
        timeout: false,
      });
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("SchedulesDrawer create", () => {
  it("creates a prompt automation in the active session", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "schedules.list") return { available: true, kind: "automation", rows: [] };
      if (method === "schedules.create") return { ok: true, id: "aut_new" };
      return undefined;
    }, t);
    const mounted = render(
      createElement(SchedulesDrawer, {
        sessionID: "ses_1",
        onClose: () => undefined,
      }),
    );
    const setValue = async (
      element: HTMLInputElement | HTMLTextAreaElement | null,
      value: string,
    ): Promise<void> => {
      assert.ok(element, "expected the form field");
      await act(async () => {
        const proto = Object.getPrototypeOf(element) as object;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        setter?.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    try {
      await flush();
      await click(buttonByText(mounted.container, "new automation") ?? null);
      await setValue(
        mounted.container.querySelector(
          '[aria-label="Automation name"]',
        ) as HTMLInputElement | null,
        "nightly review",
      );
      await setValue(
        mounted.container.querySelector('[aria-label="Interval"]') as HTMLInputElement | null,
        "30m",
      );
      await setValue(
        mounted.container.querySelector('[aria-label="Prompt"]') as HTMLTextAreaElement | null,
        "review the diff",
      );
      await click(buttonByText(mounted.container, "create") ?? null);
      await flush();
      const calls = callsFor(stub, "schedules.create");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.params, {
        name: "nightly review",
        trigger: { type: "every", every: "30m" },
        action: { type: "prompt", prompt: "review the diff", to: { session: "ses_1" } },
        sessionID: "ses_1",
      });
      assert.equal(callsFor(stub, "schedules.list").length, 2);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});

describe("AssetsDrawer states", () => {
  it("shows an RPC error without also claiming the session has no assets", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "assets.list") throw new Error("daemon failed");
      return undefined;
    }, t);
    const mounted = render(
      createElement(AssetsDrawer, { sessionID: "ses_1", onClose: () => undefined }),
    );
    try {
      await flush();
      const text = mounted.container.textContent ?? "";
      assert.match(text, /daemon failed/);
      assert.doesNotMatch(text, /no indexed assets/i);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("shows an open failure reason instead of silently doing nothing", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "assets.list") {
        return {
          available: true,
          rows: [
            {
              id: "a1",
              messageID: "m1",
              source: "tool",
              type: "image",
              mime: "image/png",
              key: "k",
              time: { created: 1, updated: 1 },
            },
          ],
        };
      }
      if (method === "assets.open") return { opened: false, reason: "missing-file" };
      return undefined;
    }, t);
    const mounted = render(
      createElement(AssetsDrawer, { sessionID: "ses_1", onClose: () => undefined }),
    );
    try {
      await flush();
      await click(buttonByText(mounted.container, "open") ?? null);
      await flush();
      assert.match(mounted.container.textContent ?? "", /no longer exists/);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });

  it("explains the flag-off state instead of showing an empty list", async (t) => {
    const stub = stubRpc((method) => {
      if (method === "assets.list") {
        return {
          available: false,
          reason: "disabled",
          message: "Session assets are off. Turn on the session_asset flag.",
        };
      }
      return undefined;
    }, t);
    const mounted = render(
      createElement(AssetsDrawer, { sessionID: "ses_1", onClose: () => undefined }),
    );
    try {
      await flush();
      const text = mounted.container.textContent ?? "";
      assert.match(text, /session_asset/);
      assert.doesNotMatch(text, /no indexed assets/i);
    } finally {
      mounted.unmount();
      stub.restore();
    }
  });
});
