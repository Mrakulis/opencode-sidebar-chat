import { describe, it } from "node:test";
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
