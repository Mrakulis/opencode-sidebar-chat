/**
 * `/side <question>` support (OpenCode 2.7.0 side threads).
 *
 * Unlike `/btw`, which asks a one-shot question over `session.generate` without
 * storing anything, `/side` creates a persistent side thread session forked
 * from the current conversation's context and opens it. The daemon serves no
 * slash command for it either, so the GUI owns the syntax and the host owns
 * the routes. Pure and dependency-free so the parsing stays unit-testable.
 */

/** True when the text starts the `/side` builtin, with or without a question. */
export function isSideCommand(text: string): boolean {
  return typeof text === "string" && /^\/side(\s|$)/.test(text.trim());
}

/** A `/side <question>` message, or undefined when it carries no question. */
export function parseSideCommand(text: string): { question: string } | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\/side\s+(.+)$/s.exec(text.trim());
  const question = match?.[1]?.trim();
  return question ? { question } : undefined;
}
