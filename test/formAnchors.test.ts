import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  captureFormAnchor,
  isDurableMessageID,
  nextAnchorRung,
  placeResolvedForm,
  resolveFormAnchor,
} from "../webview-src/lib/formAnchors";

const live = (...ids: string[]): Set<string> => new Set(ids);

describe("captureFormAnchor", () => {
  it("keeps the first message when the feed grows before submission", () => {
    const anchors = new Map<string, string[]>();

    captureFormAnchor(anchors, "form-1", "message-1", live("message-1"));
    captureFormAnchor(anchors, "form-1", "message-2", live("message-1", "message-2"));

    assert.deepEqual(anchors.get("form-1"), ["message-1"]);
  });

  it("waits for the first available message when the form appears early", () => {
    const anchors = new Map<string, string[]>();

    captureFormAnchor(anchors, "form-1", undefined, live());
    assert.equal(anchors.has("form-1"), false);

    captureFormAnchor(anchors, "form-1", "message-1", live("message-1"));
    assert.deepEqual(anchors.get("form-1"), ["message-1"]);
  });

  it("tracks multiple forms independently", () => {
    const anchors = new Map<string, string[]>();
    const ids = live("message-1", "message-2", "message-3");

    captureFormAnchor(anchors, "form-1", "message-1", ids);
    captureFormAnchor(anchors, "form-2", "message-2", ids);
    captureFormAnchor(anchors, "form-1", "message-3", ids);

    assert.deepEqual(anchors.get("form-1"), ["message-1"]);
    assert.deepEqual(anchors.get("form-2"), ["message-2"]);
  });

  it("never anchors on the optimistic prompt bubble", () => {
    const anchors = new Map<string, string[]>();
    // The bubble IS in the feed when the form arrives, and the first
    // `messages.list` refetch replaces it with the server id. Anchoring here
    // is what pinned the answered card to the bottom of the feed.
    const optimistic = live("pending-1700000000000");

    captureFormAnchor(anchors, "form-1", "pending-1700000000000", optimistic);
    assert.equal(anchors.has("form-1"), false);

    // The next render, after the refetch mints the real id, captures it.
    captureFormAnchor(anchors, "form-1", "msg_1", live("msg_1"));
    assert.deepEqual(anchors.get("form-1"), ["msg_1"]);
  });

  it("skips an id that is not in the transcript", () => {
    const anchors = new Map<string, string[]>();

    captureFormAnchor(anchors, "form-1", "msg_gone", live("msg_1"));

    assert.equal(anchors.has("form-1"), false);
  });
});

describe("isDurableMessageID", () => {
  it("rejects missing, empty and optimistic ids", () => {
    assert.equal(isDurableMessageID(undefined), false);
    assert.equal(isDurableMessageID(""), false);
    assert.equal(isDurableMessageID("pending-1700000000000"), false);
  });

  it("accepts a server id", () => {
    assert.equal(isDurableMessageID("msg_1"), true);
  });
});

describe("resolveFormAnchor", () => {
  it("returns the first candidate still in the transcript", () => {
    assert.equal(resolveFormAnchor(["msg_1", "msg_2"], live("msg_1", "msg_2")), "msg_1");
  });

  it("falls through to a later candidate when the first one left", () => {
    // Revert, fork or a pruned history dropped the anchor; the card must land
    // near the question instead of jumping to the trailing stack.
    assert.equal(resolveFormAnchor(["msg_gone", "msg_2"], live("msg_1", "msg_2")), "msg_2");
  });

  it("ignores an optimistic candidate even if it is somehow present", () => {
    assert.equal(resolveFormAnchor(["pending-1", "msg_2"], live("pending-1", "msg_2")), "msg_2");
  });

  it("reports no home when every candidate is gone", () => {
    assert.equal(resolveFormAnchor(["msg_gone"], live("msg_1")), undefined);
    assert.equal(resolveFormAnchor([], live("msg_1")), undefined);
    assert.equal(resolveFormAnchor(undefined, live("msg_1")), undefined);
  });
});

