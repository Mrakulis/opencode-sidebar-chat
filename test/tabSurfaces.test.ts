import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { panelTitle } from "../src/panelTitle";

describe("panelTitle", () => {
  it("uses the prefix alone when there is no text", () => {
    assert.equal(panelTitle("Side thread", undefined), "Side thread");
    assert.equal(panelTitle("Side thread", "   "), "Side thread");
  });

  it("collapses newlines and trims the label", () => {
    assert.equal(
      panelTitle("Side question", "  why did\nstep 2   fail?  "),
      "Side question · why did step 2 fail?",
    );
  });

  it("clips long text to the panel title width", () => {
    const title = panelTitle("Side thread", "a".repeat(60), 20);
    assert.equal(title, `Side thread · ${"a".repeat(19)}…`);
    assert.ok(title.length <= "Side thread · ".length + 20);
  });
});

describe("webview hello handshake", () => {
  it("main.tsx announces readiness so staged selections, prefills and drawers flush", () => {
    const source = readFileSync("webview-src/main.tsx", "utf8");
    assert.match(source, /postMessageToHost\(\{\s*type:\s*"hello"\s*\}\)/);
  });

  it("btw.tsx loads the dedicated BtwPanel component", () => {
    const source = readFileSync("webview-src/btw.tsx", "utf8");
    assert.match(source, /from "\.\/components\/BtwPanel"/);
  });
});
