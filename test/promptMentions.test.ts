import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAgentMentions, parseSkillMentions } from "../src/promptMentions";

describe("parseAgentMentions", () => {
  it("keeps valid names and optional mention ranges", () => {
    assert.deepEqual(
      parseAgentMentions([
        { name: "build", mention: { start: 0, end: 6, text: "@build" } },
        { name: "plan" },
      ]),
      [
        { name: "build", mention: { start: 0, end: 6, text: "@build" } },
        { name: "plan" },
      ],
    );
  });

  it("drops entries with missing names or malformed mention ranges", () => {
    assert.deepEqual(
      parseAgentMentions([
        { name: "" },
        { name: 3 },
        null,
        { name: "build", mention: { start: Number.NaN, end: 2, text: "@b" } },
        { name: "plan", mention: { start: 0, end: 4, text: 7 } },
        { name: "debug", mention: { start: 0, end: 6, text: "@debug" } },
      ]),
      [
        { name: "build" },
        { name: "plan" },
        { name: "debug", mention: { start: 0, end: 6, text: "@debug" } },
      ],
    );
  });

  it("returns an empty list for non-arrays", () => {
    assert.deepEqual(parseAgentMentions(undefined), []);
    assert.deepEqual(parseAgentMentions("build"), []);
    assert.deepEqual(parseAgentMentions({ name: "build" }), []);
  });
});

describe("parseSkillMentions", () => {
  it("keeps valid ids and mention ranges", () => {
    assert.deepEqual(
      parseSkillMentions([
        { id: "testgen", mention: { start: 2, end: 10, text: "@testgen" } },
        { id: "lint" },
      ]),
      [{ id: "testgen", mention: { start: 2, end: 10, text: "@testgen" } }, { id: "lint" }],
    );
  });

  it("drops malformed skills and keeps at most 64 entries", () => {
    assert.deepEqual(parseSkillMentions([{ id: " " }, { id: 1 }, { id: "ok" }]), [{ id: "ok" }]);
    const many = Array.from({ length: 80 }, (_, i) => ({ id: `skill-${i}` }));
    assert.equal(parseSkillMentions(many).length, 64);
  });
});
