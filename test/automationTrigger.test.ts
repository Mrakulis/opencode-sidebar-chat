/**
 * How a trigger reads in the automations panel.
 *
 * The panel describes what the daemon holds rather than authoring it, so it has
 * to understand two vocabularies: 2.3.1's discriminated trigger (at/every/cron/
 * event) and the schedule-era `when` bag (in/at/every/cron, no tag). Anything
 * else is shown as raw JSON rather than guessed at, because a wrong description
 * of when work will run is worse than an ugly one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeTrigger } from "../webview-src/lib/automations";

describe("describeTrigger", () => {
  it("reads the four 2.3.1 trigger arms", () => {
    assert.equal(describeTrigger({ type: "at", at: "2026-12-10T09:00:00Z" }), "at 2026-12-10T09:00:00Z");
    assert.equal(describeTrigger({ type: "every", every: "15m" }), "every 15m");
    assert.equal(describeTrigger({ type: "cron", cron: "0 3 * * *" }), "cron 0 3 * * *");
    assert.equal(
      describeTrigger({ type: "event", server: "github", event: "pull_request" }),
      "on github pull_request",
    );
  });

  it("still reads the schedule-era shapes that carry no type", () => {
    assert.equal(describeTrigger({ in: "2h" }), "in 2h");
    assert.equal(describeTrigger({ every: "1h" }), "every 1h");
    assert.equal(describeTrigger({ cron: "*/5 * * * *" }), "cron */5 * * * *");
    assert.equal(describeTrigger({ at: "2026-01-01T00:00:00Z" }), "at 2026-01-01T00:00:00Z");
  });

  it("appends the timezone when the row carries one", () => {
    assert.equal(describeTrigger({ type: "cron", cron: "0 9 * * *" }, "Europe/Berlin"), "cron 0 9 * * * (Europe/Berlin)");
  });

  it("falls back to raw JSON, and to a placeholder when there is nothing", () => {
    assert.equal(describeTrigger({ type: "mystery", x: 1 }), '{"type":"mystery","x":1}');
    assert.equal(describeTrigger(undefined), "unknown");
    assert.equal(describeTrigger(undefined, "UTC"), "unknown (UTC)");
  });

  it("labels an event trigger that is missing its server or event", () => {
    assert.equal(describeTrigger({ type: "event" }), "on a server event");
  });
});
