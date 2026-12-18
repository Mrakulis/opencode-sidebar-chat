import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { automationUpdateFailure, buildAutomationUpdate } from "../src/automationUpdate";

describe("buildAutomationUpdate", () => {
  it("accepts a trimmed name", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", name: "  renamed  " }), {
      id: "aut_1",
      patch: { name: "renamed" },
    });
  });

  it("accepts a timeout string and false to clear it", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", timeout: "10 minutes" }), {
      id: "aut_1",
      patch: { timeout: "10 minutes" },
    });
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", timeout: false }), {
      id: "aut_1",
      patch: { timeout: false },
    });
  });

  it("accepts both fields together", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", name: "n", timeout: "30s" }), {
      id: "aut_1",
      patch: { name: "n", timeout: "30s" },
    });
  });

  it("explains an unsupported older daemon, but keeps a typed 404 message", () => {
    assert.deepEqual(automationUpdateFailure(404, "404 page not found"), {
      ok: false,
      unsupported: true,
      message: "Editing automations needs OpenCode 2.6.0 or newer.",
    });
    assert.deepEqual(automationUpdateFailure(405, ""), {
      ok: false,
      unsupported: true,
      message: "Editing automations needs OpenCode 2.6.0 or newer.",
    });
    assert.deepEqual(
      automationUpdateFailure(404, JSON.stringify({ message: "Automation not found: aut_1" })),
      { ok: false, message: "Automation not found: aut_1" },
    );
    assert.deepEqual(
      automationUpdateFailure(
        400,
        JSON.stringify({ message: "timeout is only allowed for code and shell actions" }),
      ),
      { ok: false, message: "timeout is only allowed for code and shell actions" },
    );
    assert.deepEqual(automationUpdateFailure(500, ""), {
      ok: false,
      message: "The daemon refused that change (HTTP 500).",
    });
  });

  it("rejects missing id, empty name, bad timeout and empty patches", () => {
    assert.throws(() => buildAutomationUpdate({}), /id/i);
    assert.throws(() => buildAutomationUpdate({ id: "" }), /id/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1" }), /name|timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", name: "   " }), /name/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", name: 4 }), /name/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: "" }), /timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: "  " }), /timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: 30 }), /timeout/i);
  });
});
