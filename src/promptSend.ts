/**
 * Pure input parsing for the host `"prompt.send"` RPC.
 *
 * The webview boundary is untrusted: validate text/files/delivery and forward
 * sanitized agent/skill mentions to `api.prompt`. Keeping the whole payload
 * builder here pins the wiring that the original mention defect bypassed.
 */

import { parseAgentMentions, parseSkillMentions } from "./promptMentions";
import type { PromptAgentMention, PromptMention, PromptSkillMention } from "./promptMentions";

export interface PromptFileInput {
  uri: string;
  name?: string;
  description?: string;
  mention?: PromptMention;
}

export interface PromptSendInput {
  sessionID: string;
  text: string;
  files?: PromptFileInput[];
  agents?: PromptAgentMention[];
  skills?: PromptSkillMention[];
  delivery?: "steer" | "queue";
}

function parseFiles(value: unknown): PromptFileInput[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files = value
    .filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && typeof (entry as { uri?: unknown }).uri === "string",
    )
    .map((entry) => {
      // Strip local `id`/`preview` fields and validate the V2 wire shape
      // (`PromptInput.FileAttachment`): uri + optional name/description/mention.
      const m = entry.mention as { start?: unknown; end?: unknown; text?: unknown } | undefined;
      const mention =
        m &&
        typeof m.start === "number" &&
        typeof m.end === "number" &&
        typeof m.text === "string"
          ? { start: m.start, end: m.end, text: m.text }
          : undefined;
      return {
        uri: entry.uri as string,
        ...(typeof entry.name === "string" ? { name: entry.name } : {}),
        ...(typeof entry.description === "string" ? { description: entry.description } : {}),
        ...(mention ? { mention } : {}),
      };
    });
  return files.length > 0 ? files : undefined;
}

export function buildPromptSendInput(params: unknown): PromptSendInput {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("rpc: missing 'text' or 'files'");
  }
  const p = params as Record<string, unknown>;
  const sessionID = typeof p.sessionID === "string" ? p.sessionID : "";
  if (!sessionID) throw new Error("rpc: missing 'sessionID'");
  const files = parseFiles(p.files);
  const text = typeof p.text === "string" ? p.text : "";
  if (!text && !files) throw new Error("rpc: missing 'text' or 'files'");
  const agents = parseAgentMentions(p.agents);
  const skills = parseSkillMentions(p.skills);
  return {
    sessionID,
    text,
    ...(files ? { files } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(p.delivery === "steer" || p.delivery === "queue" ? { delivery: p.delivery } : {}),
  };
}
