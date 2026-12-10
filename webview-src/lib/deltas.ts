import type { AnyMessage } from "./rpc";

/**
 * Incremental delta application for true streaming (Q17).
 *
 * Merges `session.text.delta` / `session.reasoning.delta` payloads into the
 * cached message list so the feed updates without a full refetch. Returns null
 * when the event cannot be applied (unknown message/part) — callers then fall
 * back to the debounced REST refresh. Pure + unit-testable.
 *
 * V2 delta payloads identify the message via `assistantMessageID` (NOT
 * `messageID`) and the part via `ordinal`; legacy `messageID` is tolerated.
 */

export interface DeltaEvent {
  type: string;
  data?: {
    sessionID?: string;
    assistantMessageID?: string;
    messageID?: string;
    ordinal?: number;
    partID?: string;
    delta?: string;
    text?: string;
    [k: string]: unknown;
  };
}

interface PartLike {
  type: string;
  text?: string;
}

interface AssistantLike {
  id: string;
  content: Array<PartLike>;
}

function extractToolDelta(data: DeltaEvent["data"]): string | undefined {
  if (!data) return undefined;
  if (typeof data.delta === "string") return data.delta;
  if (typeof data.text === "string") return data.text;
  const meta = (data as { metadata?: unknown }).metadata;
  if (typeof meta === "string") return meta;
  if (meta && typeof meta === "object") {
    const m = meta as Record<string, unknown>;
    if (typeof m.delta === "string") return m.delta;
    if (typeof m.text === "string") return m.text;
    if (typeof m.output === "string") return m.output;
    // Known keys only: a generic "first string value" heuristic grabs human
    // labels (e.g. metadata.title) and appends them as tool output.
    for (const k of ["output", "delta", "text"] as const) {
      const v = m[k];
      if (typeof v === "string" && v.length > 0) return v;
    }
  }
  return undefined;
}

