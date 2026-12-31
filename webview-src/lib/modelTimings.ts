/**
 * Transcript-derived model timing approximations.
 *
 * The daemon exposes no provider telemetry through the client API, so the only
 * honest metrics are the ones recorded on each assistant message: `time.created`,
 * optional `time.firstToken` / `time.completed`, and output tokens. These are
 * end-to-end client observations, labelled as approximate in the UI, never
 * presented as provider latency.
 */

export interface ModelTimingRow {
  model: string;
  steps: number;
  /** Mean completed minus created for timed steps. */
  avgStepMs?: number;
  /** Mean firstToken minus created for steps that reported a first token. */
  avgFirstTokenMs?: number;
  /** Weighted output tokens per second across steps that reported a first token. */
  outputTokensPerSec?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface Acc {
  model: string;
  steps: number;
  totalMs: number;
  totalCount: number;
  ttftMs: number;
  ttftCount: number;
  rateTokens: number;
  rateSeconds: number;
}

export function modelTimings(messages: readonly unknown[]): ModelTimingRow[] {
  const acc = new Map<string, Acc>();
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message || message.type !== "assistant") continue;
    const time = asRecord(message.time);
    const created = time ? num(time.created) : undefined;
    const completed = time ? num(time.completed) : undefined;
    if (created === undefined || completed === undefined || completed < created) continue;
    const modelRef = asRecord(message.model);
    const providerID =
      modelRef && typeof modelRef.providerID === "string" ? modelRef.providerID : "";
    const id = modelRef && typeof modelRef.id === "string" ? modelRef.id : "";
    const model = providerID && id ? `${providerID}/${id}` : id || providerID || "unknown";
    let row = acc.get(model);
    if (!row) {
      row = {
        model,
        steps: 0,
        totalMs: 0,
        totalCount: 0,
        ttftMs: 0,
        ttftCount: 0,
        rateTokens: 0,
        rateSeconds: 0,
      };
      acc.set(model, row);
    }
    const totalMs = completed - created;
    row.steps += 1;
    row.totalMs += totalMs;
    row.totalCount += 1;
    const firstToken = time ? num(time.firstToken) : undefined;
    if (firstToken !== undefined && firstToken >= created && firstToken <= completed) {
      row.ttftMs += firstToken - created;
      row.ttftCount += 1;
      const tokens = asRecord(message.tokens);
      const output = tokens ? num(tokens.output) : undefined;
      const generationSeconds = (completed - firstToken) / 1000;
      if (output !== undefined && output > 0 && generationSeconds > 0) {
        row.rateTokens += output;
        row.rateSeconds += generationSeconds;
      }
    }
  }
  return [...acc.values()]
    .map((row): ModelTimingRow => ({
      model: row.model,
      steps: row.steps,
      ...(row.totalCount > 0 ? { avgStepMs: row.totalMs / row.totalCount } : {}),
      ...(row.ttftCount > 0 ? { avgFirstTokenMs: row.ttftMs / row.ttftCount } : {}),
      ...(row.rateSeconds > 0 ? { outputTokensPerSec: row.rateTokens / row.rateSeconds } : {}),
    }))
    .sort((a, b) => b.steps - a.steps || a.model.localeCompare(b.model));
}

/** One readable duration for the timings rows. */
export function formatLatency(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "n/a";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  return `${seconds >= 10 ? Math.round(seconds) : seconds.toFixed(1)} s`;
}

/** One readable output rate for the timings rows. */
export function formatThroughput(tokensPerSecond: number | undefined): string {
  if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return "n/a";
  }
  return `${tokensPerSecond >= 10 ? Math.round(tokensPerSecond) : tokensPerSecond.toFixed(1)} tok/s`;
}
