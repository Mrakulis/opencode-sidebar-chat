import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createApi } from "../src/apiAdapter";
import type { OpenCodeClient } from "@opencode/client";
import type { InboxReplaceInput } from "../src/protocol";

type Row = Record<string, unknown>;

const input: InboxReplaceInput = {
  sessionID: "ses_1",
  originalID: "msg_original",
  replacementID: "msg_replacement",
  text: "edited",
  files: [],
  delivery: "queue",
};

function userRow(id: string, delivery: "steer" | "queue" = "queue", text = id): Row {
  return {
    id,
    sessionID: input.sessionID,
    type: "user",
    delivery,
    time: { created: 1 },
    payload: { text },
  };
}

function harness(options: {
  initial?: Row[];
  failPrompt?: boolean;
  failOriginalCancel?: boolean;
  failReplacementCancel?: boolean;
  deliverOriginalOnCancelFailure?: boolean;
  failSteer?: boolean;
}) {
  const rows = [...(options.initial ?? [userRow(input.originalID)])];
  const messages: Row[] = [];
  const calls: string[] = [];
  const attachments: Row[] = [];
  const client = {
    session: {
      prompt: async (value: Row) => {
        calls.push(`prompt:${String(value.delivery)}:${String(value.resume)}`);
        if (Array.isArray(value.files)) attachments.push(...(value.files as Row[]));
        if (options.failPrompt) throw new Error("prompt failed");
        if (!rows.some((row) => row.id === value.id))
          rows.push(userRow(String(value.id), "queue", String(value.text)));
        return { data: userRow(String(value.id), "queue", String(value.text)) };
      },
      inbox: {
        list: async () => rows.map((row) => ({ ...row })),
        cancel: async (value: Row) => {
          calls.push(`cancel:${String(value.inboxID)}`);
          const id = String(value.inboxID);
          if (id === input.originalID && options.failOriginalCancel) {
            if (options.deliverOriginalOnCancelFailure) {
              const index = rows.findIndex((row) => row.id === id);
              if (index >= 0) rows.splice(index, 1);
              messages.push({ id, type: "user", text: "original delivered" });
            }
            throw new Error("original cancel failed");
          }
          if (id === input.replacementID && options.failReplacementCancel)
            throw new Error("replacement cancel failed");
          const index = rows.findIndex((row) => row.id === id);
          if (index >= 0) rows.splice(index, 1);
        },
        update: async (value: Row) => {
          calls.push(`update:${String(value.inboxID)}:${String(value.delivery)}`);
          if (options.failSteer) throw new Error("steer failed");
          const row = rows.find((entry) => entry.id === value.inboxID);
          if (row) row.delivery = value.delivery;
        },
      },
    },
    message: {
      list: async () => messages.map((row) => ({ ...row })),
    },
  } as unknown as OpenCodeClient;
  return { api: createApi({ getClient: () => client }), rows, messages, calls, attachments };
}

describe("inboxReplace", () => {
  it("admits a parked replacement before cancelling the original", async () => {
    const h = harness({});
    const result = await h.api.inboxReplace(input);
    assert.deepEqual(result, {
      ok: true,
      replacementID: input.replacementID,
      delivery: "queue",
    });
    assert.deepEqual(h.calls, ["prompt:queue:false", `cancel:${input.originalID}`]);
    assert.deepEqual(
      h.rows.map((row) => row.id),
      [input.replacementID],
    );
  });

  it("strips display-only mime data from the prompt attachment payload", async () => {
    const h = harness({});
    await h.api.inboxReplace({
      ...input,
      files: [{ uri: "file:///repo/a.txt", name: "a.txt", mime: "text/plain" }],
    });
    assert.deepEqual(h.attachments, [{ uri: "file:///repo/a.txt", name: "a.txt" }]);
  });

  it("keeps the original and admits nothing when replacement admission fails", async () => {
    const h = harness({ failPrompt: true });
    await assert.rejects(() => h.api.inboxReplace(input), /prompt failed/);
    assert.deepEqual(
      h.rows.map((row) => row.id),
      [input.originalID],
    );
    assert.deepEqual(h.calls, ["prompt:queue:false"]);
  });

  it("rolls back the replacement when cancelling the original fails", async () => {
    const h = harness({ failOriginalCancel: true });
    await assert.rejects(() => h.api.inboxReplace(input), /original cancel failed/);
    assert.deepEqual(
      h.rows.map((row) => row.id),
      [input.originalID],
    );
    assert.deepEqual(h.calls, [
      "prompt:queue:false",
      `cancel:${input.originalID}`,
      `cancel:${input.replacementID}`,
    ]);
  });

  it("reports both ids when rollback itself is uncertain", async () => {
    const h = harness({ failOriginalCancel: true, failReplacementCancel: true });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "rollback-uncertain");
      assert.match(result.message, new RegExp(input.originalID));
      assert.match(result.message, new RegExp(input.replacementID));
    }
  });

  it("removes the replacement and keeps the edit when the original wins the delivery race", async () => {
    const h = harness({
      failOriginalCancel: true,
      deliverOriginalOnCancelFailure: true,
    });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "original-missing");
    assert.deepEqual(h.rows, []);
    assert.deepEqual(h.calls, [
      "prompt:queue:false",
      `cancel:${input.originalID}`,
      `cancel:${input.replacementID}`,
    ]);
  });

  it("promotes to steer only after the original is cancelled", async () => {
    const h = harness({ initial: [userRow(input.originalID, "steer")] });
    const result = await h.api.inboxReplace({ ...input, delivery: "steer" });
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls, [
      "prompt:queue:false",
      `cancel:${input.originalID}`,
      `update:${input.replacementID}:steer`,
    ]);
    assert.equal(h.rows[0]?.delivery, "steer");
  });

  it("does not mutate the inbox when the original is already missing", async () => {
    const h = harness({ initial: [] });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "original-missing");
    assert.deepEqual(h.calls, []);
  });

  it("does not cancel the original when the same replacement id is already pending", async () => {
    const h = harness({
      initial: [userRow(input.originalID), userRow(input.replacementID)],
    });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "rollback-uncertain");
    assert.deepEqual(
      h.rows.map((row) => row.id),
      [input.originalID, input.replacementID],
    );
    assert.deepEqual(h.calls, []);
  });

  it("reconciles an exact retry after the transaction already committed", async () => {
    const h = harness({ initial: [userRow(input.replacementID)] });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls, []);
  });

  it("reconciles a committed edit from message history when both inbox ids are gone", async () => {
    const h = harness({ initial: [] });
    h.messages.push({ id: input.replacementID, type: "user", text: "edited" });
    const result = await h.api.inboxReplace(input);
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls, []);
  });

  it("finishes the steer step when the original is gone and replacement is parked", async () => {
    const h = harness({ initial: [userRow(input.replacementID)] });
    const result = await h.api.inboxReplace({ ...input, delivery: "steer" });
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls, [`update:${input.replacementID}:steer`]);
    assert.equal(h.rows[0]?.delivery, "steer");
  });
});
