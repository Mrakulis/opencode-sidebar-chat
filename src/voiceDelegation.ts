/**
 * Voice delegations: the one text shape that carries a spoken request into a
 * session.
 *
 * Upstream voice calls do not paste a transcript into a composer. The voice
 * agent turns what the user said into a normal prompt, and that prompt has a
 * fixed shape so every client can show it as a Voice message: a header line that
 * also explains itself to the receiving agent, then a JSON body.
 *
 * ```
 * Voice delegation. The user is on a voice call with a voice agent, which hands
 * their requests to you. Instruction is the user's own spoken words since the
 * previous delegation.
 * {"instruction":"run the failing test","transcript_delta":["user: run it"],"voice":"On it."}
 * ```
 *
 * The prose on the first line matters: the body is deliberately noisy (a whole
 * call's transcript can ride along as reference), so the agent has to be told
 * which field is the request. It is also the one part of the format that has
 * changed upstream, which is why parsing only ever reads the body.
 *
 * This module is the single implementation of that shape for this repo: the
 * companion builds it from what the page reports, the webview parses it back to
 * render a Voice message, and the tests pin both directions. It mirrors
 * upstream's `parseVoiceDelegation` (`packages/app/src/session/timeline/`) and
 * the iOS app's `VoiceHandoff.parse`, because the format is not metadata:
 * detection IS the text, so a client that writes a slightly different header is
 * a client whose messages render as raw JSON everywhere else.
 *
 * Two rules the next person must not break:
 *
 * 1. The header wording is load bearing. `Voice delegation.` and
 *    `Voice delegation (continued).` are the two upstream has ever sent, and both
 *    are accepted on read. New text must go in the JSON body, never in the
 *    header.
 * 2. Parsing tolerates what upstream tolerates and nothing more: path
 *    attachments (`Attached file: ...`) may trail the body, because a call log
 *    is attached that way, and anything else that fails to parse is not a
 *    delegation.
 *
 * The module is pure and vscode-free so the extension host, the companion (a
 * detached process with no `vscode` module) and the webview bundle can all use
 * it.
 */

/** The header a first delegation carries. */
export const VOICE_DELEGATION_HEADER = "Voice delegation.";

/** The header a follow-up in the same call carries. */
export const VOICE_DELEGATION_CONTINUED_HEADER = "Voice delegation (continued).";

/**
 * The sentence after the header, for the agent that receives the prompt.
 *
 * Upstream's iOS app writes this on the same line as the header (its current
 * wording, read at `packages/app/src/session/timeline/voice-delegation.test.ts`),
 * and it is why the prompt is not just a JSON blob: the agent is told what it is
 * looking at and which field is the actual request, because the rest of the body
 * is reference material. Keep it to prose; every field goes in the JSON.
 */
export const VOICE_DELEGATION_PREAMBLE = [
  "The user is on a voice call with a voice agent, which hands their requests to you.",
  "Instruction is the user's own spoken words since the previous delegation.",
].join(" ");

/** Longest spoken instruction or framing we accept, in characters. */
export const VOICE_DELEGATION_TEXT_LIMIT = 4_000;

/** How much of the call's own transcript travels as reference. */
export const VOICE_DELEGATION_TRANSCRIPT_LIMIT = 6;

/** Longest single reference line, in characters. */
const VOICE_DELEGATION_LINE_LIMIT = 400;

/** What the page reports, and what ends up inside the JSON body. */
export interface VoiceDelegationInput {
  /** The user's spoken request, verbatim. */
  readonly instruction: string;
  /** How the voice agent framed it for the coding agent, when it said anything. */
  readonly framing?: string;
  /**
   * What was said around the request (`"user: ..."`, `"assistant: ..."`).
   * Reference only: upstream labels it `transcript_delta` and tells the agent it
   * is not a set of additional commands.
   */
  readonly transcript?: readonly string[];
}

/** A parsed delegation, with the raw prompt it came from. */
export interface VoiceDelegation extends VoiceDelegationInput {
  /** The full prompt text, exactly as it travelled. */
  readonly raw: string;
  /** True for the `(continued)` header. */
  readonly continued: boolean;
}

/**
 * Build the prompt text for one spoken request.
 *
 * An empty instruction is not a delegation and answers `""`: callers must not
 * send a message whose body has nothing in it, because the voice agent has not
 * actually asked for anything.
 */
