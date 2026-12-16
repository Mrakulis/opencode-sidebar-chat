import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SELECTION_MAX_BYTES,
  SELECTION_MAX_LINES,
  composeSelectionPrompt,
  truncateSelection,
  type SelectionContext,
} from "../src/selectionPrompt";

function ctx(over: Partial<SelectionContext> = {}): SelectionContext {
  return {
    path: "src/foo.ts",
    languageId: "typescript",
    startLine: 10,
    endLine: 10,
    text: "const x = 1;",
    diagnostics: [],
    ...over,
  };
}

describe("composeSelectionPrompt", () => {
  it("names the file, line and language above a fenced block", () => {
    const out = composeSelectionPrompt(ctx());
    assert.match(out, /^\/\/ src\/foo\.ts:10 \(typescript\)\n```typescript\nconst x = 1;\n```/);
  });

  it("renders a range for a multi-line selection", () => {
    const out = composeSelectionPrompt(ctx({ endLine: 24 }));
    assert.match(out, /^\/\/ src\/foo\.ts:10-24 \(typescript\)/);
  });

  it("falls back to a plain fence when there is no language", () => {
    const out = composeSelectionPrompt(ctx({ languageId: "" }));
    assert.match(out, /^\/\/ src\/foo\.ts:10 \(text\)\n```\n/);
  });

  it("ends with an empty instruction tail so the caret can land there", () => {
    const out = composeSelectionPrompt(ctx());
    assert.ok(out.endsWith("```\n\n"));
  });

  it("puts a canned instruction in the tail", () => {
    const out = composeSelectionPrompt(ctx({ instruction: "Refactor this selection." }));
    assert.ok(out.endsWith("```\n\nRefactor this selection."));
  });

  it("omits the diagnostics block when nothing overlaps", () => {
    assert.equal(composeSelectionPrompt(ctx()).includes("Compiler/linter"), false);
  });

  it("renders diagnostics most severe first, then by position", () => {
    const out = composeSelectionPrompt(
      ctx({
        diagnostics: [
          { severity: "warning", line: 12, column: 1, message: "unused" },
          { severity: "error", line: 11, column: 7, message: "missing name" },
          { severity: "error", line: 10, column: 3, message: "type mismatch" },
        ],
      }),
    );
    const block = out.slice(out.indexOf("Compiler/linter"));
    assert.match(
      block,
      /^Compiler\/linter reports on this selection:\n- error \(10:3\): type mismatch\n- error \(11:7\): missing name\n- warning \(12:1\): unused/,
    );
  });

  it("grows the fence when the selection contains backticks", () => {
    const out = composeSelectionPrompt(ctx({ text: "```\ncode\n```" }));
    assert.match(out, /\n````typescript\n/);
    assert.ok(out.includes("\n````\n"));
  });
});

describe("truncateSelection", () => {
  it("leaves a small selection untouched", () => {
    const { text, marker } = truncateSelection("a\nb");
    assert.equal(text, "a\nb");
    assert.equal(marker, undefined);
  });

  it("caps by line count and says how much was dropped", () => {
    const text = Array.from({ length: SELECTION_MAX_LINES + 5 }, (_, i) => `line ${i}`).join("\n");
    const { text: out, marker } = truncateSelection(text);
    assert.equal(out.split("\n").length, SELECTION_MAX_LINES);
    assert.equal(
      marker,
      `... truncated (${SELECTION_MAX_LINES} of ${SELECTION_MAX_LINES + 5} lines) ...`,
    );
  });

  it("caps by bytes without leaving a half line behind", () => {
    const text = Array.from({ length: 6000 }, () => "x".repeat(20)).join("\n");
    const { text: out, marker } = truncateSelection(text);
    assert.ok(Buffer.byteLength(out, "utf8") <= SELECTION_MAX_BYTES);
    assert.ok(out.endsWith("x"));
    assert.match(marker ?? "", /^\.\.\. truncated \(/);
  });

  it("caps multibyte text by real UTF-8 bytes and never splits a surrogate pair", () => {
    const cjk = truncateSelection("漢".repeat(20_000));
    assert.ok(Buffer.byteLength(cjk.text, "utf8") <= SELECTION_MAX_BYTES);
    assert.ok(cjk.text.length > 0);

    const emoji = truncateSelection("😀".repeat(12_000));
    assert.ok(Buffer.byteLength(emoji.text, "utf8") <= SELECTION_MAX_BYTES);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji.text),
      false,
      "truncated text left a lone surrogate",
    );
  });
});
