/**
 * `/btw <question>` support.
 *
 * A client-side builtin: the API serves no slash command for it, so the GUI
 * owns the syntax and the host owns the call. The question goes to
 * `session.generate`, which answers from the session's existing context without
 * persisting anything. Pure and dependency-free so the parsing stays
 * unit-testable.
 */

/** True when the text starts the `/btw` builtin, with or without a question. */
export function isBtwCommand(text: string): boolean {
  return typeof text === "string" && /^\/btw(\s|$)/.test(text.trim());
}

/** A `/btw <question>` message, or undefined when it carries no question. */
export function parseBtwCommand(text: string): { question: string } | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\/btw\s+(.+)$/s.exec(text.trim());
  const question = match?.[1]?.trim();
  return question ? { question } : undefined;
}
