import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildAutomationUpdate } from "../src/automationUpdate";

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
