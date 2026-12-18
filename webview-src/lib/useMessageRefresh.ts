import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { isUser, rpc, type AnyMessage } from "./rpc";
import { pruneDeltaAcc, streamedPartText } from "./deltas";
import { parseQuestionInput, type QuestionItem } from "./questions";
import { PROVIDERISH_RE } from "./failure";

/**
 * Refetch one session's message list and merge it over the live deltas.
 *
 * Extracted from `App` so the merge rules (stream-lag protection for
 * text/reasoning/tool parts, system-reminder filtering, the sticky plan/build
 * overlay, and the newest-failure capture) live in one place. The caller owns
 * `messagesRef`, `deltaAccRef` and `setMessages` and passes them in; all six
 * inputs are stable, so the returned callback keeps a stable identity.
 */
export interface MessageRefreshDeps {
  messagesRef: RefObject<AnyMessage[]>;
  deltaAccRef: RefObject<Map<string, string>>;
  setMessages: Dispatch<SetStateAction<AnyMessage[]>>;
  getPlanOverlay: (sessionId: string) => Map<string, "plan" | "build">;
  questionInputsRef: RefObject<Map<string, { questions: QuestionItem[] }>>;
  lastFailureRef: RefObject<
    { modelKey?: string; message?: string; providerish?: boolean } | undefined
  >;
}

