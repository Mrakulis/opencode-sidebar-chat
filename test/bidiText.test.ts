import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";

/**
 * Bidi contract: direction is resolved by the browser (`dir="auto"` plus
 * `unicode-bidi: plaintext`), and the things that must never follow it are
 * pinned in CSS. Nothing about an LTR-only stylesheet looks wrong until a
 * Persian message arrives, so a refactor can drop these silently. The tests
 * read the sources rather than the DOM because happy-dom does not implement the
 * Unicode bidirectional algorithm, so a rendered assertion would prove nothing.
 */
const css = readFileSync("webview-src/styles.css", "utf8");
const feed = readFileSync("webview-src/components/Feed.tsx", "utf8");
const composer = readFileSync("webview-src/components/Composer.tsx", "utf8");
const voice = readFileSync("resources/voice/index.html", "utf8");

describe("bidirectional text contract", () => {
  it("resolves message prose per paragraph, not once per container", () => {
    assert.match(css, /unicode-bidi:\s*plaintext;/);
    assert.match(
      css,
      /\.bubble,[\s\S]{0,600}?unicode-bidi:\s*plaintext;\s*\n\s*text-align:\s*start;/,
      "prose rule must pair plaintext with text-align: start",
    );
  });

  it("pins code, tables and diffs to ltr with isolation", () => {
    assert.match(
      css,
      /\.md pre,\s*\n\.md pre code,\s*\n\.md code,[\s\S]{0,700}?direction:\s*ltr;\s*\n\s*unicode-bidi:\s*isolate;/,
      "code blocks must be pinned ltr + isolate",
    );
    assert.match(
      css,
      /\.md table,\s*\n\.md td,\s*\n\.md th,[\s\S]{0,400}?direction:\s*ltr;/,
      "tables must stay ltr so column order does not flip",
    );
    assert.match(css, /\.shell-output,[\s\S]{0,400}?unicode-bidi:\s*isolate;/);
    assert.match(css, /\.diff,[\s\S]{0,200}?direction:\s*ltr;/);
  });

  it("keeps a forced mode for each setting value", () => {
    assert.match(css, /:root\[data-text-direction="rtl"\] \.bubble/);
    assert.match(css, /:root\[data-text-direction="ltr"\] \.bubble/);
    // plaintext ignores a forced direction, so both forced modes must undo it.
    const forced = css.slice(css.indexOf(":root[data-text-direction=\"rtl\"]"));
    assert.match(forced, /unicode-bidi:\s*normal;/);
  });

  it("asks the browser for direction on every text entry point", () => {
    assert.match(feed, /className="bubble"\s*\n\s*dir="auto"/, "user bubble needs dir=auto");
    assert.match(feed, /className="md"\s*\n\s*dir="auto"/, "assistant markdown needs dir=auto");
    assert.match(composer, /<textarea\s*\n\s*ref=\{ref\}\s*\n\s*dir="auto"/, "composer needs dir=auto");
    assert.match(voice, /what\.dir = "auto";/, "voice transcript needs dir=auto");
  });
});
