import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldNotifyMobileRelease } from "../src/protocol";

describe("shouldNotifyMobileRelease", () => {
  it("fires only when live, opted in, and not yet notified", () => {
    assert.equal(shouldNotifyMobileRelease({ remind: true, notified: false, appLive: true }), true);
  });
  it("stays quiet when not live", () => {
    assert.equal(
      shouldNotifyMobileRelease({ remind: true, notified: false, appLive: false }),
      false,
    );
  });
  it("stays quiet when opted out", () => {
    assert.equal(
      shouldNotifyMobileRelease({ remind: false, notified: false, appLive: true }),
      false,
    );
  });
  it("fires only once", () => {
    assert.equal(shouldNotifyMobileRelease({ remind: true, notified: true, appLive: true }), false);
  });
});
