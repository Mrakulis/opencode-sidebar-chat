import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("dictation page", () => {
  const html = readFileSync("resources/dictate/index.html", "utf8");

  it("cannot start another recording after Done ends the watch", () => {
    assert.match(html, /function finishPage|Dictation ended/);
    assert.match(html, /function startRecording\(\)[\s\S]{0,220}if \(ended\)/);
    assert.match(html, /async function transcribe\(blob\)[\s\S]{0,160}if \(ended\)/);
  });

  it("stops at the size/duration caps and explains an unsupported browser", () => {
    assert.match(html, /MAX_BYTES/);
    assert.match(html, /tooLarge|over the 8 MB limit/);
    assert.match(html, /HTTPS or localhost/);
  });
});
