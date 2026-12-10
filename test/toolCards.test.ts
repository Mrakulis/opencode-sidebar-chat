import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  toolCardAutoOpens,
  toolCardInitialOpen,
  toolCardModeFor,
} from "../webview-src/lib/toolCards";

describe("toolCardModeFor", () => {
  const settings = { shell: "latest", edit: "expanded" } as const;

  it("gives shell cards the shell mode", () => {
    assert.equal(toolCardModeFor("shell", settings), "latest");
  });

  it("gives edit cards the edit mode", () => {
    assert.equal(toolCardModeFor("edit", settings), "expanded");
  });

  it("keeps every other card family collapsed regardless of the settings", () => {
    assert.equal(toolCardModeFor("read", settings), "collapsed");
    assert.equal(toolCardModeFor("neutral", settings), "collapsed");
    assert.equal(toolCardModeFor("unknown", settings), "collapsed");
  });
});

describe("toolCardInitialOpen", () => {
  it("stays collapsed in collapsed mode even for the newest turn", () => {
    assert.equal(toolCardInitialOpen("collapsed", true), false);
    assert.equal(toolCardInitialOpen("collapsed", false), false);
  });

  it("opens every card in expanded mode, history included", () => {
    assert.equal(toolCardInitialOpen("expanded", true), true);
    assert.equal(toolCardInitialOpen("expanded", false), true);
  });

  it("opens only the newest turn in latest mode", () => {
    assert.equal(toolCardInitialOpen("latest", true), true);
    assert.equal(toolCardInitialOpen("latest", false), false);
  });
});

describe("toolCardAutoOpens", () => {
  it("never forces a running card open in collapsed mode", () => {
    assert.equal(toolCardAutoOpens("collapsed", true, false), false);
  });

  it("opens a running card in latest mode until the user toggles it", () => {
    assert.equal(toolCardAutoOpens("latest", true, false), true);
    assert.equal(toolCardAutoOpens("latest", true, true), false);
  });

  it("opens a running card in expanded mode", () => {
    assert.equal(toolCardAutoOpens("expanded", true, false), true);
  });

  it("leaves a finished card alone", () => {
    assert.equal(toolCardAutoOpens("latest", false, false), false);
    assert.equal(toolCardAutoOpens("expanded", false, false), false);
  });
});
