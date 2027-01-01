import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateTerminalCommand } from "../src/terminalCommand";

describe("validateTerminalCommand", () => {
  it("accepts ordinary provider login commands", () => {
    assert.deepEqual(validateTerminalCommand(["claude", "auth", "login"]), {
      ok: true,
      parts: ["claude", "auth", "login"],
    });
    assert.deepEqual(validateTerminalCommand(["npx", "-y", "@scope/pkg@1.2.3"]), {
      ok: true,
      parts: ["npx", "-y", "@scope/pkg@1.2.3"],
    });
  });

  it("rejects shell metacharacters, whitespace and options in the executable slot", () => {
    for (const raw of [
      ["claude", "auth", "login; touch /tmp/x"],
      ["claude", "$(id)"],
      ["claude", "`id`"],
      ["claude", "auth", "login", "|", "sh"],
      ["claude", "auth login"],
      ["claude", "auth", "login\nrm -rf /"],
      ["claude", "a'b"],
      ["-x", "arg"],
    ]) {
      const result = validateTerminalCommand(raw);
      assert.equal(result.ok, false, JSON.stringify(raw));
    }
  });

  it("keeps the previous non-array and empty handling", () => {
    assert.deepEqual(validateTerminalCommand(undefined), { ok: true, parts: [] });
    assert.deepEqual(validateTerminalCommand(["", 3, "claude"]), {
      ok: true,
      parts: ["claude"],
    });
  });
});
