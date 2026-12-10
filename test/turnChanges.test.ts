import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isEditTool, lastTurnChanges } from "../webview-src/lib/turnChanges";

function tool(name: string, input: Record<string, unknown>) {
  return { type: "tool", name, state: { status: "completed", input } };
}

function assistant(...content: unknown[]) {
  return { type: "assistant", id: "a", content };
}

const user = { type: "user", id: "u", text: "do it", time: { created: 1 } };

describe("isEditTool", () => {
  it("recognizes the known edit tools", () => {
    assert.equal(isEditTool("edit"), true);
    assert.equal(isEditTool("write"), true);
    assert.equal(isEditTool("multiedit"), true);
  });

  it("recognizes the edit/patch family by name", () => {
    assert.equal(isEditTool("str_replace_editor"), true);
    assert.equal(isEditTool("apply_patch"), true);
  });

  it("rejects reads, shells and unknown tools", () => {
    assert.equal(isEditTool("read"), false);
    assert.equal(isEditTool("bash"), false);
    assert.equal(isEditTool(undefined), false);
  });
});

describe("lastTurnChanges", () => {
  it("returns nothing when there is no user message to anchor a turn", () => {
    assert.deepEqual(lastTurnChanges([assistant(tool("edit", { filePath: "a.ts" }))]), []);
  });

  it("returns nothing before the turn has written anything", () => {
    assert.deepEqual(lastTurnChanges([user, assistant(tool("read", { filePath: "a.ts" }))]), []);
  });

  it("reports a file written in the current turn", () => {
    const rows = lastTurnChanges([user, assistant(tool("edit", { filePath: "src/a.ts" }))]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.path, "src/a.ts");
  });

  it("ignores edits from an earlier turn", () => {
    const firstUser = { type: "user", id: "u1", text: "first" };
    const rows = lastTurnChanges([
      firstUser,
      assistant(tool("edit", { filePath: "old.ts" })),
      user,
      assistant(tool("edit", { filePath: "new.ts" })),
    ]);
    assert.deepEqual(
      rows.map((r) => r.path),
      ["new.ts"],
    );
  });

  it("accepts path as well as filePath", () => {
    const rows = lastTurnChanges([user, assistant(tool("write", { path: "b.ts", content: "x" }))]);
    assert.deepEqual(
      rows.map((r) => r.path),
      ["b.ts"],
    );
  });

  it("merges repeat edits to one file and sums their totals", () => {
    const rows = lastTurnChanges([
      user,
      assistant(
        tool("edit", { filePath: "a.ts", oldString: "one", newString: "two" }),
        tool("edit", { filePath: "a.ts", oldString: "three", newString: "four" }),
      ),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.additions, 2);
    assert.equal(rows[0]!.deletions, 2);
  });

  it("counts a write as additions and an edit as a -/+ pair", () => {
    const [written] = lastTurnChanges([
      user,
      assistant(tool("write", { filePath: "n.ts", content: "a\nb" })),
    ]);
    assert.deepEqual(written, { path: "n.ts", additions: 2, deletions: 0 });
    const [edited] = lastTurnChanges([
      user,
      assistant(tool("edit", { filePath: "e.ts", oldString: "old", newString: "new" })),
    ]);
    assert.deepEqual(edited, { path: "e.ts", additions: 1, deletions: 1 });
  });

  it("does not cap the totals at the render limit", () => {
    const long = Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n");
    const [row] = lastTurnChanges([
      user,
      assistant(tool("write", { filePath: "big.ts", content: long })),
    ]);
    assert.equal(row!.additions, 900);
  });

  it("keeps first-touch order", () => {
    const rows = lastTurnChanges([
      user,
      assistant(
        tool("edit", { filePath: "z.ts" }),
        tool("edit", { filePath: "a.ts" }),
        tool("edit", { filePath: "m.ts" }),
      ),
    ]);
    assert.deepEqual(
      rows.map((r) => r.path),
      ["z.ts", "a.ts", "m.ts"],
    );
  });

  it("survives malformed parts instead of throwing", () => {
    const rows = lastTurnChanges([
      user,
      assistant(null, { type: "tool" }, { type: "tool", name: "edit" }, { type: "text" }),
    ]);
    assert.deepEqual(rows, []);
  });
});