/** Apply one delta; returns a NEW array or null when it cannot be applied. */
export function applyDelta(messages: AnyMessage[], evt: DeltaEvent): AnyMessage[] | null {
  const data = evt.data;

  // ---- terminal / write deltas (shell output + file writes stream) ----
  // shell output comes via `session.tool.progress` (output side),
  // file writes come via `session.tool.input.delta` (input side — the file
  // content / newString being streamed). Handle both so the diff view grows live.
  if (evt.type === "session.tool.progress" || evt.type === "session.tool.input.delta") {
    const assistantMessageID =
      (data?.assistantMessageID as string | undefined) ?? (data?.messageID as string | undefined);
    const toolID = (data?.id as string | undefined) ?? (data as { toolID?: string })?.toolID;
    const delta = extractToolDelta(data);
    if (!assistantMessageID || typeof delta !== "string") return null;
    // toolID may not be present on very early input deltas — still try to
    // attach to the last tool in the message.
    const idx = messages.findIndex((m) => m.id === assistantMessageID);
    if (idx === -1) return null;
    const candidate = messages[idx] as unknown as {
      type?: string;
      content?: Array<Record<string, unknown>>;
    };
    if (!candidate || candidate.type !== "assistant" || !Array.isArray(candidate.content))
      return null;

    let toolIdx = -1;
    if (toolID) {
      toolIdx = candidate.content.findIndex(
        (p) =>
          p.type === "tool" && (p.id === toolID || (p as { toolID?: string }).toolID === toolID),
      );
    }
    // Early INPUT deltas can arrive before the tool part exists in the
    // snapshot — fall back to the last tool (the one currently streaming).
    // PROGRESS events must match exactly: falling back would append shell
    // output to whichever tool happens to be last (misattribution).
    if (toolIdx === -1) {
      if (evt.type !== "session.tool.input.delta") return null;
      for (let i = candidate.content.length - 1; i >= 0; i--) {
        if (candidate.content[i]?.type === "tool") {
          toolIdx = i;
          break;
        }
      }
    }
    if (toolIdx === -1) return null;

    const tool = candidate.content[toolIdx] as unknown as {
      id: string;
      type: string;
      name?: string;
      state?: {
        status?: string;
        input?: Record<string, unknown>;
        content?: Array<Record<string, unknown>>;
      };
    };

    // For input deltas (write/edit) update the *input* field so the
    // synthesized diff (which reads oldString/newString/content) grows live.
    if (evt.type === "session.tool.input.delta") {
      // SDK streaming shape: `input` is a raw JSON STRING, not an object.
      // Spreading a string would explode it into numeric-keyed chars and
      // destroy the payload — parse first; if unparseable let REST refetch
      // render the card instead of corrupting state.
      let base: Record<string, unknown> | undefined;
      const raw = tool.state?.input;
      if (typeof raw === "string") {
        try {
          base = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return null;
        }
      } else if (raw && typeof raw === "object") {
        base = { ...raw };
      }
      const input: Record<string, unknown> = { ...(base ?? {}) };
      const name = typeof tool.name === "string" ? tool.name.toLowerCase() : "";
      // Only write/edit stream input content — other tools' inputs arrive as
      // complete objects, so mutating their first string field is wrong.
      if (name !== "write" && name !== "edit" && name !== "edit_file" && name !== "write_file")
        return null;
      // Heuristic: write → "content", edit → "newString".
      let field: string | undefined;
      if ((name === "write" || name === "write_file") && typeof input.content === "string")
        field = "content";
      else if ((name === "edit" || name === "edit_file") && typeof input.newString === "string")
        field = "newString";
      else if (typeof input.content === "string") field = "content";
      else if (typeof input.newString === "string") field = "newString";
      else {
        for (const [k, v] of Object.entries(input))
          if (typeof v === "string") {
            field = k;
            break;
          }
      }
      // If the input object is still empty (very early delta), create the field.
      if (!field) {
        field = name === "write" || name === "write_file" ? "content" : "newString";
        (input as Record<string, unknown>)[field] = delta;
      } else {
        (input as Record<string, unknown>)[field] = ((input[field] as string) ?? "") + delta;
      }
      const nextTool = { ...tool, state: { ...(tool.state ?? {}), input } };
      const nextContent = [...candidate.content];
      nextContent[toolIdx] = nextTool as unknown as Record<string, unknown>;
      const out = [...messages];
      out[idx] = {
        ...(messages[idx] as unknown as Record<string, unknown>),
        content: nextContent,
      } as unknown as AnyMessage;
      return out;
    }

    // Progress → append to the tool's output content (terminal streaming).
    const state = tool.state ?? {};
    const toolContent: Array<Record<string, unknown>> = Array.isArray(state.content)
      ? [...state.content]
      : [];
    const last = toolContent[toolContent.length - 1];
    if (last && last.type === "text" && typeof last.text === "string") {
      toolContent[toolContent.length - 1] = { ...last, text: (last.text as string) + delta };
    } else {
      toolContent.push({ type: "text", text: delta });
    }

    const nextTool = { ...tool, state: { ...state, content: toolContent } };
    const nextContent = [...candidate.content];
    nextContent[toolIdx] = nextTool as unknown as Record<string, unknown>;

    const out = [...messages];
    out[idx] = {
      ...(messages[idx] as unknown as Record<string, unknown>),
      content: nextContent,
    } as unknown as AnyMessage;
    return out;
  }

  if (evt.type !== "session.text.delta" && evt.type !== "session.reasoning.delta") return null;
  // V2 uses assistantMessageID; tolerate the legacy messageID spelling.
  const assistantMessageID = data?.assistantMessageID ?? data?.messageID;
  const delta = typeof data?.delta === "string" ? data.delta : data?.text;
  if (!assistantMessageID || typeof delta !== "string") return null;

  const idx = messages.findIndex((m) => m.id === assistantMessageID);
  if (idx === -1) return null;
  const candidate = messages[idx] as unknown as {
    type?: string;
    content?: AssistantLike["content"];
  };
  if (!candidate || candidate.type !== "assistant" || !Array.isArray(candidate.content))
    return null;

  const partKind = evt.type === "session.text.delta" ? "text" : "reasoning";
  const content: PartLike[] = [...candidate.content];
  // Ordinal clamp: a hostile/garbled frame with a huge integer must never
  // trigger the placeholder-fill loop below (verified: ordinal 1e9 OOM-crashes
  // the webview). Out-of-range ordinals fall back to append-to-matching.
  const ordinal =
    typeof data?.ordinal === "number" &&
    Number.isInteger(data.ordinal) &&
    data.ordinal >= 0 &&
    data.ordinal <= 256
      ? data.ordinal
      : undefined;

  // 1) ordinal points at a matching part → append there.
  if (ordinal !== undefined) {
    const at = content[ordinal];
    if (at && at.type === partKind) {
      content[ordinal] = { ...at, text: (at.text ?? "") + delta };
    } else if (at && at.type !== partKind) {
      // The part exists but is a different kind (e.g. ordinal is a global part
      // index across text/reasoning) — find the matching part instead.
      appendToMatching(content, partKind, delta);
    } else if (ordinal <= content.length) {
      // Append at the next free slot.
      content[ordinal] = { type: partKind, text: delta };
    } else {
      appendToMatching(content, partKind, delta);
    }
  } else {
    appendToMatching(content, partKind, delta);
  }

  const out = [...messages];
  out[idx] = {
    ...(messages[idx] as unknown as Record<string, unknown>),
    content,
  } as unknown as AnyMessage;
  return out;
}

