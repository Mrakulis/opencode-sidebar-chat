/**
 * Turn-to-files attribution.
 *
 * Pure (no DOM, no RPC) so plain node tests can load it, and shared by the two
 * things that need "what did this turn touch": the feed's "review N files"
 * affordance and the Explorer badges the host paints for the same set.
 *
 * A turn is everything after the last user message. Subagent edits live in
 * child sessions, which are deliberately not routed into the main feed, so they
 * cannot be attributed here and the review under-reports them.
 */
import { synthEditDiff, synthWriteDiff } from "./difftext";

/**
 * Tool names that write to files. The single definition: the feed's tool
 * classification imports this rather than keeping its own copy.
 */
export const EDIT_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "apply",
  "apply_patch",
  "multiedit",
  "patch",
  "create_file",
  "str_replace",
]);

/** True for a tool that writes to a file, by name or by the edit/patch family. */
export function isEditTool(name: string | undefined): boolean {
  const n = (name ?? "").toLowerCase();
  return EDIT_TOOLS.has(n) || /edit|diff|patch/.test(n);
}

/** One file a turn wrote to, with the totals the tool reported. */
export interface TurnChange {
  /** Path exactly as the tool reported it (may be relative or absolute). */
  path: string;
  additions: number;
  deletions: number;
}

/** Structural minimum of a tool part, so this module stays independent. */
interface ToolPartLike {
  type?: string;
  name?: string;
  state?: { input?: Record<string, unknown> };
}

/** Structural minimum of a message. */
export interface TurnMessageLike {
  type?: string;
  content?: unknown;
}

/** The file a tool call targets, under any of the field names V2 tools use. */
function filePathOf(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ["filePath", "path", "file", "filename"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function countDiff(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/**
 * Totals for one edit/write call. The cap is lifted deliberately: the feed caps
 * a *render* at 400 lines, but a badge total that silently stopped at 400 would
 * be a wrong number rather than a truncated view.
 */
function countsOf(input: Record<string, unknown>): { additions: number; deletions: number } {
  const str = (key: string): string =>
    typeof input[key] === "string" ? (input[key] as string) : "";
  const before = str("oldString") || str("oldText");
  const after = str("newString") || str("newText");
  if (before || after) return countDiff(synthEditDiff(before, after, Number.MAX_SAFE_INTEGER));
  const content = str("content");
  if (content) return countDiff(synthWriteDiff(content, Number.MAX_SAFE_INTEGER));
  return { additions: 0, deletions: 0 };
}

/**
 * Files written since the last user message, in first-touch order, with repeat
 * edits to the same file merged. Empty when the turn made no edits, and empty
 * when there is no user message to anchor a turn to.
 */
export function lastTurnChanges(messages: readonly TurnMessageLike[]): TurnChange[] {
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return [];

  const byPath = new Map<string, TurnChange>();
  for (let i = start; i < messages.length; i++) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      const part = raw as ToolPartLike;
      if (part?.type !== "tool" || !isEditTool(part.name)) continue;
      const path = filePathOf(part.state?.input);
      if (!path) continue;
      const delta = countsOf(part.state?.input ?? {});
      const existing = byPath.get(path);
      if (existing) {
        existing.additions += delta.additions;
        existing.deletions += delta.deletions;
      } else {
        byPath.set(path, { path, ...delta });
      }
    }
  }
  return [...byPath.values()];
}
