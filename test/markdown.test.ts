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

  it("blocks dangerous URI schemes, event handlers and mutation-XSS payloads", () => {
    const payloads = [
      "[x](javascript:alert(1))",
      "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
      "[x](file:///etc/passwd)",
      '<a href="javascript:alert(1)">x</a>',
      '<svg onload="alert(1)"></svg>',
      "<img src=x onerror=alert(1)>",
      '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>">',
      "<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>",
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    ];
    for (const payload of payloads) {
      const html = renderMarkdown(payload);
      assert.ok(!/<script/i.test(html), `script survived: ${payload} -> ${html}`);
      assert.ok(!/\son[a-z]+\s*=/i.test(html), `event handler survived: ${payload} -> ${html}`);
      assert.ok(!/javascript:/i.test(html), `javascript scheme survived: ${payload} -> ${html}`);
      assert.ok(!/file:/i.test(html), `file scheme survived: ${payload} -> ${html}`);
      assert.ok(!/<iframe/i.test(html), `iframe survived: ${payload} -> ${html}`);
    }
  });

  it("keeps ordinary safe markdown links and text working", () => {
    const html = renderMarkdown("Open [docs](https://opencode.ai/docs) and **bold**.");
    assert.match(html, /href="https:\/\/opencode\.ai\/docs"/);
    assert.match(html, /<strong>bold<\/strong>/);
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
