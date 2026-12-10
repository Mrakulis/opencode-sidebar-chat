import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SELECTION_CONTEXT_KEY,
  copyableSelection,
  selectionContextPayload,
} from "../src/selectionText";

describe("copyableSelection", () => {
  it("keeps a code block's indentation and drops only the trailing newline", () => {
    const selected = "    if (ready) {\n      run();\n    }\n";
    assert.equal(copyableSelection(selected), "    if (ready) {\n      run();\n    }");
  });

  it("normalizes CRLF so a Windows selection pastes as plain lines", () => {
    assert.equal(copyableSelection("first\r\nsecond"), "first\nsecond");
  });

  it("treats whitespace only as nothing to copy", () => {
    assert.equal(copyableSelection("   \n\t "), undefined);
    assert.equal(copyableSelection(""), undefined);
  });

  it("is undefined when nothing is selected at all", () => {
    assert.equal(copyableSelection(undefined), undefined);
    assert.equal(copyableSelection(null), undefined);
  });
});

describe("selectionContextPayload", () => {
  it("hides the built-in webview Copy that writes nothing", () => {
    const payload: unknown = JSON.parse(selectionContextPayload("hello"));
    assert.deepEqual(payload, {
      webviewSection: "message",
      preventDefaultContextMenuItems: true,
      [SELECTION_CONTEXT_KEY]: "yes",
    });
  });

  it("keeps the contributed Copy hidden while the selection is empty", () => {
    const payload = JSON.parse(selectionContextPayload("  ")) as Record<string, unknown>;
    assert.equal(payload[SELECTION_CONTEXT_KEY], "no");
  });
});

interface Manifest {
  contributes?: {
    commands?: { command: string }[];
    menus?: Record<string, { command: string; when?: string }[]>;
  };
}

/**
 * The menu item and the context key it depends on live in different files
 * (package.json and selectionText.ts), and renaming one silently hides the
 * item, which is exactly the failure this feature exists to fix.
 */
describe("the contributed Copy", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  ) as Manifest;
  const when = manifest.contributes?.menus?.["webview/context"]?.find(
    (item) => item.command === "opencode2.copySelection",
  )?.when;

  it("is a declared command", () => {
    assert.ok(
      manifest.contributes?.commands?.some((c) => c.command === "opencode2.copySelection"),
      "opencode2.copySelection must be declared in contributes.commands",
    );
  });

  it("is offered only in the sidebar webview, and only with a selection", () => {
    assert.ok(when, "opencode2.copySelection needs a webview/context entry");
    assert.match(when, /webviewId == 'opencode2\.sidebar'/);
    assert.match(when, new RegExp(`${SELECTION_CONTEXT_KEY} == 'yes'`));
  });
});
