import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BTW_INSTRUCTIONS, composeBtwPrompt } from "../src/btwPrompt";
import { isBtwCommand, parseBtwCommand } from "../webview-src/lib/btw";

describe("composeBtwPrompt", () => {
  it("puts the instructions before the question", () => {
    const prompt = composeBtwPrompt("why did step 2 fail?");
    assert.ok(prompt.startsWith(BTW_INSTRUCTIONS));
    assert.ok(prompt.endsWith("why did step 2 fail?"));
  });
  it("keeps the no-tools instruction, which is what stops an empty answer", () => {
    // `session.generate` exposes tools but runs no tool loop.
    assert.match(BTW_INSTRUCTIONS, /Do not call any tools/);
  });
  it("trims the question", () => {
    assert.equal(composeBtwPrompt("  hi  "), `${BTW_INSTRUCTIONS}\n\nhi`);
  });
});

describe("isBtwCommand", () => {
  it("matches the builtin with and without a question", () => {
    assert.equal(isBtwCommand("/btw"), true);
    assert.equal(isBtwCommand("  /btw why?  "), true);
  });
  it("ignores anything else", () => {
    assert.equal(isBtwCommand("/btwx"), false);
    assert.equal(isBtwCommand("hello /btw"), false);
    assert.equal(isBtwCommand(""), false);
  });
});

describe("parseBtwCommand", () => {
  it("reads the question after the command", () => {
    assert.deepEqual(parseBtwCommand("/btw why did step 2 fail?"), {
      question: "why did step 2 fail?",
    });
    assert.deepEqual(parseBtwCommand("/btw   spaced   "), { question: "spaced" });
  });
  it("accepts a multi-line question", () => {
    assert.deepEqual(parseBtwCommand("/btw first line\nsecond line"), {
      question: "first line\nsecond line",
    });
  });
  it("returns undefined without a question", () => {
    assert.equal(parseBtwCommand("/btw"), undefined);
    assert.equal(parseBtwCommand("/btw   "), undefined);
  });
  it("ignores other commands", () => {
    assert.equal(parseBtwCommand("/web tailwind"), undefined);
    assert.equal(parseBtwCommand("btw why?"), undefined);
  });
});
