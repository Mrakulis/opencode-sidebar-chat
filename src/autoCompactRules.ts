import { compactionCutoff } from "./backgroundNote";

/** One assistant step's token snapshot, as the server reports it. */
export interface StepTokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export function usageTotal(usage: StepTokenUsage): number {
  return usage.input + usage.output + usage.reasoning + usage.cache.read + usage.cache.write;
}

/**
 * Newest assistant-step token snapshot created AFTER the newest synthetic
 * compaction marker, or undefined when there is none.
 */
export function latestStepUsageFromMessages(
  messages: readonly unknown[] | undefined,
): StepTokenUsage | undefined {
  const rows = (Array.isArray(messages) ? messages : []) as Array<{
    type?: string;
    time?: { created?: number };
    tokens?: StepTokenUsage;
  }>;
  const cutoff = compactionCutoff(rows);
  let best: StepTokenUsage | undefined;
  let bestAt = -1;
  for (const row of rows) {
    const at = row.time?.created ?? 0;
    if (
      row.type !== "assistant" ||
      !row.tokens ||
      !(row.tokens.input > 0) ||
      at <= cutoff ||
      at < bestAt
    ) {
      continue;
    }
    bestAt = at;
    best = row.tokens;
  }
  return best;
}

/**
 * Threshold math plus the armed guard. `armed === false` means the session
 * already compacted during this run; undefined/true means it may compact.
 */
export function autoCompactDecision(input: {
  threshold: number;
  limit: number | undefined;
  usage: StepTokenUsage | undefined;
  armed: boolean | undefined;
}): { compact: boolean; pct?: number } {
  if (!input.threshold || !input.limit || !input.usage) return { compact: false };
  const pct = (usageTotal(input.usage) / input.limit) * 100;
  if (pct < input.threshold) return { compact: false, pct };
  if (input.armed === false) return { compact: false, pct };
  return { compact: true, pct };
}
