/**
 * Composes the "Ask About Selection" prompt.
 *
 * Pure and vscode-free so plain node tests can load it (the same pattern as
 * `diffPatch.ts` and `directory.ts`). `editorActions.ts` owns the vscode half:
 * it reads the editor, resolves the workspace-relative path and collects the
 * diagnostics, then hands plain data here.
 *
 * Shape: CONTEXT FIRST, INSTRUCTION LAST. The composer puts the caret at the
 * end of the staged text, so the user types the instruction after the quoted
 * code, and a canned instruction ("pick") simply fills that tail in.
 */

export type SelectionSeverity = "error" | "warning" | "info" | "hint";

/** One diagnostic overlapping the selection, reduced to plain data. */
export interface SelectionDiagnostic {
  severity: SelectionSeverity;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  message: string;
}

export interface SelectionContext {
  /** Workspace-relative path (multi-root safe; resolved by the caller). */
  path: string;
  languageId: string;
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  text: string;
  diagnostics: SelectionDiagnostic[];
  /** Canned instruction; empty or absent leaves the tail for the user. */
  instruction?: string;
}

/**
 * Caps. A selection past these is better attached as a file than pasted
 * inline, so they are deliberately modest: 400 lines is roughly one function
 * or one component, and 32 KB is about 8k tokens.
 */
export const SELECTION_MAX_LINES = 400;
export const SELECTION_MAX_BYTES = 32 * 1024;
export const SELECTION_MAX_DIAGNOSTICS = 10;

const SEVERITY_RANK: Record<SelectionSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3,
};

/**
 * A fence long enough not to be closed early by backticks inside the text
 * (a markdown selection, for example).
 */
function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * Trim to the caps, reporting what was dropped so the caller can say so rather
 * than silently losing the tail. Truncation never leaves a half line behind.
 */
export function truncateSelection(text: string): { text: string; marker?: string } {
  const lines = text.split("\n");
  let out = text;
  let note: string | undefined;
  if (lines.length > SELECTION_MAX_LINES) {
    out = lines.slice(0, SELECTION_MAX_LINES).join("\n");
    note = `${SELECTION_MAX_LINES} of ${lines.length} lines`;
  }
  if (Buffer.byteLength(out, "utf8") > SELECTION_MAX_BYTES) {
    // Cut on UTF-8 bytes, then back off a partial multibyte sequence at the
    // boundary, so CJK text obeys the cap and an emoji never leaves a lone
    // surrogate behind.
    const bytes = Buffer.from(out, "utf8");
    let end = SELECTION_MAX_BYTES;
    while (end > 0 && (bytes[end] ?? 0) >= 0x80 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    let cut = bytes.subarray(0, end).toString("utf8");
    const lastBreak = cut.lastIndexOf("\n");
    if (lastBreak > 0) cut = cut.slice(0, lastBreak);
    out = cut;
    const totalKb = Math.max(1, Math.round(Buffer.byteLength(text, "utf8") / 1024));
    note = note ? `${note}, capped at 32 KB` : `32 KB of ${totalKb} KB`;
  }
  return note ? { text: out, marker: `... truncated (${note}) ...` } : { text: out };
}

/** Most severe first, then by position, capped with a count of the remainder. */
function formatDiagnostics(rows: SelectionDiagnostic[]): string | undefined {
  if (rows.length === 0) return undefined;
  const sorted = [...rows].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.line - b.line ||
      a.column - b.column,
  );
  const shown = sorted.slice(0, SELECTION_MAX_DIAGNOSTICS);
  const lines = ["Compiler/linter reports on this selection:"];
  for (const d of shown) {
    lines.push(`- ${d.severity} (${d.line}:${d.column}): ${d.message}`);
  }
  const hidden = sorted.length - shown.length;
  if (hidden > 0) lines.push(`- ... and ${hidden} more`);
  return lines.join("\n");
}

/**
 * Build the staged prompt. The result always ends with the instruction tail,
 * which is empty for free-form typing so the caret lands ready for input.
 */
export function composeSelectionPrompt(ctx: SelectionContext): string {
  const range =
    ctx.startLine === ctx.endLine ? `${ctx.startLine}` : `${ctx.startLine}-${ctx.endLine}`;
  const language = ctx.languageId || "text";
  const { text, marker } = truncateSelection(ctx.text);
  const fence = fenceFor(text);
  const parts: string[] = [
    `// ${ctx.path}:${range} (${language})`,
    `${fence}${ctx.languageId || ""}`,
    text,
    fence,
  ];
  if (marker) parts.push(marker);
  const diagnostics = formatDiagnostics(ctx.diagnostics);
  if (diagnostics) parts.push("", diagnostics);
  parts.push("", ctx.instruction ?? "");
  return parts.join("\n");
}
