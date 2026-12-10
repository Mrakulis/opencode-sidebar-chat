import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WATCHDOG_FAILURES_BEFORE_RECOVERY,
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_TIMEOUT_MS,
  nextFailureCount,
  shouldRecoverAfterFailures,
} from "../src/daemonWatchdog";

describe("watchdog timing", () => {
  it("checks often enough to notice, and politely enough not to nag", () => {
    assert.ok(WATCHDOG_INTERVAL_MS >= 5_000 && WATCHDOG_INTERVAL_MS <= 60_000);
    assert.ok(WATCHDOG_TIMEOUT_MS < WATCHDOG_INTERVAL_MS);
  });
});

describe("nextFailureCount", () => {
  it("counts consecutive failures", () => {
    assert.equal(nextFailureCount(0, false), 1);
    assert.equal(nextFailureCount(1, false), 2);
  });
  it("resets on a healthy answer", () => {
    assert.equal(nextFailureCount(0, true), 0);
    assert.equal(nextFailureCount(5, true), 0);
  });
  it("treats a nonsense counter as zero", () => {
    assert.equal(nextFailureCount(Number.NaN, false), 1);
    assert.equal(nextFailureCount(-3, false), 1);
  });
});

describe("shouldRecoverAfterFailures", () => {
  it("ignores a single missed answer (a busy daemon, a suspended laptop)", () => {
    assert.equal(shouldRecoverAfterFailures(1), false);
  });
  it("acts on the configured run of failures", () => {
    assert.equal(shouldRecoverAfterFailures(WATCHDOG_FAILURES_BEFORE_RECOVERY), true);
    assert.equal(shouldRecoverAfterFailures(WATCHDOG_FAILURES_BEFORE_RECOVERY + 1), true);
  });
  it("does not act on a nonsense count", () => {
    assert.equal(shouldRecoverAfterFailures(Number.NaN), false);
  });
});