export function buildVoiceDelegation(
  input: VoiceDelegationInput,
  options: { continued?: boolean } = {},
): string {
  const instruction = clip(input.instruction);
  if (!instruction) return "";
  // Field order matches upstream's current prompt, so a diff of two clients does
  // not look like a format change.
  const body: Record<string, unknown> = { instruction };
  const transcript = clipTranscript(input.transcript ?? []);
  if (transcript.length > 0) body.transcript_delta = transcript;
  const framing = clip(input.framing ?? "");
  if (framing) body.voice = framing;
  const header = options.continued ? VOICE_DELEGATION_CONTINUED_HEADER : VOICE_DELEGATION_HEADER;
  return `${header} ${VOICE_DELEGATION_PREAMBLE}\n${JSON.stringify(body)}`;
}

/**
 * Parse a prompt back into a delegation, or `undefined` when it is any other
 * prompt.
 *
 * This runs on every user message the timeline renders, so it fails closed and
 * cheaply: the header check happens before any JSON work.
 */
export function parseVoiceDelegation(text: string): VoiceDelegation | undefined {
  const raw = typeof text === "string" ? text : "";
  const continued = raw.startsWith(VOICE_DELEGATION_CONTINUED_HEADER);
  if (!continued && !raw.startsWith(VOICE_DELEGATION_HEADER)) return undefined;
  const newline = raw.indexOf("\n");
  if (newline === -1) return undefined;
  const parsed = parseBody(stripAttachments(raw.slice(newline + 1)));
  if (!parsed) return undefined;
  const instruction = typeof parsed.instruction === "string" ? clip(parsed.instruction) : "";
  if (!instruction) return undefined;
  const framing = typeof parsed.voice === "string" ? clip(parsed.voice) : "";
  const transcript = clipTranscript(
    Array.isArray(parsed.transcript_delta) ? parsed.transcript_delta.filter((line) => typeof line === "string") : [],
  );
  return {
    instruction,
    ...(framing ? { framing } : {}),
    ...(transcript.length > 0 ? { transcript } : {}),
    raw,
    continued,
  };
}

/** What the timeline shows for a delegation: the framing, else what was said. */
export function describeVoiceDelegation(delegation: VoiceDelegation): string {
  return delegation.framing?.trim() || delegation.instruction;
}

/** A validated delegation body from the page, before it is turned into text. */
export function parseVoiceDelegationInput(value: unknown): VoiceDelegationInput | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as {
    instruction?: unknown;
    framing?: unknown;
    voice?: unknown;
    transcript?: unknown;
    transcript_delta?: unknown;
  };
  if (typeof record.instruction !== "string") return undefined;
  const instruction = clip(record.instruction);
  if (!instruction) return undefined;
  // `voice` is accepted as an alias because that is the name in the wire body;
  // the page and the extension should not have to rename one string field.
  const framingSource = typeof record.framing === "string" ? record.framing : record.voice;
  const framing = typeof framingSource === "string" ? clip(framingSource) : "";
  const transcriptSource = Array.isArray(record.transcript_delta)
    ? record.transcript_delta
    : Array.isArray(record.transcript)
      ? record.transcript
      : [];
  const transcript = clipTranscript(transcriptSource.filter((line) => typeof line === "string"));
  return {
    instruction,
    ...(framing ? { framing } : {}),
    ...(transcript.length > 0 ? { transcript } : {}),
  };
}

/** Trim, drop control characters, and cap length. */
function clip(value: string): string {
  const clean = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  return clean.length > VOICE_DELEGATION_TEXT_LIMIT
    ? clean.slice(0, VOICE_DELEGATION_TEXT_LIMIT)
    : clean;
}

/**
 * Keep the newest reference lines, trimmed, capped and de-duplicated only at the
 * end: a call's own transcript is reference material, so sending all of it would
 * grow the prompt without helping the agent.
 */
function clipTranscript(lines: readonly string[]): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    const clean = line
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      .trim()
      .slice(0, VOICE_DELEGATION_LINE_LIMIT);
    if (clean) kept.push(clean);
  }
  return kept.slice(-VOICE_DELEGATION_TRANSCRIPT_LIMIT);
}

function parseBody(
  text: string,
): { instruction?: unknown; voice?: unknown; transcript_delta?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as { instruction?: unknown; voice?: unknown; transcript_delta?: unknown };
  } catch {
    return undefined;
  }
}

/** Strip the trailing path-attachment reference lines upstream clients append. */
function stripAttachments(text: string): string {
  return text.replace(/(\s*\nAttached file: `[^\n]*`?)+\s*$/, "");
}
