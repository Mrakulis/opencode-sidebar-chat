/**
 * Session context usage (2.4.6 `context/usage`), measured live on 2.5.1 by
 * `scripts/context-routes-probe.mjs`: the route answers a BARE object (no
 * `{data}` envelope) with `window`/`cache`/`media`/`prompt`/`buckets`/`steps`,
 * and prompt parts may carry their full `text`. The normalizer keeps the
 * accounting and drops prompt text outright, so a system prompt never crosses
 * into the webview just to render a token breakdown.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeContextUsage } from "../src/contextUsage";

const liveFixture = {
  sessionID: "ses_1",
  throughSeq: 42,
  compacted: true,
  compactionCount: 2,
  estimatedTotal: 12345,
  window: {
    measured: 11000,
    limit: 200000,
    compactionTrigger: 170000,
    reserve: 8000,
    lastOutput: 1500,
    lastReasoning: 0,
    model: { providerID: "opencode", id: "big-pickle" },
  },
  cache: {
    last: { input: 100, cacheRead: 9000, cacheWrite: 200 },
    session: { input: 5000, cacheRead: 80000, cacheWrite: 3000 },
    misses: 3,
  },
  media: { count: 2, bytes: 4096 },
  prompt: {
    source: "estimated",
    system: [
      {
        label: "Base harness prompt",
        source: "core/system",
        chars: 1068,
        tokens: 267,
        text: "SECRET PROMPT TEXT",
      },
    ],
    tools: [{ label: "bash", source: "tool", chars: 200, tokens: 50 }],
  },
  buckets: [
    {
      id: "baseline",
      tokens: 267,
      count: 1,
      items: [
        {
          id: "sys:0:core/system",
          label: "Base harness prompt",
          tokens: 267,
          chars: 1068,
          ref: { kind: "system", source: "core/system" },
        },
      ],
    },
    {
      id: "chat",
      tokens: 9000,
      count: 4,
      items: [{ id: "msg:1", label: "user turn", tokens: 9000, chars: 36000 }],
    },
  ],
  steps: [
    {
      seq: 7,
      messageID: "msg_1",
      prompt: 9000,
      input: 9000,
      output: 1200,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      delta: 9000,
      primary: "chat",
      label: "turn 1",
    },
  ],
};

describe("normalizeContextUsage", () => {
  it("maps the bare live shape, including window, cache and buckets", () => {
    const usage = normalizeContextUsage(liveFixture);
    assert.equal(usage?.sessionID, "ses_1");
    assert.equal(usage?.throughSeq, 42);
    assert.equal(usage?.compacted, true);
    assert.equal(usage?.compactionCount, 2);
    assert.equal(usage?.estimatedTotal, 12345);
    assert.deepEqual(usage?.window, {
      measured: 11000,
      limit: 200000,
      compactionTrigger: 170000,
      reserve: 8000,
      lastOutput: 1500,
      lastReasoning: 0,
      model: { providerID: "opencode", id: "big-pickle" },
    });
    assert.equal(usage?.cache.last.cacheRead, 9000);
    assert.equal(usage?.cache.session.cacheWrite, 3000);
    assert.equal(usage?.cache.misses, 3);
    assert.deepEqual(usage?.media, { count: 2, bytes: 4096 });
    assert.equal(usage?.promptSource, "estimated");
    assert.equal(usage?.buckets.length, 2);
    assert.deepEqual(usage?.buckets[0], {
      id: "baseline",
      tokens: 267,
      count: 1,
      items: [{ id: "sys:0:core/system", label: "Base harness prompt", tokens: 267, chars: 1068 }],
    });
    assert.equal(usage?.steps[0]?.label, "turn 1");
    assert.equal(usage?.steps[0]?.primary, "chat");
  });

  it("never forwards prompt text", () => {
    const usage = normalizeContextUsage(liveFixture);
    assert.equal(JSON.stringify(usage).includes("SECRET PROMPT TEXT"), false);
  });

  it("accepts a data-wrapped body, because builds differ on the envelope", () => {
    const usage = normalizeContextUsage({ data: liveFixture });
    assert.equal(usage?.estimatedTotal, 12345);
  });

  it("answers undefined for a body that is not a usage reading", () => {
    assert.equal(normalizeContextUsage(undefined), undefined);
    assert.equal(normalizeContextUsage(null), undefined);
    assert.equal(normalizeContextUsage({}), undefined);
    assert.equal(normalizeContextUsage("nope"), undefined);
    assert.equal(normalizeContextUsage({ buckets: "nope" }), undefined);
  });

  it("coerces missing numbers to zero instead of inventing a reading", () => {
    const usage = normalizeContextUsage({
      sessionID: "ses_2",
      window: { measured: 0, limit: 0, lastOutput: 0, lastReasoning: 0 },
      buckets: [{ id: "baseline", items: [{ id: "x" }] }],
    });
    assert.equal(usage?.window.limit, 0);
    assert.deepEqual(usage?.cache, {
      last: { input: 0, cacheRead: 0, cacheWrite: 0 },
      session: { input: 0, cacheRead: 0, cacheWrite: 0 },
      misses: 0,
    });
    assert.deepEqual(usage?.buckets[0]?.items[0], { id: "x", label: "x", tokens: 0, chars: 0 });
  });

  it("drops buckets, items and steps that carry no identity", () => {
    const usage = normalizeContextUsage({
      window: { measured: 1, limit: 2, lastOutput: 0, lastReasoning: 0 },
      buckets: [{ tokens: 5 }, { id: "ok", tokens: 1, items: [{ tokens: 2 }, { id: "kept" }] }],
      steps: [{ label: "no seq" }, { seq: 1, label: "kept" }],
    });
    assert.deepEqual(
      usage?.buckets.map((b) => b.id),
      ["ok"],
    );
    assert.deepEqual(
      usage?.buckets[0]?.items.map((i) => i.id),
      ["kept"],
    );
    assert.deepEqual(
      usage?.steps.map((s) => s.seq),
      [1],
    );
  });
});
