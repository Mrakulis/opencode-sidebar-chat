/**
 * The two server shapes behind one panel.
 *
 * 2.3.1 renamed schedules to automations and changed the shape with the name,
 * and the 1.21.0 panel then read bodies a current daemon never sends: it showed
 * "unavailable" on every 2.3.1+ daemon because the six `/api/experimental/schedule`
 * routes it called had been removed. `src/automationRows.ts` maps both families
 * to one row so the fallback in `schedules.list` can try automations first and
 * keep older daemons working; these cases pin both shapes, including the two
 * fields that only exist on one side (`trigger`/`when`, `lastRunAt`/`lastFiredAt`).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { automationRows, scheduleRows } from "../src/automationRows";

describe("automationRows", () => {
  it("maps a 2.3.1 automation, including the renamed trigger and last run", () => {
    const rows = automationRows({
      data: [
        {
          id: "aut_1",
          name: "nightly review",
          projectID: "proj",
          directory: "D:/code",
          trigger: { type: "cron", cron: "0 3 * * *", tz: "Europe/Berlin" },
          tz: "Europe/Berlin",
          action: { type: "prompt", prompt: "review", to: { type: "session" } },
          status: "active",
          runCount: 4,
          nextDueAt: 1_800_000_000_000,
          lastRunAt: 1_799_000_000_000,
          lastOutcome: "fired",
          running: true,
          state: { anything: true },
        },
      ],
    });
    assert.deepEqual(rows, [
      {
        id: "aut_1",
        kind: "automation",
        name: "nightly review",
        status: "active",
        tz: "Europe/Berlin",
        nextDueAt: 1_800_000_000_000,
        lastRunAt: 1_799_000_000_000,
        lastOutcome: "fired",
        trigger: { type: "cron", cron: "0 3 * * *", tz: "Europe/Berlin" },
        actionKind: "prompt",
        action: { type: "prompt", prompt: "review", to: { type: "session" } },
        running: true,
      },
    ]);
  });

  it("accepts a bare array, because the list route answers one", () => {
    const rows = automationRows([{ id: "aut_2", name: "n", status: "paused" }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.kind, "automation");
    assert.equal(rows[0]?.lastRunAt, undefined);
  });
});

describe("scheduleRows", () => {
  it("maps a 2.2.x schedule, keeping when and lastFiredAt under one name", () => {
    const rows = scheduleRows([
      {
        id: "sch_1",
        name: "old one",
        when: { every: "15m" },
        tz: "UTC",
        status: "active",
        lastFiredAt: 1_799_500_000_000,
        lastOutcome: "late",
        remainingRuns: 3,
      },
    ]);
    assert.deepEqual(rows, [
      {
        id: "sch_1",
        kind: "schedule",
        name: "old one",
        status: "active",
        tz: "UTC",
        lastRunAt: 1_799_500_000_000,
        lastOutcome: "late",
        trigger: { every: "15m" },
      },
    ]);
  });
});

describe("both families", () => {
  it("drops rows without an id and values that are not rows", () => {
    const rows = automationRows({
      data: [{ name: "no id" }, null, "nope", 42, { id: "" }, { id: "ok" }],
    });
    assert.deepEqual(
      rows.map((r) => r.id),
      ["ok"],
    );
  });

  it("answers nothing for a body that is not a list", () => {
    assert.deepEqual(automationRows(undefined), []);
    assert.deepEqual(automationRows({ data: {} }), []);
    assert.deepEqual(scheduleRows("text"), []);
  });

  it("does not invent fields a row does not carry", () => {
    const [row] = automationRows([{ id: "minimal" }]);
    assert.deepEqual(row, { id: "minimal", kind: "automation" });
  });

  it("maps the 2.6.0 timeout and action kind", () => {
    const rows = automationRows([
      { id: "aut_prompt", action: { type: "prompt", prompt: "p" }, timeout: "2 minutes" },
      { id: "aut_code", action: { type: "code", code: "1" }, timeout: "1 minute" },
      { id: "aut_shell", action: { type: "shell", command: "true" } },
      { id: "aut_bad", action: { type: 7 } },
    ]);
    assert.deepEqual(
      rows.map((row) => [row.id, row.actionKind, row.timeout]),
      [
        ["aut_prompt", "prompt", "2 minutes"],
        ["aut_code", "code", "1 minute"],
        ["aut_shell", "shell", undefined],
        ["aut_bad", undefined, undefined],
      ],
    );
  });
});
