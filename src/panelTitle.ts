/**
 * Tab-title labels for editor-tab surfaces (side questions, side threads).
 * Kept pure and dependency-free so the clipping and whitespace rules are
 * unit-testable without a VS Code host.
 */

/** Trim and cap text for a tab title; newlines never reach the tab strip. */
export function panelTitle(prefix: string, text: string | undefined, max = 42): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return prefix;
  const clipped = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return `${prefix} · ${clipped}`;
}
