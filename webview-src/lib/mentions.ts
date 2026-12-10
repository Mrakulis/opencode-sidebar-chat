/**
 * Structured agent/skill mentions derived from the prompt text.
 *
 * V2's `session.prompt` takes `agents: [{name, mention}]` and
 * `skills: [{id, mention}]`, where `mention` is a `{start, end, text}` range in
 * the prompt. The extension used to forward those only when editing a queued
 * prompt, so a normal send silently dropped an `@agent` / `@skill` token.
 *
 * Deriving them from the FINAL text, rather than tracking offsets through every
 * edit, keeps them correct across typing, deletion, prefill and the inbox-edit
 * stash, and a range is the only thing the daemon needs. Pure and tested.
 */

export interface PromptMention {
  start: number;
  end: number;
  text: string;
}

export interface AgentMention {
  name: string;
  mention: PromptMention;
}

export interface SkillMention {
  id: string;
  mention: PromptMention;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Every `@token` in `text` whose token is in `tokens`, in text order.
 *
 * The `@` must start a word (start of text, whitespace or an opening bracket)
 * and the token must end at a word boundary, so `@build` does not match inside
 * `@builder`. The range includes the `@` because that is the text the user sees
 * highlighted.
 */
function collect(text: string, tokens: string[]): Array<{ token: string; mention: PromptMention }> {
  const hits: Array<{ token: string; mention: PromptMention }> = [];
  for (const token of tokens) {
    if (token.length === 0) continue;
    const re = new RegExp(`(^|[\\s(])@${escapeRegExp(token)}(?![\\w-])`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const start = m.index + (m[1]?.length ?? 0);
      hits.push({
        token,
        mention: {
          start,
          end: start + token.length + 1,
          text: text.slice(start, start + token.length + 1),
        },
      });
      // A zero-width-safe advance: the match always consumed the `@token`.
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  hits.sort((a, b) => a.mention.start - b.mention.start);
  // One range resolves to one subject; an id that is both an agent and a skill
  // (unlikely, but possible) must not be sent twice.
  const seen = new Set<number>();
  return hits.filter((h) => {
    if (seen.has(h.mention.start)) return false;
    seen.add(h.mention.start);
    return true;
  });
}

/** Agent mentions for the agent names actually present in `text`. */
export function agentMentions(text: string, names: string[]): AgentMention[] {
  return collect(text, names).map((h) => ({ name: h.token, mention: h.mention }));
}

/** Skill mentions for the skill ids actually present in `text`. */
export function skillMentions(text: string, ids: string[]): SkillMention[] {
  return collect(text, ids).map((h) => ({ id: h.token, mention: h.mention }));
}
