/**
 * User-set panel shortcuts.
 *
 * Panel chords live in the webview (contributed keybindings scoped to the
 * sidebar do not reliably fire in a webview view, measured 2026-11-30), so
 * they are settings, not keybindings: `opencode2.shortcuts.*` strings parsed
 * by `parseShortcut` (host-shared, in protocol.ts) and matched by
 * `eventMatchesShortcut` (webview). The contract tested here is the syntax a
 * user can type in settings.json: `ctrl` means Ctrl-or-Cmd, `none`/`off` or
 * an empty string disables, and anything unparsable falls back to the
 * built-in chord rather than silently eating the shortcut.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_SHORTCUTS,
  formatShortcut,
  parseShortcut,
  resolveShortcutPrefs,
} from "../src/protocol";
import { eventMatchesShortcut, type ShortcutEventLike } from "../webview-src/lib/shortcuts";

describe("parseShortcut", () => {
  it("normalizes case, spacing and modifier aliases", () => {
    assert.equal(parseShortcut("Ctrl+Shift+K", "ctrl+k"), "ctrl+shift+k");
    assert.equal(parseShortcut("cmd+k", "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut("Command+Alt+P", "ctrl+k"), "ctrl+alt+p");
    assert.equal(parseShortcut("shift+ctrl+.", "ctrl+k"), "ctrl+shift+.");
    assert.equal(parseShortcut("return", "enter"), "enter");
    assert.equal(parseShortcut("esc", "escape"), "escape");
  });

  it("treats empty, none and off as disabled", () => {
    assert.equal(parseShortcut("", "ctrl+k"), null);
    assert.equal(parseShortcut("  ", "ctrl+k"), null);
    assert.equal(parseShortcut("none", "ctrl+k"), null);
    assert.equal(parseShortcut("OFF", "ctrl+k"), null);
    assert.equal(parseShortcut("disabled", "ctrl+k"), null);
  });

  it("falls back to the built-in chord for anything unparsable", () => {
    assert.equal(parseShortcut("ctrl+", "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut("ctrl+banana", "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut("ctrl+ctrl+k", "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut("ctrl+k ctrl+c", "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut(42, "ctrl+k"), "ctrl+k");
    assert.equal(parseShortcut(undefined, "ctrl+k"), "ctrl+k");
  });

  it("accepts plain keys and named keys without modifiers", () => {
    assert.equal(parseShortcut("a", "enter"), "a");
    assert.equal(parseShortcut("enter", "a"), "enter");
    assert.equal(parseShortcut("ctrl+space", "ctrl+k"), "ctrl+space");
    assert.equal(parseShortcut("f5", "ctrl+k"), "f5");
  });
});

describe("resolveShortcutPrefs", () => {
  it("uses the built-in chords when nothing is set", () => {
    assert.deepEqual(resolveShortcutPrefs({}), { ...BUILTIN_SHORTCUTS });
  });

  it("honours overrides and disables", () => {
    const prefs = resolveShortcutPrefs({ sessionSwitcher: "ctrl+alt+k", dockDeny: "off" });
    assert.equal(prefs.sessionSwitcher, "ctrl+alt+k");
    assert.equal(prefs.dockDeny, null);
    assert.equal(prefs.focusComposer, BUILTIN_SHORTCUTS.focusComposer);
  });
});

describe("formatShortcut", () => {
  it("renders a chord the way settings help text does", () => {
    assert.equal(formatShortcut("ctrl+shift+k"), "Ctrl+Shift+K");
    assert.equal(formatShortcut("ctrl+."), "Ctrl+.");
    assert.equal(formatShortcut("enter"), "Enter");
    assert.equal(formatShortcut("a"), "A");
    assert.equal(formatShortcut(null), "off");
  });
});

const ev = (patch: Partial<ShortcutEventLike>): ShortcutEventLike => ({
  key: "k",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...patch,
});

describe("eventMatchesShortcut", () => {
  it("matches ctrl and cmd alike, and requires the exact modifiers", () => {
    assert.equal(eventMatchesShortcut(ev({ ctrlKey: true }), "ctrl+k"), true);
    assert.equal(eventMatchesShortcut(ev({ metaKey: true }), "ctrl+k"), true);
    assert.equal(eventMatchesShortcut(ev({}), "ctrl+k"), false);
    assert.equal(eventMatchesShortcut(ev({ ctrlKey: true, shiftKey: true }), "ctrl+k"), false);
    assert.equal(eventMatchesShortcut(ev({ ctrlKey: true, altKey: true }), "ctrl+k"), false);
    assert.equal(eventMatchesShortcut(ev({ ctrlKey: true, shiftKey: true }), "ctrl+shift+k"), true);
  });

  it("matches punctuation chords, including shifted forms", () => {
    assert.equal(eventMatchesShortcut(ev({ key: ".", ctrlKey: true }), "ctrl+."), true);
    assert.equal(
      eventMatchesShortcut(ev({ key: ">", ctrlKey: true, shiftKey: true }), "ctrl+shift+."),
      true,
    );
    assert.equal(eventMatchesShortcut(ev({ key: "/", ctrlKey: true }), "ctrl+/"), true);
    assert.equal(
      eventMatchesShortcut(ev({ key: "?", ctrlKey: true, shiftKey: true }), "ctrl+shift+/"),
      true,
    );
  });

  it("matches plain and named keys for the dock", () => {
    assert.equal(eventMatchesShortcut(ev({ key: "a" }), "a"), true);
    assert.equal(eventMatchesShortcut(ev({ key: "A", shiftKey: true }), "a"), false);
    assert.equal(eventMatchesShortcut(ev({ key: "Enter" }), "enter"), true);
    assert.equal(eventMatchesShortcut(ev({ key: "Escape" }), "escape"), true);
    assert.equal(eventMatchesShortcut(ev({ key: " " }), "space"), true);
  });

  it("never matches a disabled chord", () => {
    assert.equal(eventMatchesShortcut(ev({ ctrlKey: true }), null), false);
    assert.equal(eventMatchesShortcut(ev({ key: "Enter" }), null), false);
  });
});
