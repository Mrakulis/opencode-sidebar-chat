import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  autoCompactDecision,
  latestStepUsageFromMessages,
  usageTotal,
  type StepTokenUsage,
} from "../src/autoCompactRules";

const usage = (input: number, at = 10): Record<string, unknown> => ({
  type: "assistant",
  time: { created: at },
  tokens: {
    input,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  },
});

const tokens = (input: number): StepTokenUsage => ({
  input,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
});

describe("autoCompactDecision", () => {
  it("sums every token bucket", () => {
    assert.equal(
      usageTotal({
        input: 1,
        output: 2,
        reasoning: 3,
        cache: { read: 4, write: 5 },
      }),
      15,
    );
  });

  it("compacts at or above the threshold percentage", () => {
    assert.deepEqual(
      autoCompactDecision({ threshold: 80, limit: 1000, usage: tokens(500), armed: true }),
      { compact: false, pct: 50 },
    );
    assert.equal(
      autoCompactDecision({ threshold: 80, limit: 1000, usage: tokens(800), armed: true }).compact,
      true,
    );
    assert.equal(
      autoCompactDecision({ threshold: 80, limit: 1000, usage: tokens(800), armed: undefined })
        .compact,
      true,
    );
  });

  it("stays off when disabled, unknown, or already compacted this run", () => {
    assert.equal(
      autoCompactDecision({ threshold: 0, limit: 1000, usage: tokens(1000), armed: true }).compact,
      false,
    );
    assert.equal(
      autoCompactDecision({ threshold: 80, limit: undefined, usage: tokens(1000), armed: true })
        .compact,
      false,
    );
    assert.equal(
      autoCompactDecision({ threshold: 80, limit: 1000, usage: undefined, armed: true }).compact,
      false,
    );
    assert.equal(
      autoCompactDecision({ threshold: 80, limit: 1000, usage: tokens(1000), armed: false })
        .compact,
      false,
    );
  });
});

describe("latestStepUsageFromMessages", () => {
  it("takes the newest assistant snapshot after the last compaction marker", () => {
    const rows = [
      { type: "assistant", time: { created: 5 }, tokens: tokens(900).valueOf() },
      {
        type: "synthetic",
        text: "[context compacted]",
        time: { created: 20 },
      },
      usage(100, 30),
      usage(300, 40),
      { type: "user", time: { created: 50 }, tokens: { ...tokens(999) } },
    ];
    // Synthetic compaction markers are detected by backgroundNote's cutoff
    // (text-less synthetic markers); use a marker shape it recognises too.
    const marker = {
      type: "synthetic",
      metadata: { source: "compaction" },
      time: { created: 35 },
    };
    rows.push(marker);
    assert.equal(latestStepUsageFromMessages(rows)?.input, 300);
  });

  it("ignores snapshots without input tokens and returns undefined when none qualify", () => {
    assert.equal(latestStepUsageFromMessages(undefined), undefined);
    assert.equal(latestStepUsageFromMessages([usage(0, 10)]), undefined);
    assert.equal(latestStepUsageFromMessages([{ type: "assistant" }]), undefined);
  });
});
