import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildEditedFollowUp,
  inboxDelivery,
  isUserInboxItem,
  toFollowUpItem,
  toFollowUpItems,
  type FollowUpItem,
} from "../webview-src/lib/inbox";
import {
  createInboxReplacementID,
  firstQueuedFollowUp,
  inboxActionLabels,
  orderedQueuedFollowUps,
} from "../webview-src/lib/inboxEdit";

function item(overrides: Partial<FollowUpItem> = {}): FollowUpItem {
  return {
    id: "msg_original",
    type: "user",
    delivery: "queue",
    text: "display",
    modelText: "display",
    files: [],
    agents: [],
    skills: [],
    ...overrides,
  };
}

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

describe("toFollowUpItem", () => {
  it("normalizes the released inline attachment shape", () => {
    const parsed = toFollowUpItem({
      id: "msg_1",
      type: "user",
      delivery: "queue",
      time: { created: 123 },
      payload: {
        text: "model text",
        files: [
          {
            data: "YWJj",
            mime: "image/png",
            source: { type: "inline" },
            name: "image.png",
            description: "preview",
          },
        ],
        metadata: { displayText: "shown text" },
      },
    });
    assert.deepEqual(parsed, {
      id: "msg_1",
      type: "user",
      delivery: "queue",
      text: "shown text",
      modelText: "model text",
      files: [
        {
          uri: "data:image/png;base64,YWJj",
          name: "image.png",
          mime: "image/png",
          description: "preview",
        },
      ],
      agents: [],
      skills: [],
      metadata: { displayText: "shown text" },
      time: 123,
    });
  });

  it("normalizes URI attachments, mentions, agents, skills, and admission order", () => {
    const rows = [
      {
        id: "msg_2",
        type: "user",
        delivery: "steer",
        time: { created: 2 },
        payload: {
          text: "use @build and @review",
          files: [
            {
              data: "eA==",
              mime: "text/plain",
              source: { type: "uri", uri: "file:///repo/a.txt" },
              name: "a.txt",
              mention: { start: 5, end: 11, text: "@build" },
            },
          ],
          agents: [{ name: "build", mention: { start: 5, end: 11, text: "@build" } }],
          skills: [{ id: "review", mention: { start: 16, end: 23, text: "@review" } }],
        },
      },
      {
        id: "msg_1",
        type: "user",
        delivery: "queue",
        time: { created: 1 },
        payload: { text: "first" },
      },
      { id: "move_1", type: "move", delivery: "queue", payload: {} },
    ];
    const parsed = toFollowUpItems(rows);
    assert.deepEqual(
      parsed.map((row) => row.id),
      ["msg_2", "msg_1"],
    );
    assert.equal(parsed[0]?.files[0]?.uri, "file:///repo/a.txt");
    assert.equal(parsed[0]?.agents[0]?.name, "build");
    assert.equal(parsed[0]?.skills[0]?.id, "review");
  });

  it("rejects a user row without an id", () => {
    assert.equal(toFollowUpItem({ type: "user", payload: { text: "hi" } }), undefined);
  });
});

describe("buildEditedFollowUp", () => {
  it("preserves hidden notes, metadata, files, and still-present mentions", () => {
    const original = item({
      text: "check @build",
      modelText: "check @build\n\nReview comment instructions",
      files: [
        {
          uri: "data:text/plain;base64,YQ==",
          name: "a.txt",
          mention: { start: 6, end: 12, text: "@build" },
        },
      ],
      agents: [{ name: "build", mention: { start: 6, end: 12, text: "@build" } }],
      skills: [{ id: "review", mention: { start: 6, end: 12, text: "@build" } }],
      metadata: { displayText: "check @build", comments: [{ path: "a.ts" }] },
    });
    const edited = buildEditedFollowUp(original, "check @build now", original.files);
    assert.equal(edited.text, "check @build now\n\nReview comment instructions");
    assert.deepEqual(edited.metadata, {
      displayText: "check @build now",
      comments: [{ path: "a.ts" }],
    });
    assert.deepEqual(edited.agents[0]?.mention, { start: 6, end: 12, text: "@build" });
    assert.deepEqual(edited.skills[0]?.mention, { start: 6, end: 12, text: "@build" });
  });

  it("removes structured mentions that no longer exist in edited text", () => {
    const original = item({
      text: "run @build",
      modelText: "run @build",
      agents: [{ name: "build", mention: { start: 4, end: 10, text: "@build" } }],
      skills: [{ id: "review", mention: { start: 4, end: 10, text: "@build" } }],
    });
    const edited = buildEditedFollowUp(original, "run tests", []);
    assert.deepEqual(edited.agents, []);
    assert.deepEqual(edited.skills, []);
    assert.equal(edited.text, "run tests");
  });
});

describe("inbox edit helpers", () => {
  it("mints valid, unique msg_ identifiers", () => {
    const first = createInboxReplacementID();
    const second = createInboxReplacementID();
    assert.match(first, /^msg_[0-9A-Za-z]{26}$/);
    assert.match(second, /^msg_[0-9A-Za-z]{26}$/);
    assert.notEqual(first, second);
  });

  it("selects and orders queued rows, not pending steers", () => {
    const steer = item({ id: "steer", delivery: "steer", time: 1 });
    const second = item({ id: "second", delivery: "queue", time: 2 });
    const first = item({ id: "first", delivery: "queue", time: 1 });
    assert.equal(firstQueuedFollowUp([steer, second, first]), first);
    assert.deepEqual(
      orderedQueuedFollowUps([steer, second, first]).map((row) => row.id),
      ["first", "second"],
    );
  });

  it("uses contextual drawer actions", () => {
    assert.deepEqual(inboxActionLabels(item(), true, true), {
      primary: "Steer",
      secondary: "Remove",
    });
    assert.deepEqual(inboxActionLabels(item(), false, true), {
      primary: "Send next",
      secondary: "Remove",
    });
    assert.deepEqual(inboxActionLabels(item(), false, false), {
      primary: "Send now",
      secondary: "Remove",
    });
    assert.deepEqual(inboxActionLabels(item({ delivery: "steer" }), true, false), {
      primary: "Move to queue",
      secondary: "Remove",
    });
  });
});
