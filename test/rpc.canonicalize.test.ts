import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalizeDirectory } from "../src/directory";

/**
 * VERIFIED LIVE 2026-08-26: a lowercase drive letter in a session location
 * crashes the V2 server's instruction initializer — every prompt on such a
 * session fails silently (Instructions.InitializationBlocked).
 */
describe("canonicalizeDirectory", () => {
  const winOnly = { skip: process.platform !== "win32" };

  it("uppercases a lowercase win32 drive letter", winOnly, () => {
    assert.equal(canonicalizeDirectory("e:\\projects\\proj"), "E:\\projects\\proj");
    assert.equal(canonicalizeDirectory("e:/projects/proj"), "E:\\projects\\proj");
  });
  it("leaves uppercase drives untouched", winOnly, () => {
    assert.equal(canonicalizeDirectory("E:\\projects\\proj"), "E:\\projects\\proj");
  });
  it("normalizes mixed separators", winOnly, () => {
    assert.equal(
      canonicalizeDirectory("e:/projects/Demo Project"),
      "E:\\projects\\Demo Project",
    );
  });
});
