import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentMentions, skillMentions } from "../webview-src/lib/mentions";

describe("agentMentions", () => {
  it("finds a leading mention and includes the @ in the range", () => {
    const text = "@build fix the tests";
    assert.deepEqual(agentMentions(text, ["build"]), [
      { name: "build", mention: { start: 0, end: 6, text: "@build" } },
    ]);
  });

  it("finds a mention after whitespace", () => {
    const text = "please @plan this";
    assert.deepEqual(agentMentions(text, ["plan"]), [
      { name: "plan", mention: { start: 7, end: 12, text: "@plan" } },
    ]);
  });

  it("does not match a longer token", () => {
    assert.deepEqual(agentMentions("@builder go", ["build"]), []);
  });

  it("does not match inside an email-like token", () => {
    assert.deepEqual(agentMentions("mail me at a@build", ["build"]), []);
  });

  it("returns every mention in text order", () => {
    const hits = agentMentions("@plan then @build", ["build", "plan"]);
    assert.deepEqual(
      hits.map((h) => h.name),
      ["plan", "build"],
    );
  });

  it("ignores tokens that are not in the catalog", () => {
    assert.deepEqual(agentMentions("@nope hi", ["build"]), []);
  });

  it("is empty for empty input or empty catalog", () => {
    assert.deepEqual(agentMentions("", ["build"]), []);
    assert.deepEqual(agentMentions("@build", []), []);
  });
});

describe("skillMentions", () => {
  it("keys by skill id", () => {
    assert.deepEqual(skillMentions("use @pdf-fill now", ["pdf-fill"]), [
      { id: "pdf-fill", mention: { start: 4, end: 13, text: "@pdf-fill" } },
    ]);
  });

  it("does not resolve the same range twice", () => {
    const hits = skillMentions("@same", ["same"]);
    assert.equal(hits.length, 1);
  });
});
