import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dateInputValue,
  formatRange,
  inRange,
  parseDateInput,
  periodToRange,
} from "../webview-src/lib/usageRange";

const DAY = 24 * 3600 * 1000;

describe("periodToRange", () => {
  const now = new Date(2026, 2, 15, 12, 30, 0).getTime(); // local Mar 15 2026

  it("builds rolling windows back from now", () => {
    assert.deepEqual(periodToRange("7d", undefined, now), { from: now - 7 * DAY, to: now });
    assert.deepEqual(periodToRange("30d", undefined, now), { from: now - 30 * DAY, to: now });
  });

  it("starts month-to-date at local midnight on the first of the month", () => {
    const monthStart = new Date(2026, 2, 1).getTime();
    assert.deepEqual(periodToRange("mtd", undefined, now), { from: monthStart, to: now });
    // Month boundary: January 1 starts the new year's first day.
    const jan1 = new Date(2026, 0, 1, 8, 0, 0).getTime();
    assert.equal(periodToRange("mtd", undefined, jan1).from, new Date(2026, 0, 1).getTime());
  });

  it("passes custom ranges through and handles all/unknown", () => {
    assert.deepEqual(periodToRange("all", undefined, now), {});
    assert.deepEqual(periodToRange("custom", { from: 1, to: 2 }, now), { from: 1, to: 2 });
    assert.deepEqual(periodToRange("custom", undefined, now), {});
  });
});

describe("parseDateInput / dateInputValue", () => {
  it("round-trips a local date with zero padding", () => {
    const ms = parseDateInput("2026-03-05");
    assert.ok(ms !== undefined);
    assert.equal(dateInputValue(ms), "2026-03-05");
  });

  it("answers undefined for empty or invalid input", () => {
    assert.equal(parseDateInput(""), undefined);
    assert.equal(parseDateInput("not-a-date"), undefined);
    assert.equal(dateInputValue(undefined), "");
  });
});

describe("inRange", () => {
  it("treats both edges as inclusive", () => {
    const range = { from: 100, to: 200 };
    assert.equal(inRange(100, range), true);
    assert.equal(inRange(150, range), true);
    assert.equal(inRange(200, range), true);
    assert.equal(inRange(99, range), false);
    assert.equal(inRange(201, range), false);
  });

  it("keeps everything when no range is set", () => {
    assert.equal(inRange(50, undefined), true);
    assert.equal(inRange(50, {}), true);
    assert.equal(inRange(50, { from: 100 }), false);
    assert.equal(inRange(50, { to: 40 }), false);
  });
});

describe("formatRange", () => {
  it("uses the fallback when empty and labels one-sided ranges", () => {
    assert.equal(formatRange(undefined), "All time");
    assert.equal(formatRange({}, "All time"), "All time");
    assert.match(formatRange({ from: 0 }), /^From /);
    assert.match(formatRange({ to: 0 }), /^Until /);
    assert.match(formatRange({ from: 0, to: 0 }), /–/);
  });
});
