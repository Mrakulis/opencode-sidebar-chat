import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describeWebCommand,
  formatWebSearchPrompt,
  parseWebCommand,
} from "../webview-src/lib/websearch";

describe("parseWebCommand", () => {
  it("reads the query after the command", () => {
    assert.deepEqual(parseWebCommand("/web tailwind v4"), { query: "tailwind v4" });
    assert.deepEqual(parseWebCommand("  /web   spaced   out  "), { query: "spaced   out" });
  });
  it("accepts a multi-line query", () => {
    assert.deepEqual(parseWebCommand("/web first line\nsecond line"), {
      query: "first line\nsecond line",
    });
  });
  it("ignores anything that is not the command", () => {
    assert.equal(parseWebCommand("web query"), undefined);
    assert.equal(parseWebCommand("/web"), undefined);
    assert.equal(parseWebCommand("/web   "), undefined);
    assert.equal(parseWebCommand("/website thing"), undefined);
    assert.equal(parseWebCommand(""), undefined);
  });
});

describe("formatWebSearchPrompt", () => {
  const reply = {
    providerID: "exa",
    results: [
      { title: "Tailwind v4", url: "https://tailwindcss.com/blog/v4", content: "Release notes." },
      { title: "Upgrade guide", url: "https://example.com/upgrade", content: "Migration steps." },
    ],
  };

  it("states the query, the provider and the request", () => {
    const text = formatWebSearchPrompt("tailwind v4", reply);
    assert.match(text, /I ran a web search for "tailwind v4" via exa\./);
    assert.match(text, /1\. Tailwind v4/);
    assert.match(text, /https:\/\/tailwindcss\.com\/blog\/v4/);
    assert.match(text, /2\. Upgrade guide/);
    assert.match(text, /Request: tailwind v4$/);
  });

  it("omits the provider when the server did not report one", () => {
    const text = formatWebSearchPrompt("q", { results: [{ url: "https://x" }] });
    assert.match(text, /I ran a web search for "q"\./);
    assert.match(text, /1\. \(untitled\)/);
    assert.match(text, /https:\/\/x/);
  });

  it("bounds how many results and how much of each one is sent", () => {
    const many = {
      results: Array.from({ length: 9 }, (_, i) => ({
        title: `r${i}`,
        url: `https://e${i}`,
        content: "x".repeat(5000),
      })),
    };
    const text = formatWebSearchPrompt("q", many, { maxResults: 3, maxCharsPerResult: 20 });
    assert.match(text, /1\. r0/);
    assert.match(text, /3\. r2/);
    assert.doesNotMatch(text, /4\. r3/);
    assert.match(text, /Showing the top 3 of 9 results/);
    assert.ok(text.length < 1200, `prompt stayed bounded (was ${text.length})`);
  });

  it("says when nothing came back instead of leaving a gap", () => {
    const text = formatWebSearchPrompt("q", { results: [] });
    assert.match(text, /No results came back/);
    assert.match(text, /Request: q$/);
  });

  it("survives malformed rows", () => {
    const text = formatWebSearchPrompt("q", { results: [{}, { url: 42 }, { title: " ok " }] });
    assert.match(text, /1\. \(untitled\)/);
    assert.match(text, /3\. ok/);
  });
});

describe("describeWebCommand", () => {
  it("labels the pending search for the composer", () => {
    assert.equal(describeWebCommand("tailwind v4"), "web: tailwind v4");
  });
});
