import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canAutoTitle,
  isDefaultTitle,
  recordTitleAttempt,
  usableTitle,
  TITLE_ATTEMPTS_MAX,
} from "../src/autoTitleRules";

/**
 * Auto-title spends a paid `session.generate` per call. Two rules keep that
 * spend bounded: never title a subagent session, and never retry a session
 * whose generation already came back unusable.
 */
describe("auto title rules", () => {
  it("never titles a child session", () => {
    assert.equal(canAutoTitle({ title: "New Session" }), true);
    assert.equal(canAutoTitle({ title: "New Session", parentID: "ses_parent" }), false);
  });

  it("recognises the titles that count as unset", () => {
    assert.equal(isDefaultTitle(undefined), true);
    assert.equal(isDefaultTitle(""), true);
    assert.equal(isDefaultTitle(" New Session "), true);
    assert.equal(isDefaultTitle("Fix the login bug"), false);
  });

  it("strips quotes, takes the first line and refuses an unusable answer", () => {
    assert.equal(usableTitle('"Fix the login bug"'), "Fix the login bug");
    assert.equal(usableTitle("Fix the login bug\nsecond line"), "Fix the login bug");
    assert.equal(usableTitle("   "), undefined);
    assert.equal(usableTitle("x".repeat(200)), undefined);
  });

  it("remembers a failed attempt so the next turn does not spend again", () => {
    const attempted = new Set<string>();
    recordTitleAttempt(attempted, "ses_a");
    assert.equal(attempted.has("ses_a"), true);
    // The set is bounded, like the other trackers in the webview.
    for (let i = 0; i < TITLE_ATTEMPTS_MAX + 50; i++) recordTitleAttempt(attempted, `ses_${i}`);
    assert.equal(attempted.size, TITLE_ATTEMPTS_MAX);
  });
});