/**
 * Fold a shell-output read into the tool card that is running it.
 *
 * A shell tool's output does NOT stream through the event stream: the
 * `session.tool.progress` event carries only `metadata.shellID` (verified live
 * against 2.0.1: progress gave `{"shellID":"sh_..."}` with no text, and the
 * message snapshot reported `status=running` with zero output characters until
 * `session.tool.success`). The text lives on the shell route, so the caller
 * polls `shell.output` with that id and hands each read here. Never shrinks the
 * card: a poll that resolves out of order must not blank text already shown.
 */
export interface ShellOutputUpdate {
  assistantMessageID?: string;
  toolID?: string;
  output: string;
}

export function applyShellOutput(
  messages: AnyMessage[],
  update: ShellOutputUpdate,
): AnyMessage[] | null {
  const { assistantMessageID, toolID, output } = update;
  if (!assistantMessageID || typeof output !== "string") return null;

  const idx = messages.findIndex((m) => m.id === assistantMessageID);
  if (idx === -1) return null;
  const candidate = messages[idx] as unknown as {
    type?: string;
    content?: Array<Record<string, unknown>>;
  };
  if (!candidate || candidate.type !== "assistant" || !Array.isArray(candidate.content))
    return null;

  let toolIdx = -1;
  if (toolID) {
    toolIdx = candidate.content.findIndex(
      (p) => p.type === "tool" && (p.id === toolID || (p as { toolID?: string }).toolID === toolID),
    );
  }
  if (toolIdx === -1) {
    for (let i = candidate.content.length - 1; i >= 0; i--) {
      if (candidate.content[i]?.type === "tool") {
        toolIdx = i;
        break;
      }
    }
  }
  if (toolIdx === -1) return null;

  const tool = candidate.content[toolIdx] as unknown as {
    state?: { content?: Array<{ text?: string }> };
  };
  const existing = tool.state?.content ?? [];
  const shown = existing.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  if (output.length <= shown.length) return null;

  const nextTool = {
    ...tool,
    state: { ...(tool.state ?? {}), content: [{ type: "text", text: output }] },
  };
  const nextContent = [...candidate.content];
  nextContent[toolIdx] = nextTool as unknown as Record<string, unknown>;
  const out = [...messages];
  out[idx] = {
    ...(messages[idx] as unknown as Record<string, unknown>),
    content: nextContent,
  } as unknown as AnyMessage;
  return out;
}

function appendToMatching(content: PartLike[], partKind: string, delta: string): void {
  const pIdx = content.findIndex((p) => p.type === partKind);
  if (pIdx === -1) {
    content.push({ type: partKind, text: delta });
  } else {
    const existing = content[pIdx]!;
    content[pIdx] = { ...existing, text: (existing.text ?? "") + delta };
  }
}