export function useMessageRefresh(deps: MessageRefreshDeps): (sessionId: string) => Promise<void> {
  const {
    messagesRef,
    deltaAccRef,
    setMessages,
    getPlanOverlay,
    questionInputsRef,
    lastFailureRef,
  } = deps;
  const refreshMessages = useCallback(
    async (sessionId: string) => {
      try {
        const list = await rpc.call<AnyMessage[]>("messages.list", {
          sessionID: sessionId,
        });
        // While reasoning/text is streaming, the REST snapshot lags the deltas we
        // accumulate in messagesRef (the server finalizes parts only at the end),
        // so a mid-stream refetch could wipe the thinking shown so far. Overlay:
        // keep the *longer* local text for text/reasoning parts — deltas only grow.
        const localById = new Map<string, AnyMessage>();
        for (const m of messagesRef.current) {
          const id = (m as { id?: unknown }).id;
          if (typeof id === "string") localById.set(id, m);
        }
        const merged: AnyMessage[] = list.map((m) => {
          const mm = m as unknown as {
            id?: string;
            type?: string;
            content?: Array<Record<string, unknown>>;
          };
          if (mm.type !== "assistant" || !Array.isArray(mm.content)) return m;
          const lm = localById.get((m as { id?: string }).id ?? "") as unknown as
            { type?: string; content?: Array<Record<string, unknown>> } | undefined;
          // A MISSING local copy must not skip the overlay. MEASURED live: the
          // snapshot reports a streamed reasoning part with `text: ""` for
          // seconds, and the first turn after a user message has no local
          // message yet — the accumulator is then the only copy of the text, so
          // bailing out here is what showed fragments (and then nothing) for
          // that first thinking block.
          const lc: Array<Record<string, unknown>> =
            lm && lm.type === "assistant" && Array.isArray(lm.content) ? lm.content : [];
          // Overlay rules (stream-lag protection):
          //  - text/reasoning: the accumulated stream wins only when it EXTENDS
          //    the server snapshot (startsWith). If the server diverged — revert/
          //    compaction shrank or rewrote it — the snapshot wins, so stale
          //    streams cannot resurrect old content.
          //  - tools match by id (shell output protection below).
          const msgId = (m as { id?: string }).id ?? "";
          const accFor = (kind: string): string | undefined => {
            const acc = deltaAccRef.current.get(`${msgId}|${kind}`);
            return typeof acc === "string" ? acc : undefined;
          };
          let changed = false;
          const lastPartIndex = new Map<string, number>();
          mm.content.forEach((p, idx) => {
            if (p.type === "text" || p.type === "reasoning") lastPartIndex.set(p.type, idx);
          });
          const content = mm.content.map((p, partIndex) => {
            if (
              (p.type === "text" || p.type === "reasoning") &&
              typeof p.text === "string" &&
              lastPartIndex.get(p.type) === partIndex
            ) {
              const candidate = streamedPartText(p.type, p.text, lm, accFor(p.type));
              if (candidate !== undefined) {
                changed = true;
                return { ...p, text: candidate };
              }
            }
            // Streamed SHELL OUTPUT lives in tool.state.content — protect it
            // from snapshots that arrive with the tool truncated/empty.
            if (p.type === "tool") {
              const toolId = typeof p.id === "string" ? p.id : undefined;
              const localTool =
                toolId != null
                  ? lc.find((lp) => lp.type === "tool" && (lp as { id?: unknown }).id === toolId)
                  : undefined;
              // Interrupting a parked question wipes the server-side tool input
              // to `{}` — restore the questions captured before the hand-back
              // interrupt so the option buttons survive the refetch.
              if (
                toolId &&
                (p as { name?: string }).name === "question" &&
                parseQuestionInput((p as { state?: { input?: unknown } }).state?.input).length === 0
              ) {
                const cached = questionInputsRef.current.get(toolId) as
                  { questions?: unknown } | undefined;
                if (cached && Array.isArray(cached.questions)) {
                  changed = true;
                  return {
                    ...p,
                    state: {
                      ...((p as { state?: Record<string, unknown> }).state ?? {}),
                      input: cached,
                    },
                  };
                }
              }
              const len = (c?: unknown): number => {
                const st = (c as { state?: { content?: unknown[] } } | undefined)?.state;
                const content = st?.content;
                const arr = Array.isArray(content) ? content : [];
                let n = 0;
                for (const blk of arr) {
                  const t = (blk as { text?: unknown }).text;
                  if (typeof t === "string") n += t.length;
                }
                return n;
              };
              const localLen = len(localTool);
              if (localTool && localLen > len(p)) {
                changed = true;
                const localState = (localTool as { state?: { content?: unknown[] } }).state;
                if (localState) {
                  return {
                    ...p,
                    state: {
                      ...((p as { state?: Record<string, unknown> }).state ?? {}),
                      content: localState.content,
                    },
                  };
                }
                return localTool;
              }
            }
            return p;
          });
          if (!changed) return m;
          return {
            ...(m as unknown as Record<string, unknown>),
            content,
          } as unknown as AnyMessage;
        });
        // Suppress genuine system-reminder lifecycle messages, never ordinary
        // user/agent text that merely contains a phrase like "You are in ...".
        const REMINDER_MARKER_RE = /<system-reminder>/i;
        const REMINDER_PHRASE_RE = /You are (?:in|NO LONGER in)\b/i;
        let filtered = merged.filter((m) => {
          const t = (m as { type?: unknown }).type;
          if (t === "assistant") {
            // Strip reminder text/reasoning parts even inside assistant content.
            const c = (m as { content?: Array<{ text?: string }> }).content;
            if (!Array.isArray(c)) return true;
            const kept = c.filter(
              (p) => !(typeof p?.text === "string" && REMINDER_MARKER_RE.test(p.text)),
            );
            (m as { content?: Array<{ text?: string }> }).content = kept;
            return kept.length > 0;
          }
          const text =
            typeof (m as { text?: unknown }).text === "string" ? (m as { text: string }).text : "";
          if (t === "system") {
            return !(REMINDER_MARKER_RE.test(text) || REMINDER_PHRASE_RE.test(text));
          }
          if (t === "user") return !REMINDER_MARKER_RE.test(text);
          return true;
        });
        // Overlay sticky plan/build per user message — server has no planAtSend, so re-apply
        // client-side tag using explicit ifs only (no else coercion). Custom stays plain.
        {
          const overlay = getPlanOverlay(sessionId);
          // Migrate pending ids to real server ids (match by text of the pending optimistic)
          const pendingEntries = [...overlay.entries()].filter(([k]) => k.startsWith("pending-"));
          for (const [pid, v] of pendingEntries) {
            const pend = messagesRef.current.find((mm) => (mm as { id?: string }).id === pid) as
              { text?: string } | undefined;
            if (!pend?.text) continue;
            const candidate = [...filtered]
              .reverse()
              .find(
                (mm) =>
                  isUser(mm as AnyMessage) &&
                  (mm as unknown as { planAtSend?: unknown }).planAtSend === undefined &&
                  (mm as unknown as { text?: string }).text === pend.text,
              ) as unknown as { id: string } | undefined;
            if (candidate?.id) {
              overlay.set(candidate.id, v);
              overlay.delete(pid);
            }
          }
          // Cap per-session overlay (like RespondedTracker 1k) to avoid unbounded growth
          if (overlay.size > 1000) {
            const toDrop = overlay.size - 1000;
            let n = 0;
            for (const k of overlay.keys()) {
              if (n++ >= toDrop) break;
              overlay.delete(k);
            }
          }
          // Stamp planAtSend onto the server list so Feed's explicit-tag path sees it
          filtered = filtered.map((m) => {
            if (!isUser(m as AnyMessage)) return m;
            const mid = (m as { id?: string }).id;
            if (!mid) return m;
            if ((m as unknown as { planAtSend?: unknown }).planAtSend) return m;
            const v = overlay.get(mid);
            if (v === "plan")
              return {
                ...(m as Record<string, unknown>),
                planAtSend: "plan",
              } as unknown as AnyMessage;
            if (v === "build")
              return {
                ...(m as Record<string, unknown>),
                planAtSend: "build",
              } as unknown as AnyMessage;
            return m;
          });
        }
        setMessages(filtered);
        // Bound the streamed-text accumulator to the live transcript: entries for
        // messages the server no longer returns are dead weight (one long session
        // used to keep a second copy of every streamed block for the whole day).
        {
          const liveIds: string[] = [];
          for (const m of filtered) {
            const id = (m as { id?: unknown }).id;
            if (typeof id === "string" && id) liveIds.push(id);
          }
          pruneDeltaAcc(deltaAccRef.current, liveIds);
        }
        // Record the newest assistant-step failure (if any) so smart-retry can
        // repair the model binding and new-session defaults can warn about it.
        const assistants = list.filter(
          (m) => (m as { type?: unknown }).type === "assistant",
        ) as unknown as Array<{
          finish?: string;
          error?: { message?: string; type?: string } | null;
          model?: { id?: string; providerID?: string };
        }>;
        const lastA = assistants[assistants.length - 1];
        if (lastA?.finish === "error" && lastA.error) {
          const msg = String(lastA.error.message ?? lastA.error.type ?? "unknown error");
          const key =
            lastA.model?.providerID && lastA.model?.id
              ? `${lastA.model.providerID}/${lastA.model.id}`
              : undefined;
          lastFailureRef.current = {
            ...(key ? { modelKey: key } : {}),
            message: msg,
            providerish: PROVIDERISH_RE.test(msg),
          };
        } else if (lastA && lastA.finish && lastA.finish !== "error") {
          lastFailureRef.current = undefined;
        }
      } catch {
        /* transient */
      }
    },
    [messagesRef, deltaAccRef, setMessages, getPlanOverlay, questionInputsRef, lastFailureRef],
  );
  return refreshMessages;
}
