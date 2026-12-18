import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { audioDataUrl } from "../webview-src/lib/speech";

describe("speech webview helpers", () => {
  it("builds a data URL with the response mime", () => {
    assert.equal(audioDataUrl("audio/mpeg", "AAEC"), "data:audio/mpeg;base64,AAEC");
    assert.equal(audioDataUrl("", "AAEC"), "data:audio/mpeg;base64,AAEC");
  });

  it("allows generated audio playback in the webview CSP", () => {
    const host = readFileSync("src/webviewHost.ts", "utf8");
    assert.match(host, /media-src data: blob:/);
  });
});
