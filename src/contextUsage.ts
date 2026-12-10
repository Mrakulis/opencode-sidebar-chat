/**
 * Normalizer for session context usage (2.4.6 `context/usage`).
 *
 * Measured live on 2.5.1 (`scripts/context-routes-probe.mjs`): the route
 * answers a bare object with `window`/`cache`/`media`/`prompt`/`buckets`/
 * `steps`. The generated client unwraps a `data` envelope, so a wrapped body
 * is accepted too. Prompt parts may carry their full `text` when a caller
 * asks for it; this normalizer deliberately drops every text field, keeping
 * only the accounting, so a system prompt never crosses into the webview
 * just to render a token breakdown.
 */

export interface ContextUsageWindow {
  measured: number;
  limit: number;
  compactionTrigger?: number;
  reserve?: number;
  lastOutput: number;
  lastReasoning: number;
  model?: { providerID?: string; id?: string };
}

export interface ContextUsageCacheTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ContextUsageBucketItem {
  id: string;
  label: string;
  tokens: number;
  chars: number;
}

export interface ContextUsageBucket {
  id: string;
  tokens: number;
  count: number;
  items: ContextUsageBucketItem[];
}

export interface ContextUsageStep {
  seq: number;
  label: string;
  prompt: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  delta: number;
  primary?: string;
}

export interface ContextUsage {
  sessionID?: string;
  throughSeq: number;
  compacted: boolean;
  compactionCount: number;
  estimatedTotal: number;
  window: ContextUsageWindow;
  cache: {
    last: ContextUsageCacheTokens;
    session: ContextUsageCacheTokens;
    misses: number;
  };
  media: { count: number; bytes: number };
  /** "live" when the daemon measured, "estimated" when it counted chars. */
  promptSource?: string;
  buckets: ContextUsageBucket[];
  steps: ContextUsageStep[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function cacheTokens(value: unknown): ContextUsageCacheTokens {
  const r = asRecord(value);
  return {
    input: num(r?.input),
    cacheRead: num(r?.cacheRead),
    cacheWrite: num(r?.cacheWrite),
  };
}

/**
 * One usage reading, or `undefined` when the body is not one (a route miss
 * becomes `undefined` in `daemonCall` before this ever runs; a foreign body
 * is treated the same way rather than rendered as a reading of zeroes).
 */
export function normalizeContextUsage(raw: unknown): ContextUsage | undefined {
  const wrapped = asRecord(raw);
  const body = asRecord(wrapped?.data) ?? wrapped;
  if (!body) return undefined;
  const windowRaw = asRecord(body.window);
  const bucketsRaw = Array.isArray(body.buckets) ? body.buckets : undefined;
  if (!windowRaw && !bucketsRaw) return undefined;

  const modelRaw = asRecord(windowRaw?.model);
  const cacheRaw = asRecord(body.cache);
  const mediaRaw = asRecord(body.media);
  const promptRaw = asRecord(body.prompt);

  const buckets: ContextUsageBucket[] = [];
  for (const entry of bucketsRaw ?? []) {
    const r = asRecord(entry);
    const id = str(r?.id);
    if (!id) continue;
    const items: ContextUsageBucketItem[] = [];
    for (const itemRaw of Array.isArray(r?.items) ? r.items : []) {
      const item = asRecord(itemRaw);
      const itemID = str(item?.id);
      if (!itemID) continue;
      items.push({
        id: itemID,
        label: str(item?.label) ?? itemID,
        tokens: num(item?.tokens),
        chars: num(item?.chars),
      });
    }
    buckets.push({ id, tokens: num(r?.tokens), count: num(r?.count), items });
  }

  const steps: ContextUsageStep[] = [];
  for (const entry of Array.isArray(body.steps) ? body.steps : []) {
    const r = asRecord(entry);
    if (typeof r?.seq !== "number" || !Number.isFinite(r.seq)) continue;
    steps.push({
      seq: r.seq,
      label: str(r?.label) ?? "",
      prompt: num(r?.prompt),
      input: num(r?.input),
      output: num(r?.output),
      reasoning: num(r?.reasoning),
      cacheRead: num(r?.cacheRead),
      cacheWrite: num(r?.cacheWrite),
      delta: num(r?.delta),
      ...(str(r?.primary) ? { primary: str(r?.primary) } : {}),
    });
  }

  return {
    ...(str(body.sessionID) ? { sessionID: str(body.sessionID) } : {}),
    throughSeq: num(body.throughSeq),
    compacted: body.compacted === true,
    compactionCount: num(body.compactionCount),
    estimatedTotal: num(body.estimatedTotal),
    window: {
      measured: num(windowRaw?.measured),
      limit: num(windowRaw?.limit),
      ...(optNum(windowRaw?.compactionTrigger) !== undefined
        ? { compactionTrigger: optNum(windowRaw?.compactionTrigger) }
        : {}),
      ...(optNum(windowRaw?.reserve) !== undefined ? { reserve: optNum(windowRaw?.reserve) } : {}),
      lastOutput: num(windowRaw?.lastOutput),
      lastReasoning: num(windowRaw?.lastReasoning),
      ...(modelRaw
        ? {
            model: {
              ...(str(modelRaw.providerID) ? { providerID: str(modelRaw.providerID) } : {}),
              ...(str(modelRaw.id) ? { id: str(modelRaw.id) } : {}),
            },
          }
        : {}),
    },
    cache: {
      last: cacheTokens(cacheRaw?.last),
      session: cacheTokens(cacheRaw?.session),
      misses: num(cacheRaw?.misses),
    },
    media: { count: num(mediaRaw?.count), bytes: num(mediaRaw?.bytes) },
    ...(str(promptRaw?.source) ? { promptSource: str(promptRaw?.source) } : {}),
    buckets,
    steps,
  };
}
