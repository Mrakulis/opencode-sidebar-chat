import {
  isParkedQuestionPart,
  isParkedQuestionWithData,
  isTerminalQuestionPart,
  parseQuestionInput,
  type QuestionItem,
} from "./questions";
import type { PermissionCardData } from "./permissions";
import type { WireForm } from "../../src/protocol";
import type { AnyMessage } from "./rpc";

/**
 * Pure decision logic for the question hand-back flow.
 *
 * The V2 server has no question-reply endpoint, so a parked `question` tool is
 * handed back by interrupting the run (same as Stop) and the question is
 * answered in chat. The decisions `App` acts on are here, out of the effect, so
 * they can be unit tested without rendering the webview: which payloads to
 * snapshot before the server wipes them, when a newly seen question starts its
 * grace clock, when to interrupt, and when a dead question needs its stale busy
 * flag reconciled.
 */

/** A pending V2 form IS the answer path: the run is legitimately waiting on it. */
export function hasPendingForm(forms: readonly WireForm[], activeId: string): boolean {
  return forms.some((f) => !f.sessionID || f.sessionID === activeId);
}

/** Canonical permission action for comparison (`external-directory` -> `external_directory`). */
export function normalizePermissionAction(action: string): string {
  return action.trim().toLowerCase().replace(/-/g, "_");
}

/** A pending `question` permission is the pre-form gate; interrupting would orphan the form. */
export function hasPendingQuestionGate(
  permissions: readonly PermissionCardData[],
  activeId: string,
): boolean {
  return permissions.some(
    (p) =>
      normalizePermissionAction(p.action) === "question" &&
      (!p.sessionID || p.sessionID === activeId),
  );
}

export interface HandbackInput {
  messages: readonly AnyMessage[];
  /** True when a form or a question gate owns the turn (snapshot only, no interrupt). */
  answerPathPending: boolean;
  handedBack: ReadonlySet<string>;
  firstSeen: ReadonlyMap<string, number>;
  attempts: ReadonlyMap<string, number>;
  now: number;
  graceMs: number;
  maxAttempts: number;
}

export interface HandbackPlan {
  /** Question payloads to snapshot before any interrupt (the server wipes them on abort). */
  snapshots: Array<{ toolId: string; questions: QuestionItem[] }>;
  /** Newly seen tool calls whose grace clock starts now. */
  starts: Array<{ toolId: string; at: number }>;
  /** Delay before re-running the effect when a grace window has not elapsed. */
  graceDelayMs?: number;
  /** The tool call to interrupt now (at most one per pass). */
  interruptToolId?: string;
}

/**
 * Decide what the hand-back effect should do this pass. Mirrors the previous
 * inline logic exactly: snapshot every parked-with-data question not yet handed
 * back, skip the interrupt while an answer path is pending, wait out a grace
 * window once per tool call, then interrupt the first eligible question.
 */
export function planQuestionHandback(input: HandbackInput): HandbackPlan {
  const plan: HandbackPlan = { snapshots: [], starts: [] };
  for (const m of input.messages) {
    if ((m as { type?: string }).type !== "assistant") continue;
    const content = (m as { content?: Array<Record<string, unknown>> }).content;
    if (!Array.isArray(content)) continue;
    for (const p of content) {
      const toolId = isParkedQuestionWithData(p);
      if (!toolId || input.handedBack.has(toolId)) continue;
      const parsed = parseQuestionInput((p as { state?: { input?: unknown } }).state?.input);
      if (parsed.length > 0) plan.snapshots.push({ toolId, questions: parsed });
      if (input.answerPathPending) continue;
      const firstSeen = input.firstSeen.get(toolId);
      if (firstSeen === undefined) {
        plan.starts.push({ toolId, at: input.now });
        continue;
      }
      const elapsed = input.now - firstSeen;
      if (elapsed < input.graceMs) {
        // The original clears and re-arms one shared timer, so the last wait wins.
        plan.graceDelayMs = input.graceMs - elapsed + 50;
        continue;
      }
      if ((input.attempts.get(toolId) ?? 0) >= input.maxAttempts) continue;
      plan.interruptToolId = toolId;
      return plan; // one interrupt per pass
    }
  }
  return plan;
}

/**
 * Scan for a dead question whose stale busy flag needs reconciling: the newest
 * terminal question tool call, when no question is still parked and no user
 * message follows it (a later send means the busy flag is a fresh turn).
 * Returns the tool call id, or undefined when there is nothing to reconcile.
 */
export function findStaleQuestionAbort(messages: readonly AnyMessage[]): string | undefined {
  let parked = false;
  let candidate: { id: string; idx: number } | undefined;
  let lastUserIdx = -1;
  messages.forEach((m, idx) => {
    const mType = (m as { type?: string }).type;
    if (mType === "user") {
      lastUserIdx = idx;
      return;
    }
    if (mType !== "assistant") return;
    const content = (m as { content?: Array<Record<string, unknown>> }).content;
    if (!Array.isArray(content)) return;
    for (const p of content) {
      if (isParkedQuestionPart(p)) {
        parked = true;
        continue;
      }
      const tid = isTerminalQuestionPart(p);
      if (!tid) continue;
      candidate = { id: tid, idx };
    }
  });
  if (parked || !candidate) return undefined;
  if (lastUserIdx > candidate.idx) return undefined;
  return candidate.id;
}
