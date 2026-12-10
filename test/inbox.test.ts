import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inboxDelivery, isUserInboxItem } from "../webview-src/lib/inbox";

describe("inboxDelivery", () => {
  it("keeps steer and queue distinct, with queue as the safe fallback", () => {
    assert.equal(inboxDelivery("steer"), "steer");
    assert.equal(inboxDelivery("queue"), "queue");
    assert.equal(inboxDelivery("unexpected"), "queue");
    assert.equal(inboxDelivery(undefined), "queue");
  });
});

describe("isUserInboxItem", () => {
  it("accepts user items", () => {
    assert.equal(isUserInboxItem({ type: "user", payload: { text: "hi" } }), true);
  });

  it("treats a missing/null type as a user item (older servers)", () => {
    assert.equal(isUserInboxItem({ payload: { text: "hi" } }), true);
    assert.equal(isUserInboxItem({ type: null }), true);
  });

  it("rejects server-internal item types", () => {
    for (const type of ["synthetic", "compaction", "move"]) {
      assert.equal(isUserInboxItem({ type }), false, type);
    }
  });

  it("rejects malformed rows", () => {
    for (const bad of [null, undefined, 42, "user", true, []]) {
      assert.equal(isUserInboxItem(bad), false, JSON.stringify(bad));
    }
  });
});
