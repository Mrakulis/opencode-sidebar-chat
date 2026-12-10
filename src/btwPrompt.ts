/**
 * `/btw` side-question prompt.
 *
 * `/btw` is a client-side builtin in the TUI, implemented over
 * `session.generate` (POST /api/session/{id}/generate), which the server
 * documents as "generate text from current session context without mutating the
 * session". That call exposes the session's tools but runs no tool loop, so a
 * tool call would come back as an empty answer; the instruction below is what
 * keeps the model answering from the conversation it already has. Pure and
 * vscode-free so the prompt shape stays unit-testable.
 */

/** Fixed instruction prefix, matching the TUI's own `/btw` wording. */
export const BTW_INSTRUCTIONS = [
  "The user is asking a quick side question about the conversation so far.",
  "Answer directly and concisely in markdown from what you already know.",
  "Do not call any tools and do not take any actions.",
].join(" ");

/** The one-shot prompt for a side question: the instructions, then the question. */
export function composeBtwPrompt(question: string): string {
  return [BTW_INSTRUCTIONS, question.trim()].join("\n\n");
}
