import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, render } from "./reactHarness";
import { Composer } from "../webview-src/components/Composer";

const noop = (): void => undefined;
const asyncNoop = async (): Promise<void> => undefined;

function mountComposer(variant?: string) {
  return render(
    createElement(Composer, {
      disabled: false,
      busy: false,
      sendKey: "enter",
      onSend: asyncNoop,
      onSendCommand: asyncNoop,
      onSendSkill: asyncNoop,
      onStop: noop,
      agents: [{ id: "build", name: "Build" }],
      connected: true,
      activeAgent: "build",
      agentName: "Build",
      models: [
        {
          id: "deepseek-v4.1-flash",
          providerID: "opencode",
          name: "DeepSeek V4.1 Flash 1214",
          variants: [{ id: "low" }, { id: "high" }],
        },
      ],
      hidden: [],
      favorites: [],
      defaultKey: "opencode/deepseek-v4.1-flash",
      recents: [],
      activeModel: variant
        ? { id: "deepseek-v4.1-flash", providerID: "opencode", variant }
        : { id: "deepseek-v4.1-flash", providerID: "opencode" },
      onPickModel: asyncNoop,
      onPickVariant: asyncNoop,
      onPickAgent: asyncNoop,
      onToggleFavorite: noop,
      onOpenManager: noop,
    }),
  );
}

describe("composer selector chips", () => {
  beforeEach(() => {
    try {
      globalThis.localStorage?.clear();
    } catch {
      /* the test environment has no web storage; components treat it as optional */
    }
  });

  it("shows one delivery toggle while idle and flips it on click", () => {
    const mounted = mountComposer();
    try {
      const toggle = mounted.container.querySelector<HTMLButtonElement>(".composer-delivery");
      assert.ok(toggle, "delivery toggle missing");
      assert.equal(toggle.tagName, "BUTTON");
      assert.equal(toggle.textContent, "Steer");
      assert.equal(mounted.container.querySelectorAll(".delivery-seg").length, 1);
      act(() => {
        toggle.click();
      });
      assert.equal(toggle.textContent, "Queue");
      assert.equal(toggle.getAttribute("data-mode"), "queue");
      act(() => {
        toggle.click();
      });
      assert.equal(toggle.textContent, "Steer");
      assert.equal(toggle.getAttribute("data-mode"), "steer");
    } finally {
      mounted.unmount();
    }
  });

  it("shows the active reasoning level beside the model chip", () => {
    const mounted = mountComposer("high");
    try {
      const chip = mounted.container.querySelector(".composer-chip-reasoning");
      assert.ok(chip, "reasoning chip missing");
      assert.equal(chip.textContent?.trim(), "high▾");
      assert.equal(chip.getAttribute("title"), "Reasoning: high");
    } finally {
      mounted.unmount();
    }
  });

  it("opens the model panel on the Reasoning tab from the reasoning chip", () => {
    const mounted = mountComposer("high");
    try {
      const chip = mounted.container.querySelector<HTMLButtonElement>(".composer-chip-reasoning");
      assert.ok(chip, "reasoning chip missing");
      act(() => {
        chip.click();
      });
      const tabs = [...mounted.container.querySelectorAll<HTMLButtonElement>(".sheet-tab")];
      const reasoning = tabs.find((tab) => tab.textContent === "Reasoning");
      assert.equal(reasoning?.getAttribute("aria-selected"), "true");
      assert.ok(
        mounted.container.querySelector('[role="radiogroup"][aria-label="Reasoning level"]'),
        "reasoning choices did not open",
      );
      assert.equal(chip.getAttribute("aria-expanded"), "true");
    } finally {
      mounted.unmount();
    }
  });
});
