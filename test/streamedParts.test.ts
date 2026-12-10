import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lastLocalText, streamedPartText } from "../webview-src/lib/deltas";

/**
 * Guards the streamed-text overlay, which is the rule behind the "thinking shows
 * fragments and then disappears" report.
 *
 * MEASURED live (scripts/reasoning-stream-probe.mjs, CLI 2.0.11): while
 * reasoning streams, `message.list` reports the reasoning part with
 * `text: ""` for seconds while `session.reasoning.delta` carries the real text,
 * and both delta kinds carry `ordinal: 0`. The first turn after a user message
 * has no local message yet, so the overlay must work from the accumulator alone.
 */

const localWith = (kind: string, text: string) => ({
  content: [{ type: kind, text }],
});

describe("lastLocalText", () => {
  it("is empty when there is no local copy at all (fresh assistant message)", () => {
    assert.equal(lastLocalText(undefined, "reasoning"), "");
    assert.equal(lastLocalText({ content: [] }, "reasoning"), "");
  });

  it("reads the LAST part of that kind", () => {
    const local = {
      content: [
        { type: "reasoning", text: "first" },
        { type: "text", text: "answer" },
        { type: "reasoning", text: "second" },
      ],
    };
    assert.equal(lastLocalText(local, "reasoning"), "second");
    assert.equal(lastLocalText(local, "text"), "answer");
  });
});

describe("streamedPartText", () => {
  it("supplies the accumulated text when the snapshot part is still empty", () => {
    // The exact live shape: part present, text "", no local copy yet.
    assert.equal(streamedPartText("reasoning", "", undefined, "The user asks…"), "The user asks…");
  });

  it("supplies it from the accumulator even when a local copy exists but is empty", () => {
    assert.equal(
      streamedPartText("reasoning", "", localWith("reasoning", ""), "The user asks…"),
      "The user asks…",
    );
  });

  it("keeps the longer local text when there is no accumulator entry", () => {
    assert.equal(
      streamedPartText("reasoning", "", localWith("reasoning", "local so far"), undefined),
      "local so far",
    );
  });

  it("prefers the accumulator when it is further along than the local copy", () => {
    assert.equal(
      streamedPartText("text", "par", localWith("text", "partial"), "partial and more"),
      "partial and more",
    );
  });

  it("lets the snapshot win when the stream diverged (revert or compaction)", () => {
    // Server rewrote the text: our stream is not an extension of it, so it must
    // not resurrect the old content.
    assert.equal(
      streamedPartText(
        "text",
        "rewritten by the server",
        localWith("text", "old stream"),
        "old stream",
      ),
      undefined,
    );
  });

  it("has nothing to overlay when both the snapshot and the accumulator are empty", () => {
    assert.equal(streamedPartText("reasoning", "", undefined, undefined), undefined);
    assert.equal(streamedPartText("reasoning", "", undefined, ""), undefined);
  });

  it("never shrinks a part the snapshot already has in full", () => {
    assert.equal(
      streamedPartText("reasoning", "complete", localWith("reasoning", "complete"), "complete"),
      undefined,
    );
  });
});
