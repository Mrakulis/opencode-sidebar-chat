import { formatCost, formatTokens } from "../lib/format";
import { Icon } from "./icons";

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

interface Props {
  connected: boolean;
  busy?: boolean;
  cost?: number;
  tokens?: TokenUsage;
  ctxPct: number | null;
  ctxLimit?: number;
  /** Active session model as `providerID/id` (tooltip on the token block). */
  model?: string;
  /** Context % at which the meter turns "hot" (auto-compact threshold or 85). */
  alertPct?: number;
  /** Opens the Usage drawer when the token/cost cluster is clicked. */
  onOpenUsage?: () => void;
  /**
   * Running tool calls the daemon can move into background observation
   * (`blockingWork()` in lib/backgroundWork). Zero or undefined hides the
   * control, matching the server, which no-ops when nothing is blocking.
   */
  runningWork?: number;
  /** Moves this session's running work to the background without aborting it. */
  onBackgroundWork?: () => void;
}

/** Full token counter: input / output / reasoning / cache, plus cost + context. */
export function StatusStrip({
  connected,
  busy = false,
  cost,
  tokens,
  ctxPct,
  ctxLimit,
  model,
  alertPct = 85,
  onOpenUsage,
  runningWork = 0,
  onBackgroundWork,
}: Props) {
  const total =
    tokens &&
    formatTokens(
      tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write,
    );

  const usageLabel = [
    cost !== undefined ? formatCost(cost) : undefined,
    tokens ? `${total} tokens` : undefined,
  ].filter((value): value is string => Boolean(value));
  const usageTitle = [
    model ? `Model: ${model}` : undefined,
    cost !== undefined ? `Session cost: ${formatCost(cost)}` : undefined,
    tokens
      ? `Input ${tokens.input.toLocaleString()} · output ${tokens.output.toLocaleString()} · reasoning ${tokens.reasoning.toLocaleString()} · cache ${(
          tokens.cache.read + tokens.cache.write
        ).toLocaleString()}`
      : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n");
  /**
   * Cache share: the portion of this session's prompt tokens that came from the
   * provider's cache, which bills far below fresh input.
   *
   * A share needs a denominator, and the prompt total is `input + cache.read +
   * cache.write` (the daemon reports cache tokens separately from input). The
   * percentage is all the row has space for; the parts live in the Usage drawer,
   * which the chip opens, and in its tooltip.
   *
   * Session-lifetime, not per-turn: `tokens` is the session summary and survives
   * compaction, so the label says "this session" rather than implying a turn.
   */
  const cacheRead = tokens?.cache.read ?? 0;
  const cacheWritten = tokens?.cache.write ?? 0;
  const promptTokens = (tokens?.input ?? 0) + cacheRead + cacheWritten;
  const cachePct =
    cacheRead + cacheWritten > 0 && promptTokens > 0
      ? Math.round((cacheRead / promptTokens) * 100)
      : undefined;
  const cacheHint = tokens
    ? [
        `${cacheRead.toLocaleString()} tokens read from cache, ${cacheWritten.toLocaleString()} written, this session.`,
        "Cache reads cost far less than fresh input, so a higher share is cheaper.",
        "Open usage and statistics",
      ].join("\n")
    : "";

  const usage =
    usageLabel.length > 0 ? (
      onOpenUsage ? (
        <button
          type="button"
          className="session-status-usage stat-cluster"
          title={`${usageTitle}\n\nOpen usage and statistics`}
          aria-label={`Usage and statistics: ${usageLabel.join(", ")}`}
          onClick={onOpenUsage}
        >
          <Icon name="usage" size={15} />
          <span className="stat session-status-usage-label">Usage and statistics</span>
        </button>
      ) : (
        <span className="session-status-usage" title={usageTitle}>
          {usageLabel.join(" · ")}
        </span>
      )
    ) : null;

  return (
    <div
      className="session-status"
      aria-label={busy ? "Agent working" : connected ? "OpenCode ready" : "OpenCode offline"}
    >
      {runningWork > 0 && onBackgroundWork && (
        <button
          type="button"
          className="session-background"
          title={`Move ${runningWork === 1 ? "the running tool" : `the ${runningWork} running tools`} to the background. It keeps running, the command's output arrives when it finishes, and this run can carry on.`}
          aria-label={`Send ${runningWork === 1 ? "1 running tool" : `${runningWork} running tools`} to the background`}
          onClick={onBackgroundWork}
        >
          <span className="session-background-dot" aria-hidden />
          {runningWork} running
          <span className="session-background-action">background</span>
        </button>
      )}
      {usage}
      {cachePct !== undefined &&
        (onOpenUsage ? (
          <button
            type="button"
            className="session-cache"
            title={cacheHint}
            aria-label={`Cache: ${cachePct}% of this session's prompt tokens came from cache. Open usage and statistics`}
            onClick={onOpenUsage}
          >
            {cachePct}% cached
          </button>
        ) : (
          <span className="session-cache" title={cacheHint}>
            {cachePct}% cached
          </span>
        ))}
      {ctxPct !== null && (
        <button
          type="button"
          className="session-context"
          aria-label={
            ctxLimit
              ? `Context usage: ${ctxPct}% of ${ctxLimit.toLocaleString()} tokens`
              : `Context usage: ${ctxPct}%`
          }
          title={
            ctxLimit
              ? `${ctxPct}% of ${ctxLimit.toLocaleString()} context tokens used`
              : `${ctxPct}% of context used`
          }
          onClick={onOpenUsage}
        >
          <span className="meter" aria-hidden>
            <span
              className={`fill${ctxPct >= alertPct ? " hot" : ""}`}
              style={{ width: `${Math.max(ctxPct, 3)}%` }}
            />
          </span>
          <span>
            {ctxPct}% <span className="context-label">context</span>
          </span>
        </button>
      )}
    </div>
  );
}
