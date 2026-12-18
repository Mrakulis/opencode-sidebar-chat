import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KNOWN_NON_CHAT_MODEL_TYPES, isChatModel } from "../src/modelTypes";

describe("isChatModel", () => {
  it("excludes every known non-chat model type", () => {
    for (const type of [
      "decision",
      "image",
      "video",
      "realtime",
      "embedding",
      "transcription",
      "speech",
    ]) {
      assert.equal(KNOWN_NON_CHAT_MODEL_TYPES.has(type), true, type);
      assert.equal(isChatModel({ type }), false, type);
    }
  });

  it("keeps chat, absent and unknown future types visible", () => {
    assert.equal(isChatModel({ type: "chat" }), true);
    assert.equal(isChatModel({}), true);
    assert.equal(isChatModel({ type: "future-kind" }), true);
  });
});
