import type { AnyMessage } from "./rpc";

/**
 * Running work the daemon can move into background observation.
 *
 * The server decides what is backgroundable at runtime (a job that is running
 * and blocking this session) and exposes no capability flag, so the client
 * derives the same list the way upstream's own app does: the newest assistant
 * message's `shell` and `subagent` tool calls that are still `running`.
 * See `packages/app/src/session/requests/background.ts` upstream.
 */
export interface BlockingWork {
  kind: "shell" | "subagent";
  /** The tool call part, which is the stable handle while it runs. */
  partID: string;
  /** Shell id or child session id, once the server has published one. */
  targetID?: string;
  /** The command (shell) or the description (subagent). */
  label?: string;
  started?: number;
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null ? (value as Json) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The newest assistant message, and only while it is still unfinished: a
 * finished message can leave a part marked `running` after an interrupted turn,
 * and upstream's app reads the same newest-unfinished message.
 */
function newestUnfinishedAssistant(messages: readonly AnyMessage[]): unknown | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = record(messages[i]);
    if (row?.type !== "assistant") continue;
    if (record(row.time)?.completed !== undefined) return undefined;
    return messages[i];
  }
  return undefined;
}

export function blockingWork(messages: readonly AnyMessage[] | undefined): BlockingWork[] {
  if (!messages || messages.length === 0) return [];
  const content = record(newestUnfinishedAssistant(messages))?.content;
  if (!Array.isArray(content)) return [];

  const work: BlockingWork[] = [];
  for (const part of content) {
    const row = record(part);
    if (!row || row.type !== "tool") continue;
    const name = row.name;
    if (name !== "shell" && name !== "subagent") continue;
    const state = record(row.state);
    if (state?.status !== "running") continue;
    const input = record(state.input);
    const metadata = record(state.metadata);
    const time = record(row.time);
    const started = typeof time?.ran === "number" ? time.ran : time?.created;
    work.push({
      kind: name,
      partID: text(row.id) ?? "",
      targetID: name === "shell" ? text(metadata?.shellID) : text(metadata?.sessionID),
      label: name === "shell" ? text(input?.command) : text(input?.description),
      started: typeof started === "number" ? started : undefined,
    });
  }
  return work;
}

export {
  describeSynthetic,
  isBackgroundNote,
  noteSummary,
  type CompletionSummary,
} from "../../src/backgroundNote";

/**
 * The shell id of a call the daemon moved into background observation: the tool
 * part is `completed` (it returned the "Command moved to the background" result)
 * while the command keeps running, which the metadata records as status
 * "running" plus the shell id (measured live, scripts/background-probe.mjs).
 */
export function movedShellID(state: unknown): string | undefined {
  const row = record(state);
  if (!row || row.status !== "completed") return undefined;
  const metadata = record(row.metadata);
  if (metadata?.status !== "running") return undefined;
  return text(metadata.shellID);
}

export function isMovedToBackground(state: unknown): boolean {
  return movedShellID(state) !== undefined;
}
