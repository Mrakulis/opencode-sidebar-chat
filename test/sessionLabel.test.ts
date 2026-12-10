import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { folderLeaf, sessionLabel, shortSessionId } from "../src/sessionLabel";

describe("folderLeaf", () => {
  it("takes the last segment of unix paths", () => {
    assert.equal(folderLeaf("/home/user/project"), "project");
  });
  it("tolerates windows separators and trailing slashes", () => {
    assert.equal(folderLeaf("D:\\projects\\MyApp\\"), "MyApp");
    assert.equal(folderLeaf("D:/projects/MyApp/"), "MyApp");
  });
  it("returns undefined for blank input", () => {
    assert.equal(folderLeaf(undefined), undefined);
    assert.equal(folderLeaf(null), undefined);
    assert.equal(folderLeaf("   "), undefined);
    assert.equal(folderLeaf(""), undefined);
  });
});

describe("shortSessionId", () => {
  it("takes the first 8 chars", () => {
    assert.equal(shortSessionId("ses_abcdef123456"), "ses_abcd");
  });
  it("handles missing ids", () => {
    assert.equal(shortSessionId(undefined), "");
    assert.equal(shortSessionId(null), "");
  });
});

describe("sessionLabel", () => {
  it("renders title and folder", () => {
    assert.equal(
      sessionLabel("Fix login", "/home/user/shop", "ses_1234567890"),
      "Fix login • shop",
    );
  });
  it("falls back to the short id for untitled sessions", () => {
    assert.equal(sessionLabel(undefined, "/home/user/shop", "ses_1234567890"), "ses_1234 • shop");
    assert.equal(sessionLabel("   ", undefined, "ses_1234567890"), "ses_1234");
  });
  it("omits the folder when there is no directory", () => {
    assert.equal(sessionLabel("Fix login", undefined, "ses_1234"), "Fix login");
  });
  it("returns the folder alone when both title and id are missing", () => {
    assert.equal(sessionLabel(undefined, "D:\\projects\\MyApp", undefined), "MyApp");
  });
});
