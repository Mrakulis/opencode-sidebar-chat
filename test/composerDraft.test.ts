import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeDraft } from "../webview-src/lib/composerDraft";

describe("mergeDraft", () => {
  it("returns the staged text unchanged when there is no draft", () => {
    assert.equal(mergeDraft("", "staged"), "staged");
  });

  it("keeps the draft when the staged text is empty", () => {
    assert.equal(mergeDraft("typed", ""), "typed");
  });

  it("appends the staged text below the draft", () => {
    assert.equal(mergeDraft("typed", "staged"), "typed\n\nstaged");
  });

  it("never discards the draft, which is the whole point", () => {
    const merged = mergeDraft("please be careful", "// f.ts:1\n```ts\nx\n```\n\n");
    assert.ok(merged.startsWith("please be careful"));
    assert.ok(merged.includes("// f.ts:1"));
  });

  it("treats a whitespace-only draft as empty", () => {
    assert.equal(mergeDraft("   \n\n", "staged"), "staged");
  });

  it("collapses the join when the draft ends in blank lines", () => {
    assert.equal(mergeDraft("typed\n\n\n", "staged"), "typed\n\nstaged");
  });

  it("drops leading blank lines on the staged text", () => {
    assert.equal(mergeDraft("typed", "\n\nstaged"), "typed\n\nstaged");
  });
});
