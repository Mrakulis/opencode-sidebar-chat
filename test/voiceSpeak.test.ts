import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { createApi } from "../src/apiAdapter";
import { VOICE_REPLY_LIMIT, lastAssistantText, speakableText } from "../src/voiceSpeak";

/**
 * A spoken request is answered in the timeline, and the live call is the one
 * place that answer is invisible. These are the rules for what gets read out:
 * the newest assistant text only, never reasoning or tool output, and never an
 * older answer when the newest turn produced no prose.
 */

const assistant = (...content: unknown[]) => ({ type: "assistant", content });
const text = (value: string) => ({ type: "text", text: value });

test("the newest assistant text is the reply", () => {
  const messages = [
    { type: "user", content: [text("earlier question")] },
    assistant(text("first answer")),
    { type: "user", content: [text("what did it do?")] },
    assistant({ type: "reasoning", text: "thinking" }, text("it ran the tests")),
  ];
  assert.equal(lastAssistantText(messages), "it ran the tests");
});

test("reasoning and tool parts are never spoken", () => {
  const messages = [
    assistant(
      { type: "reasoning", text: "private chain of thought" },
      { type: "tool", tool: "bash", input: { command: "rm -rf /" }, output: "ok" },
      text("Done."),
    ),
  ];
  assert.equal(lastAssistantText(messages), "Done.");
});

test("a tool-only turn has nothing to say and does not replay an older answer", () => {
  const messages = [
    assistant(text("an older answer")),
    assistant({ type: "tool", tool: "bash", output: "ok" }),
  ];
  assert.equal(lastAssistantText(messages), undefined);
});

test("several text parts are joined as spoken paragraphs", () => {
  const messages = [assistant(text("First part."), text("Second part."))];
  assert.equal(lastAssistantText(messages), "First part.\n\nSecond part.");
});

test("empty and malformed messages are skipped", () => {
  const messages = [
    assistant(text("real answer")),
    null,
    "nope",
    { type: "assistant" },
    assistant(text("   ")),
  ];
  assert.equal(lastAssistantText(messages), undefined, "the newest assistant message wins");
  assert.equal(lastAssistantText([]), undefined);
});

test("a long reply is cut at a word boundary and marked", () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`);
  const reply = words.join(" ");
  const spoken = speakableText(reply, 40);
  assert.equal(spoken.endsWith(" ..."), true);
  assert.equal(spoken.length <= 44, true, spoken);
  assert.equal(
    spoken
      .slice(0, -4)
      .split(" ")
      .every((word) => words.includes(word)),
    true,
    "the cut never lands mid-word",
  );
  assert.equal(speakableText("short"), "short");
  assert.equal(lastAssistantText([assistant(text(" padded "))]), "padded");
});

test("the default cap is applied through lastAssistantText", () => {
  const reply = "a ".repeat(VOICE_REPLY_LIMIT);
  const spoken = lastAssistantText([assistant(text(reply))]);
  assert.ok(spoken);
  assert.equal(spoken.length <= VOICE_REPLY_LIMIT + 4, true);
});

test("voice instructions reach the daemon with the session and the text", async () => {
  const calls: unknown[] = [];
  const client = {
    voice: {
      instructions: async (input: unknown) => {
        calls.push(input);
      },
    },
  };
  const api = createApi({ getClient: () => client as unknown as OpenCodeClient });
  await api.voiceInstructions("ses_1", "The tests passed.");
  assert.deepEqual(calls, [{ sessionID: "ses_1", instructions: "The tests passed." }]);
});
