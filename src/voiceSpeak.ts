/**
 * What a live voice call should say, after a spoken request was answered.
 *
 * A voice delegation is sent into the session as a normal prompt, so the model
 * answers it as text in the timeline. The call is the one place that answer is
 * not visible (its tab has no timeline), so the extension feeds the reply back
 * into the running call. This module is the pure half: pick the reply out of the
 * message list and keep it speakable. The route call lives in `rpc.ts`.
 */

/**
 * A reply longer than this is cut at a word boundary before it is spoken. This
 * is a safety cap, not a product rule: reading a wall of text aloud costs the
 * call's whole context before the user can interrupt, and provider instruction
 * payloads are not unbounded.
 */
export const VOICE_REPLY_LIMIT = 2000;

/** Cut `text` to `limit` characters at a word boundary, marking the cut. */
export function speakableText(text: string, limit = VOICE_REPLY_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  const slice = trimmed.slice(0, limit);
  const boundary = slice.lastIndexOf(" ");
  const cut = boundary > limit / 2 ? slice.slice(0, boundary) : slice;
  return `${cut.trimEnd()} ...`;
}

/**
 * The text of the newest assistant message, or undefined when the run produced
 * nothing to say (a tool-only turn, an error, an empty reply).
 *
 * Only `text` parts are spoken: reasoning is private, and tool input/output is
 * noise read aloud. The search stops at the first assistant message, so a turn
 * that produced only tools does not fall back to an older answer and speak it as
 * if it were this one.
 */
export function lastAssistantText(
  messages: readonly unknown[],
  limit = VOICE_REPLY_LIMIT,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (typeof message !== "object" || message === null) continue;
    const record = message as { type?: unknown; content?: unknown };
    if (record.type !== "assistant") continue;
    const parts = Array.isArray(record.content) ? record.content : [];
    const text = parts
      .map((part) => {
        if (typeof part !== "object" || part === null) return "";
        const piece = part as { type?: unknown; text?: unknown };
        return piece.type === "text" && typeof piece.text === "string" ? piece.text : "";
      })
      .filter((piece) => piece.trim().length > 0)
      .join("\n\n")
      .trim();
    return text.length > 0 ? speakableText(text, limit) : undefined;
  }
  return undefined;
}
