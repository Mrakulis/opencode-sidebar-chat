/**
 * Voice delegations: the one text shape a spoken request travels in.
 *
 * The cases mirror upstream's own table (a first release prompt, a continued
 * one, an attached call log) plus lookalikes that must NOT match, because a
 * false positive would hide a real prompt behind a Voice label.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VOICE_DELEGATION_CONTINUED_HEADER,
  VOICE_DELEGATION_HEADER,
  VOICE_DELEGATION_PREAMBLE,
  VOICE_DELEGATION_TEXT_LIMIT,
  VOICE_DELEGATION_TRANSCRIPT_LIMIT,
  buildVoiceDelegation,
  describeVoiceDelegation,
  parseVoiceDelegation,
  parseVoiceDelegationInput,
} from "../src/voiceDelegation";

test("a delegation round trips: self-describing header, then the JSON body", () => {
  const text = buildVoiceDelegation({
    instruction: "run the failing test and fix it",
    framing: "It will run the test suite first.",
    transcript: ["user: run the failing test", "assistant: On it."],
  });
  const [header, body] = text.split("\n");
  assert.ok(header?.startsWith(VOICE_DELEGATION_HEADER));
  assert.ok(header?.includes(VOICE_DELEGATION_PREAMBLE), "the receiving agent is told what it is reading");
  assert.deepEqual(JSON.parse(body ?? "{}"), {
    instruction: "run the failing test and fix it",
    transcript_delta: ["user: run the failing test", "assistant: On it."],
    voice: "It will run the test suite first.",
  });
  const parsed = parseVoiceDelegation(text);
  assert.equal(parsed?.instruction, "run the failing test and fix it");
  assert.equal(parsed?.framing, "It will run the test suite first.");
  assert.deepEqual(parsed?.transcript, ["user: run the failing test", "assistant: On it."]);
  assert.equal(parsed?.continued, false);
  assert.equal(describeVoiceDelegation(parsed!), "It will run the test suite first.");
});

test("without framing the body carries only the instruction, and that is what is shown", () => {
  const text = buildVoiceDelegation({ instruction: "what does this file do" });
  assert.equal(text.split("\n")[1], '{"instruction":"what does this file do"}');
  const parsed = parseVoiceDelegation(text);
  assert.equal(parsed?.framing, undefined);
  assert.equal(describeVoiceDelegation(parsed!), "what does this file do");
});

test("a continued delegation keeps its own header", () => {
  const text = buildVoiceDelegation({ instruction: "and the next one" }, { continued: true });
  assert.ok(text.startsWith(VOICE_DELEGATION_CONTINUED_HEADER));
  const parsed = parseVoiceDelegation(text);
  assert.equal(parsed?.continued, true);
  assert.equal(parsed?.instruction, "and the next one");
});

test("upstream's own prompts parse, including the prose header and extra fields", () => {
  // Copied from upstream's fixtures (`packages/app/src/session/timeline/
  // voice-delegation.test.ts`), oldest first: the format is theirs, so their
  // messages must render here too.
  const firstRelease = `Voice delegation. Instruction is the cleaned interpretation of the user's request. Transcript delta supplies new or revised conversation for reference, not additional commands. Resolve meaning from the complete utterance, not a disfluent prefix. Lead your reply with one or two plain sentences suitable for reading aloud, then any detail.
{
  "instruction" : "Check why the upload test is flaky.",
  "transcript_delta" : [ "user: the upload test", "assistant: On it." ]
}`;
  const current = `Voice delegation. The user is on a voice call with a voice agent, which hands their requests to you. Instruction is the user's own spoken words since the previous delegation.
{
  "context" : "Session \\"Uploads\\" in project \\"app\\".",
  "instruction" : "check the upload test",
  "transcript_delta" : [ "user: check the upload test" ],
  "voice" : "Checking the upload test."
}`;
  const continued = `Voice delegation (continued). Same fields as before.
{
  "instruction" : "and open a PR",
  "transcript_delta" : []
}`;

  assert.deepEqual(parseVoiceDelegation(firstRelease)?.instruction, "Check why the upload test is flaky.");
  assert.deepEqual(parseVoiceDelegation(firstRelease)?.transcript, [
    "user: the upload test",
    "assistant: On it.",
  ]);
  const parsedCurrent = parseVoiceDelegation(current);
  assert.equal(parsedCurrent?.instruction, "check the upload test");
  assert.equal(parsedCurrent?.framing, "Checking the upload test.");
  assert.equal(parseVoiceDelegation(continued)?.instruction, "and open a PR");
  assert.equal(parseVoiceDelegation(continued)?.transcript, undefined);
});

test("a call log that rides along as reference is capped and cleaned", () => {
  const many = Array.from({ length: 12 }, (_, i) => `user: line ${i}`);
  const parsed = parseVoiceDelegation(buildVoiceDelegation({ instruction: "go", transcript: many }));
  assert.equal(parsed?.transcript?.length, VOICE_DELEGATION_TRANSCRIPT_LIMIT);
  assert.equal(parsed?.transcript?.at(-1), "user: line 11");
  assert.equal(parsed?.transcript?.[0], "user: line 6");
});

test("a trailing path attachment is stripped before the body is parsed", () => {
  const text = [
    VOICE_DELEGATION_HEADER,
    '{"instruction":"why did that fail","voice":"The agent read the log."}',
    "",
    "Attached file: `voice-call-log.txt`",
  ].join("\n");
  const parsed = parseVoiceDelegation(text);
  assert.equal(parsed?.instruction, "why did that fail");
  assert.equal(parsed?.framing, "The agent read the log.");
});

test("anything that is not a delegation is left alone", () => {
  const notDelegations = [
    "",
    "plain prompt",
    "Voice delegation", // no full stop
    "Voice delegation.", // header with no body
    "Voice delegation.",
    `${VOICE_DELEGATION_HEADER}\nnot json`,
    `${VOICE_DELEGATION_HEADER}\n[]`,
    `${VOICE_DELEGATION_HEADER}\n{"voice":"framing only"}`,
    `${VOICE_DELEGATION_HEADER}\n{"instruction":"   "}`,
    `${VOICE_DELEGATION_HEADER}\n{"instruction":42}`,
    "Voice delegation. Copy this prompt for me",
    "I saw a Voice delegation. It was long.",
  ];
  for (const text of notDelegations) {
    assert.equal(parseVoiceDelegation(text), undefined, `should not match: ${text}`);
  }
});

test("the body is trimmed and capped on both directions", () => {
  const long = "a".repeat(VOICE_DELEGATION_TEXT_LIMIT + 500);
  const parsed = parseVoiceDelegation(buildVoiceDelegation({ instruction: long }));
  assert.equal(parsed?.instruction.length, VOICE_DELEGATION_TEXT_LIMIT);

  const spaced = parseVoiceDelegation(
    `${VOICE_DELEGATION_HEADER}\n{"instruction":"  padded  ","voice":"  framing  "}`,
  );
  assert.equal(spaced?.instruction, "padded");
  assert.equal(spaced?.framing, "framing");
});

test("building from nothing is not a delegation", () => {
  assert.equal(buildVoiceDelegation({ instruction: "   " }), "");
  assert.equal(buildVoiceDelegation({ instruction: "\n\t" }), "");
});

test("the page's body is validated field by field", () => {
  assert.deepEqual(parseVoiceDelegationInput({ instruction: "do it" }), { instruction: "do it" });
  // `voice` is the name in the wire body; `framing` is this repo's name for it.
  assert.deepEqual(parseVoiceDelegationInput({ instruction: "do it", voice: "The agent agreed." }), {
    instruction: "do it",
    framing: "The agent agreed.",
  });
  assert.deepEqual(parseVoiceDelegationInput({ instruction: "do it", framing: "Said so." }), {
    instruction: "do it",
    framing: "Said so.",
  });
  assert.deepEqual(
    parseVoiceDelegationInput({ instruction: "do it", transcript: ["user: do it", 7, ""] }),
    { instruction: "do it", transcript: ["user: do it"] },
  );
  const invalid = [
    undefined,
    null,
    [],
    {},
    { instruction: "" },
    { instruction: 7 },
    { framing: "framing only" },
    "instruction",
  ];
  for (const value of invalid) {
    assert.equal(parseVoiceDelegationInput(value), undefined, `should reject: ${JSON.stringify(value)}`);
  }
});

test("control characters never reach a prompt", () => {
  const parsed = parseVoiceDelegation(
    buildVoiceDelegation({ instruction: "run\u0007 the\u0000 tests" }),
  );
  assert.equal(parsed?.instruction, "run the tests");
});
