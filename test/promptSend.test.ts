import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPromptSendInput } from "../src/promptSend";

describe("buildPromptSendInput", () => {
  it("forwards valid agents, skills, files and delivery", () => {
    const mention = { start: 0, end: 6, text: "@build" };
    assert.deepEqual(
      buildPromptSendInput({
        sessionID: "ses_1",
        text: "@build fix this",
        agents: [{ name: "build", mention }, { name: "" }],
        skills: [{ id: "testgen", mention: { start: 8, end: 16, text: "@testgen" } }],
        files: [
          {
            uri: "file:///tmp/a.png",
            name: "a.png",
            description: "shot",
            mention: { start: 20, end: 26, text: "@a.png" },
            preview: "dropped",
          },
        ],
        delivery: "queue",
        extra: "ignored",
      }),
      {
        sessionID: "ses_1",
        text: "@build fix this",
        agents: [{ name: "build", mention }],
        skills: [{ id: "testgen", mention: { start: 8, end: 16, text: "@testgen" } }],
        files: [
          {
            uri: "file:///tmp/a.png",
            name: "a.png",
            description: "shot",
            mention: { start: 20, end: 26, text: "@a.png" },
          },
        ],
        delivery: "queue",
      },
    );
  });

  it("omits empty mentions and rejects empty prompts", () => {
    assert.deepEqual(buildPromptSendInput({ sessionID: "s", text: "hello" }), {
      sessionID: "s",
      text: "hello",
    });
    assert.throws(() => buildPromptSendInput({ sessionID: "s", text: "" }), /text|files/i);
    assert.throws(() => buildPromptSendInput({ text: "hi" }), /session/i);
  });
});