/**
 * Drop accumulated streamed text for messages that are no longer in the
 * transcript.
 *
 * The accumulator exists so a REST refetch cannot lose the start of a message,
 * but entries were only cleared on a session switch: one long session kept a
 * second copy of every streamed text and reasoning block for the life of the
 * window. Callers pass the ids of the freshly loaded transcript.
 */
export function pruneDeltaAcc(acc: Map<string, string>, liveMessageIds: Iterable<string>): void {
  const live = new Set(liveMessageIds);
  for (const key of acc.keys()) {
    const sep = key.lastIndexOf("|");
    const id = sep === -1 ? key : key.slice(0, sep);
    if (!live.has(id)) acc.delete(key);
  }
}

/**
 * Text of the LAST local part of a kind, or "" when there is none.
 *
 * A missing local copy is not the same as "no streamed text": the first turn
 * after a user message creates a brand-new assistant message, so a snapshot can
 * arrive before we hold any local copy of it. Treating that as "" lets the
 * accumulator below still supply what we streamed.
 */
export function lastLocalText(
  local: { content?: Array<{ type?: string; text?: string }> } | undefined,
  kind: string,
): string {
  const content = local?.content;
  if (!Array.isArray(content)) return "";
  for (let i = content.length - 1; i >= 0; i--) {
    const p = content[i];
    if (p?.type === kind && typeof p.text === "string") return p.text;
  }
  return "";
}

/**
 * The text a streamed part should render: the server snapshot, or the longer
 * streamed copy when it EXTENDS the snapshot.
 *
 * Returns undefined when the snapshot wins. The `startsWith` guard is the
 * safety rail: if the server diverged (a revert or compaction shrank or rewrote
 * the text) the authoritative snapshot must win, so stale streams can never
 * resurrect old content.
 *
 * MEASURED (scripts/reasoning-stream-probe.mjs, 2.0.11): while reasoning
 * streams, `message.list` reports the part with `text: ""` for seconds, so the
 * accumulator is the ONLY copy of the text during that window - including when
 * we hold no local message at all yet.
 */
export function streamedPartText(
  kind: string,
  serverText: string,
  local: { content?: Array<{ type?: string; text?: string }> } | undefined,
  acc: string | undefined,
): string | undefined {
  const localText = lastLocalText(local, kind);
  const candidate = acc && acc.length > localText.length ? acc : localText;
  if (candidate.length > serverText.length && candidate.startsWith(serverText)) return candidate;
  return undefined;
}

/**
 * Live text of a running compaction, keyed by session.
 *
 * `session.compaction.delta` carries `{sessionID, text}` and no message id, and
 * the text is not a message part, so it cannot be merged into the message list
 * the way text/reasoning deltas are. The server does persist a `compaction`
 * message carrying `summary`, but only the next REST refresh sees it, so the
 * stream is overlaid on top of it for the duration of the run.
 */
export type CompactionStream = Record<string, string>;

/** Append one compaction delta; null when the payload is not usable. */
export function appendCompactionDelta(
  state: CompactionStream,
  evt: DeltaEvent,
): CompactionStream | null {
  if (evt.type !== "session.compaction.delta") return null;
  const sessionID = typeof evt.data?.sessionID === "string" ? evt.data.sessionID : undefined;
  const text =
    typeof evt.data?.text === "string"
      ? evt.data.text
      : typeof evt.data?.delta === "string"
        ? evt.data.delta
        : undefined;
  if (!sessionID || typeof text !== "string" || text.length === 0) return null;
  return { ...state, [sessionID]: (state[sessionID] ?? "") + text };
}

/** Drop a session's buffered compaction text (a new compaction is starting). */
export function resetCompactionDelta(state: CompactionStream, sessionID: string): CompactionStream {
  if (state[sessionID] === undefined) return state;
  const next = { ...state };
  delete next[sessionID];
  return next;
}

/**
 * Whichever copy of the compaction text is further along: the persisted
 * summary or the streamed buffer. The server snapshot lags the stream, and a
 * refresh can also arrive first, so neither side can be trusted alone.
 */
export function liveCompactionText(
  persisted: string | undefined,
  streamed: string | undefined,
): string {
  const a = persisted ?? "";
  const b = streamed ?? "";
  return b.length > a.length ? b : a;
}