describe("nextAnchorRung", () => {
  it("prefers the newest user message so the card lands in its own turn", () => {
    // A turn starts at a user message (Feed groups on them), so anchoring to
    // one is anchoring to the turn that asked.
    assert.equal(
      nextAnchorRung([], ["msg_u1", "msg_u2"], ["msg_u1", "msg_a1", "msg_u2"]),
      "msg_u2",
    );
  });

  it("falls back to the newest message when no user message is present", () => {
    assert.equal(nextAnchorRung([], [], ["msg_a1", "msg_a2"]), "msg_a2");
  });

  it("never re-derives a rung the ladder already holds", () => {
    // This is what stops the card drifting: the caller appends the rung once
    // and then resolves, so a moving transcript cannot pull it down.
    assert.equal(nextAnchorRung(["msg_a2"], [], ["msg_a1", "msg_a2", "msg_a3"]), "msg_a3");
  });

  it("steps back an earlier turn rather than the bottom of the transcript", () => {
    // The newest user message is already a rung (now dead), so the next one
    // back keeps the card inside a real turn instead of dropping it under the
    // newest assistant message.
    assert.equal(
      nextAnchorRung(["msg_u2"], ["msg_u1", "msg_u2"], ["msg_u1", "msg_u2", "msg_a9"]),
      "msg_u1",
    );
  });

  it("reports no rung when every candidate is already a rung", () => {
    assert.equal(nextAnchorRung(["msg_u1", "msg_a1"], ["msg_u1"], ["msg_u1", "msg_a1"]), undefined);
  });

  it("reports no rung for an empty transcript (the card stays in the trailing stack)", () => {
    // Unreachable in practice - a resolved form implies a turn produced
    // messages - but the caller must degrade to the trailing stack, not crash.
    assert.equal(nextAnchorRung([], [], []), undefined);
    assert.equal(nextAnchorRung(["msg_gone"], [], []), undefined);
  });
});

describe("placeResolvedForm", () => {
  it("keeps a live stored anchor and never touches the repair ladder", () => {
    const anchors = new Map<string, string[]>();

    const at = placeResolvedForm(anchors, "form-1", ["msg_a1"], ["msg_u1"], ["msg_u1", "msg_a1"]);

    assert.equal(at, "msg_a1");
    assert.equal(anchors.has("form-1"), false, "a healthy card must not be written to");
  });

  it("repairs an empty stored ladder instead of leaving the card unpinned", () => {
    // The regression: submitted while the transcript tail was still the
    // optimistic `pending-` bubble, so `stored` came out empty and every later
    // render resolved to undefined - the trailing stack, pinned under the feed.
    const anchors = new Map<string, string[]>();

    const at = placeResolvedForm(anchors, "form-1", [], ["msg_u1"], ["msg_u1", "msg_a1"]);

    assert.equal(at, "msg_u1");
    assert.deepEqual(anchors.get("form-1"), ["msg_u1"]);
  });

  it("does not drift when the conversation keeps growing", () => {
    // Repair once, then freeze: the second render sees a live rung and returns
    // it unchanged even though three newer messages arrived.
    const anchors = new Map<string, string[]>();
    placeResolvedForm(anchors, "form-1", [], ["msg_u1"], ["msg_u1", "msg_a1"]);

    const at = placeResolvedForm(
      anchors,
      "form-1",
      [],
      ["msg_u1", "msg_u2"],
      ["msg_u1", "msg_a1", "msg_u2", "msg_a2", "msg_a3"],
    );

    assert.equal(at, "msg_u1", "the card must not slide down with the transcript");
  });

  it("steps back up to a stored rung that only appears later", () => {
    // The server had not minted the real message id at submit time; once it
    // does, the higher-fidelity stored rung wins because it is walked first.
    const anchors = new Map<string, string[]>();
    const first = placeResolvedForm(anchors, "form-1", [], ["msg_u1"], ["msg_u1"]);
    assert.equal(first, "msg_u1");

    const later = placeResolvedForm(
      anchors,
      "form-1",
      ["msg_a1"],
      ["msg_u1"],
      ["msg_u1", "msg_a1"],
    );

    assert.equal(later, "msg_a1");
  });

  it("re-repairs after a repaired rung also leaves the transcript", () => {
    // A revert or fork can drop the derived rung too; the card must find a new
    // home instead of going back to the trailing stack.
    const anchors = new Map<string, string[]>();
    placeResolvedForm(anchors, "form-1", [], ["msg_u1"], ["msg_u1", "msg_a1"]);

    const at = placeResolvedForm(anchors, "form-1", [], ["msg_u9"], ["msg_u9", "msg_a9"]);

    assert.equal(at, "msg_u9");
  });

  it("degrades to the trailing stack (undefined) when nothing durable is present", () => {
    const anchors = new Map<string, string[]>();

    assert.equal(placeResolvedForm(anchors, "form-1", [], [], []), undefined);
    assert.equal(anchors.has("form-1"), false);
  });

  it("keeps repaired cards independent", () => {
    const anchors = new Map<string, string[]>();

    const one = placeResolvedForm(anchors, "form-1", [], ["msg_u1"], ["msg_u1"]);
    const two = placeResolvedForm(
      anchors,
      "form-2",
      [],
      ["msg_u1", "msg_u2"],
      ["msg_u1", "msg_u2"],
    );

    assert.equal(one, "msg_u1");
    assert.equal(two, "msg_u2");
    assert.deepEqual(anchors.get("form-1"), ["msg_u1"]);
    assert.deepEqual(anchors.get("form-2"), ["msg_u2"]);
  });
});
