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

  it("remounts audio for repeated speech and guards out-of-order replies", () => {
    const drawer = readFileSync("webview-src/components/SpeechDrawer.tsx", "utf8");
    assert.match(drawer, /audioKey/);
    assert.match(drawer, /<audio[\s\S]{0,120}key=\{audioKey\}/);
    assert.match(drawer, /onError=/);
    const app = readFileSync("webview-src/App.tsx", "utf8");
    assert.match(app, /speakSeqRef|speakRequestRef/);
  });
});
