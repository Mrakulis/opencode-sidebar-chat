import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { WireForm } from "../src/protocol";
import { render } from "./reactHarness";
import { FormAnswerCard } from "../webview-src/components/FormCard";

describe("FormAnswerCard", () => {
  it("keeps selected option labels visible in the read-only card", () => {
    const form: WireForm = {
      id: "form-1",
      sessionID: "session-1",
      title: "Choose a path",
      fields: [
        {
          key: "path",
          title: "Path",
          type: "string",
          required: true,
          options: [
            { label: "Fast path", value: "fast" },
            { label: "Safe path", value: "safe" },
          ],
        },
        { key: "notes", title: "Notes", type: "string" },
      ],
    };
    const mounted = render(
      createElement(FormAnswerCard, {
        form,
        values: { path: "safe", notes: "Keep the current behavior" },
      }),
    );
    try {
      const text = mounted.container.textContent ?? "";
      assert.match(text, /answered/);
      assert.match(text, /Safe path/);
      assert.match(text, /Keep the current behavior/);
      assert.equal(mounted.container.querySelectorAll(".form-answer-value").length, 2);
    } finally {
      mounted.unmount();
    }
  });
});
