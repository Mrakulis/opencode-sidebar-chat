import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pruneDeltaAcc } from "../webview-src/lib/deltas";

/**
 * The streamed-text accumulator exists so a REST refetch cannot lose the start
 * of a message. It was only cleared on a session switch, so one long session
 * kept a second copy of every streamed block for the life of the window.
 */
describe("pruneDeltaAcc", () => {
  it("drops keys whose message is no longer in the transcript", () => {
    const acc = new Map([
      ["msg_1|text", "hello"],
      ["msg_1|reasoning", "thinking"],
      ["msg_2|text", "gone"],
    ]);
    pruneDeltaAcc(acc, ["msg_1"]);
    assert.deepEqual([...acc.keys()], ["msg_1|text", "msg_1|reasoning"]);
  });

  it("keeps everything when every message is still live", () => {
    const acc = new Map([["msg_1|text", "hello"]]);
    pruneDeltaAcc(acc, ["msg_1", "msg_2"]);
    assert.equal(acc.size, 1);
  });
});
