/**
 * Sanitizers for agent and skill mentions on the normal prompt wire.
 *
 * `Composer` derives mention ranges from the final prompt text and the webview
 * sends them alongside `text`. The V2 `session.prompt` route accepts
 * `agents?: Array<{ name, mention? }>` and `skills?: Array<{ id, mention? }>`,
 * so the host must validate the shape before forwarding them rather than
 * trusting webview objects.
 */

export interface PromptMention {
  start: number;
  end: number;
  text: string;
}

export interface PromptAgentMention {
  name: string;
  mention?: PromptMention;
}

export interface PromptSkillMention {
  id: string;
  mention?: PromptMention;
}

const MENTION_LIMIT = 64;

function parseMention(value: unknown): PromptMention | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as { start?: unknown; end?: unknown; text?: unknown };
  if (
    typeof record.start !== "number" ||
    !Number.isFinite(record.start) ||
    typeof record.end !== "number" ||
    !Number.isFinite(record.end) ||
    typeof record.text !== "string"
  ) {
    return undefined;
  }
  return { start: record.start, end: record.end, text: record.text };
}

function parseNamedMentions<T>(
  value: unknown,
  key: "name" | "id",
  build: (text: string, mention?: PromptMention) => T,
): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const entry of value) {
    if (out.length >= MENTION_LIMIT) break;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as { name?: unknown; id?: unknown; mention?: unknown };
    const name = record[key];
    if (typeof name !== "string" || name.trim().length === 0) continue;
    const mention = parseMention(record.mention);
    out.push(build(name, mention));
  }
  return out;
}

export function parseAgentMentions(value: unknown): PromptAgentMention[] {
  return parseNamedMentions(value, "name", (name, mention) =>
    mention ? { name, mention } : { name },
  );
}

export function parseSkillMentions(value: unknown): PromptSkillMention[] {
  return parseNamedMentions(value, "id", (id, mention) => (mention ? { id, mention } : { id }));
}
