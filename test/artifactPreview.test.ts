import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeArtifactHtml, normalizeFiles, pickArtifactEntry } from "../src/artifactPreview";

/**
 * The artifact preview document. These assertions are about *policy* as much as
 * markup: the CSP, the script ban and the banner are the parts a refactor can
 * silently drop while the page still looks right in a screenshot.
 */

const files = {
  "index.html": [
    "<!doctype html>",
    "<html><head><title>x</title>",
    '<link rel="stylesheet" href="app.css">',
    '<link rel="stylesheet" href="https://cdn.example/x.css">',
    '<link rel="stylesheet" href="missing.css">',
    "</head><body><h1>hi</h1>",
    '<img src="data:image/png;base64,AAAA">',
    "<script>alert(1)</script>",
    "</body></html>",
  ].join(""),
  "app.css": "body{color:red}",
};

describe("normalizeFiles", () => {
  it("agrees on ./a.css, a.css and /a.css", () => {
    assert.deepEqual(normalizeFiles({ "./a.css": "x", "/b.css": "y", "c.css": "z" }), {
      "a.css": "x",
      "b.css": "y",
      "c.css": "z",
    });
  });

  it("drops non-string values and empty keys", () => {
    assert.deepEqual(normalizeFiles({ a: "ok", b: 1 as unknown as string, "": "gone" }), {
      a: "ok",
    });
  });
});

describe("pickArtifactEntry", () => {
  it("prefers the declared entry, then index.html, then any html", () => {
    const map = { "index.html": "", "page.html": "", "deep/x.html": "" };
    assert.equal(pickArtifactEntry(map, "deep/x.html"), "deep/x.html");
    assert.equal(pickArtifactEntry(map), "index.html");
    assert.equal(pickArtifactEntry({ "page.html": "", "a.js": "" }), "page.html");
  });

  it("matches the declared entry case-insensitively and normalizes it", () => {
    assert.equal(pickArtifactEntry({ "Index.HTML": "" }, "./index.html"), "Index.HTML");
  });

  it("answers undefined when there is no HTML at all", () => {
    assert.equal(pickArtifactEntry({ "main.js": "", "style.css": "" }), undefined);
    assert.equal(pickArtifactEntry({}), undefined);
  });
});

describe("composeArtifactHtml", () => {
  const doc = composeArtifactHtml(files, "index.html", "My report");

  it("puts the policy before anything the document references", () => {
    assert.match(doc.html, /Content-Security-Policy/);
    assert.match(doc.html, /script-src 'none'/);
    const policyAt = doc.html.indexOf("Content-Security-Policy");
    const scriptAt = doc.html.indexOf("<script>");
    assert.ok(
      policyAt > 0 && policyAt < scriptAt,
      "CSP must precede the document's own script tag",
    );
  });

  it("inlines a local stylesheet and leaves a remote one alone", () => {
    assert.match(doc.html, /<style data-artifact-file="app\.css">/);
    assert.match(doc.html, /body\{color:red\}/);
    assert.match(doc.html, /https:\/\/cdn\.example\/x\.css/);
    assert.deepEqual(doc.inlined, ["app.css"]);
  });

  it("reports a stylesheet it could not find instead of silently dropping it", () => {
    assert.deepEqual(doc.missing, ["missing.css"]);
    assert.match(doc.html, /missing\.css/);
  });

  it("adds the banner and says scripts are disabled", () => {
    assert.match(doc.html, /id="oc2-artifact-banner"/);
    assert.match(doc.html, /scripts disabled/);
    assert.equal(doc.fileCount, 2);
    assert.equal(doc.entry, "index.html");
  });

  it("keeps the data-uri image, which needs no network", () => {
    assert.match(doc.html, /data:image\/png;base64,AAAA/);
  });

  it("handles a document with no head by putting the policy first", () => {
    const bare = composeArtifactHtml({ "a.html": "<h1>hi</h1>" }, "a.html", "t");
    assert.ok(bare.html.indexOf("Content-Security-Policy") < bare.html.indexOf("<h1>"));
    assert.match(bare.html, /id="oc2-artifact-banner"/);
  });

  it("answers an empty document when there is no HTML to render", () => {
    const none = composeArtifactHtml({ "main.js": "alert(1)" }, "index.html", "t");
    assert.equal(none.html, "");
    assert.equal(none.fileCount, 1);
    assert.equal(none.entry, undefined);
  });

  it("resolves a stylesheet relative to a nested entry file", () => {
    const nested = composeArtifactHtml(
      { "site/index.html": '<link rel="stylesheet" href="theme.css">', "site/theme.css": "b{}" },
      "site/index.html",
      "t",
    );
    assert.deepEqual(nested.inlined, ["site/theme.css"]);
  });

  it("escapes the title it puts in the banner", () => {
    const quoted = composeArtifactHtml({ "index.html": "<p>x</p>" }, "index.html", '<b>&"x"');
    assert.ok(!quoted.html.includes("<strong><b>"), "title must not inject markup");
    assert.match(quoted.html, /&lt;b&gt;&amp;&quot;x&quot;/);
  });
});
