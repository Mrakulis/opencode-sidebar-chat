import "./domEnv";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

// Load the renderer after the DOM environment exists: DOMPurify binds to the
// global window when its module is first evaluated.
const { renderMarkdown } =
  require("../webview-src/lib/markdown") as typeof import("../webview-src/lib/markdown");

/**
 * `renderMarkdown` feeds `dangerouslySetInnerHTML`, so these pin the two
 * barriers that protect it: escaping inside custom diff markup, and DOMPurify
 * stripping dangerous attributes/tags.
 */
describe("renderMarkdown", () => {
  it("strips scripts and event handlers", () => {
    // happy-dom's DOMParser mangles multi-root fragments; assert one construct
    // at a time so the sanitizer is exercised for each.
    assert.doesNotMatch(renderMarkdown("<script>alert(1)</script>"), /<script/i);
    assert.doesNotMatch(renderMarkdown('<div onerror="alert(2)">x</div>'), /onerror/i);
  });

  it("strips inline style attributes from markdown HTML", () => {
    const html = renderMarkdown('<div style="position:fixed;inset:0;z-index:9999">click</div>');
    assert.ok(!/style\s*=/i.test(html), html);
    assert.match(html, /click/);
  });

  it("escapes diff content lines instead of treating them as markup", () => {
    const html = renderMarkdown("```diff\n--- a\n+++ b\n-<b>old</b>\n+<i>new</i>\n```");
    assert.match(html, /diff-line del/);
    assert.match(html, /diff-line add/);
    assert.ok(!html.includes("<b>old</b>"), "removed line markup must be escaped");
    assert.ok(!html.includes("<i>new</i>"), "added line markup must be escaped");
    assert.match(html, /&lt;b&gt;old&lt;\/b&gt;/);
  });

  it("returns equal output for repeated renders of the same text", () => {
    const text = "## title\n\nsome **bold** text\n\n```ts\nconst x = 1;\n```";
    const first = renderMarkdown(text);
    const second = renderMarkdown(text);
    assert.equal(second, first);
    assert.match(first, /<strong>bold<\/strong>/);
  });
});
