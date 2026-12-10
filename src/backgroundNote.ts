/**
 * The two `synthetic` messages the daemon writes around background work, and
 * the one it does not (the token-less checkpoint compaction leaves behind).
 *
 * Measured live on V2 (scripts/background-probe.mjs, 2026-10-26):
 *  - `POST /api/session/{id}/background` moves running shell/subagent jobs and
 *    writes a synthetic note listing them (`- shell: <command>` lines).
 *  - When a moved command finishes, the daemon writes a synthetic note holding
 *    `<shell ...>` output and then resumes the turn by itself.
 *
 * The subagent twin of that completion note comes from upstream
 * `packages/core/src/session/subagent-completion.ts`: same synthetic type, a
 * `<subagent sessionID="..." state="...">` body, and `metadata.source` of
 * `"subagent"` with `childID`/`agent`/`state`. Both shapes must be recognised
 * or a finished subagent resumes the run invisibly and blanks the token meter.
 *
 * The webview has to show those notes and the token meter has to keep treating
 * them as "not a compaction checkpoint".
 */
export type SyntheticNote =
  | { kind: "background-move"; label?: string; lines: string[] }
  | {
      kind: "background-done";
      source?: "shell" | "subagent";
      label?: string;
      lines: string[];
      /**
       * How the job ended, exactly as the note states it (`metadata.state`, or
       * the tag's own `state` attribute). Never inferred: a note that says
       * nothing about the outcome carries neither field, and the feed must not
       * invent an "exit 0".
       */
      state?: string;
      /** The process exit code, only when the daemon published one. */
      exit?: number;
    };

const MOVE_PREFIX = "User requested that active blocking work be moved to the background.";
const JOB_NOTE = /^<(shell|subagent)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>\s*$/;

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null ? (value as Json) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function messageText(message: unknown): string | undefined {
  const row = record(message);
  if (!row) return undefined;
  return text(row.text) ?? text(row.content);
}

function messageMetadata(message: unknown): Json | undefined {
  return record(record(message)?.metadata);
}

function noteLines(body: string): string[] {
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines : ["(no output)"];
}

function jobNoteSource(
  raw: string | undefined,
  metadata: Json | undefined,
): "shell" | "subagent" | undefined {
  const declared = metadata?.source;
  if (declared === "shell" || declared === "subagent") return declared;
  const tag = raw ? /^<(shell|subagent)\b/.exec(raw)?.[1] : undefined;
  return tag === "shell" || tag === "subagent" ? tag : undefined;
}

function jobNoteLabel(message: unknown, raw: string | undefined): string | undefined {
  const described = text(record(message)?.description);
  if (described) return described;
  const attribute = raw ? /(?:command|description)="([^"]*)"/.exec(raw)?.[1] : undefined;
  return attribute ? attribute.replaceAll("&quot;", '"') : undefined;
}

/** How the job ended, as the note itself states it: metadata first, tag second. */
function jobNoteState(message: unknown, raw: string | undefined): string | undefined {
  const declared = text(messageMetadata(message)?.state);
  if (declared) return declared;
  const attribute = raw ? /\bstate="([^"]*)"/.exec(raw)?.[1] : undefined;
  return text(attribute);
}

function jobNoteExit(message: unknown): number | undefined {
  const exit = messageMetadata(message)?.exit;
  return typeof exit === "number" && Number.isFinite(exit) ? exit : undefined;
}

export function describeSynthetic(message: unknown): SyntheticNote | undefined {
  const row = record(message);
  if (!row || row.type !== "synthetic") return undefined;
  const raw = messageText(message);
  const source = jobNoteSource(raw, messageMetadata(message));

  if (source) {
    const body = raw ? JOB_NOTE.exec(raw)?.[2] : undefined;
    const state = jobNoteState(message, raw);
    const exit = jobNoteExit(message);
    return {
      kind: "background-done",
      source,
      label: jobNoteLabel(message, raw),
      lines: body === undefined ? [] : noteLines(body),
      ...(state === undefined ? {} : { state }),
      ...(exit === undefined ? {} : { exit }),
    };
  }

  if (raw?.startsWith(MOVE_PREFIX)) {
    return {
      kind: "background-move",
      lines: raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2).trim())
        .filter((line) => line.length > 0),
    };
  }

  return undefined;
}

export function isBackgroundNote(message: unknown): boolean {
  return describeSynthetic(message) !== undefined;
}

/**
 * The one row the chat shows for a finished background job.
 *
 * The completion note carries the job's whole body, and a noisy build log turned
 * into one bullet per line buries the conversation it interrupted (the daemon
 * resumes the turn right after it). The summary keeps the collapsed row to what
 * a reader needs: what finished, how it ended, and the last line of output. The
 * body stays behind a disclosure.
 */
export interface CompletionSummary {
  /** "Background command finished" | "Background subagent finished". */
  label: string;
  /** Command (shell) or description (subagent), when the note carries one. */
  subject?: string;
  /** "exit 0" | the note's own state word. Absent when the note says neither. */
  outcome?: string;
  /** Last non-empty line, for the collapsed row. */
  preview?: string;
  /** Lines sitting above the preview. */
  hidden: number;
  /** True when the disclosure is worth offering. */
  expandable: boolean;
}

/** One physical line longer than this cannot fit the collapsed row. */
const LONG_LINE = 160;

export function noteSummary(note: SyntheticNote | undefined): CompletionSummary | undefined {
  if (!note || note.kind !== "background-done") return undefined;
  const lines = note.lines;
  const preview = [...lines].reverse().find((line) => line.trim().length > 0);
  // The note states its own outcome or says nothing; "exit 0" is never invented.
  const outcome =
    note.exit !== undefined ? `exit ${note.exit}` : note.state === undefined ? undefined : note.state;
  return {
    label:
      note.source === "subagent" ? "Background subagent finished" : "Background command finished",
    ...(note.label === undefined ? {} : { subject: note.label }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(preview === undefined ? {} : { preview }),
    hidden: Math.max(0, lines.length - 1),
    expandable: lines.length > 1 || (lines[0]?.length ?? 0) > LONG_LINE,
  };
}

/**
 * Shell ids whose completion the conversation already carries. A moved shell
 * keeps `metadata.status === "running"` on its tool part forever, so the card
 * needs these to stop saying "running in background" once the command is done.
 * An error or a cancel closes the shell just as well as a completion.
 */
export function finishedShellIDs(messages: readonly unknown[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const message of messages ?? []) {
    const row = record(message);
    if (!row || row.type !== "synthetic") continue;
    const metadata = messageMetadata(message);
    if (metadata?.source !== "shell") continue;
    const id = text(metadata.shellID);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Newest `time.created` among synthetic messages that are compaction
 * checkpoints, which is every synthetic message except the background notes.
 * Zero when there is none, matching the meter's "no cutoff yet" state.
 */
export function compactionCutoff(messages: readonly unknown[] | undefined): number {
  if (!messages || messages.length === 0) return 0;
  let cutoff = 0;
  for (const message of messages) {
    const row = record(message);
    if (!row || row.type !== "synthetic") continue;
    if (isBackgroundNote(message)) continue;
    const created = record(row.time)?.created;
    if (typeof created === "number" && created > cutoff) cutoff = created;
  }
  return cutoff;
}
