import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WireFormField } from "../src/protocol";
import {
  buildAnswerPayload,
  initialAnswers,
  isVisible,
  missingRequired,
} from "../webview-src/lib/forms";

const text = (over: Partial<WireFormField> = {}): WireFormField => ({
  key: "k",
  type: "string",
  ...over,
});
const multi = (over: Partial<WireFormField> = {}): WireFormField => ({
  key: "m",
  type: "multiselect",
  options: [
    { label: "A", value: "a" },
    { label: "B", value: "b" },
  ],
  ...over,
});

describe("initialAnswers", () => {
  it("seeds scalars and copies array defaults", () => {
    const fields: WireFormField[] = [
      text({ key: "t", default: "hi" }),
      { key: "n", type: "number", default: 2 },
      { key: "b", type: "boolean", default: true },
      multi({ default: ["a"] }),
    ];
    const answers = initialAnswers(fields);
    assert.deepEqual(answers, { t: "hi", n: 2, b: true, m: ["a"] });
    // Array defaults are copied, not aliased to the form object.
    (answers.m as string[]).push("b");
    assert.deepEqual(fields[3]!.default, ["a"]);
  });

  it("skips undefined defaults", () => {
    assert.deepEqual(initialAnswers([text({ key: "x" })]), {});
  });
});

describe("isVisible", () => {
  it("is visible without when, hidden when unanswered", () => {
    assert.equal(isVisible(text(), {}), true);
    const gated = text({ when: [{ key: "flag", op: "eq", value: true }] });
    assert.equal(isVisible(gated, {}), false); // unanswered ⇒ false
    assert.equal(isVisible(gated, { flag: true }), true);
    assert.equal(isVisible(gated, { flag: false }), false);
  });

  it("supports neq and multiselect includes semantics", () => {
    const notProd = text({ when: [{ key: "mode", op: "neq", value: "prod" }] });
    assert.equal(isVisible(notProd, {}), false); // unanswered is false for neq too
    assert.equal(isVisible(notProd, { mode: "dev" }), true);
    assert.equal(isVisible(notProd, { mode: "prod" }), false);

    const includes = text({ when: [{ key: "sel", op: "eq", value: "a" }] });
    assert.equal(isVisible(includes, { sel: ["a", "b"] }), true);
    assert.equal(isVisible(includes, { sel: ["b"] }), false);
  });

  it("requires every condition (AND)", () => {
    const f = text({
      when: [
        { key: "a", op: "eq", value: "x" },
        { key: "b", op: "eq", value: 1 },
      ],
    });
    assert.equal(isVisible(f, { a: "x", b: 1 }), true);
    assert.equal(isVisible(f, { a: "x", b: 2 }), false);
  });
});

describe("missingRequired", () => {
  it("gates required text/number, skips optional + external + boolean", () => {
    const fields: WireFormField[] = [
      text({ key: "t", required: true }),
      text({ key: "opt" }),
      { key: "n", type: "number", required: true },
      { key: "b", type: "boolean", required: true },
      { key: "e", type: "external", url: "https://x", required: true },
    ];
    assert.deepEqual([...missingRequired(fields, {})], ["t", "n"]);
    assert.equal(missingRequired(fields, { t: "a", n: 1 }).size, 0);
    // Blank text is not an answer; 0 is a valid number.
    assert.deepEqual([...missingRequired(fields, { t: "  ", n: 0 })], ["t"]);
  });

  it("skips hidden and applies multiselect minItems", () => {
    const hidden = text({
      key: "h",
      required: true,
      when: [{ key: "go", op: "eq", value: true }],
    });
    const m = multi({ key: "m", required: true, minItems: 2 });
    assert.deepEqual([...missingRequired([hidden, m], { m: [] })], ["m"]);
    assert.equal(missingRequired([hidden, m], { m: ["a"] }).size, 1);
    assert.equal(missingRequired([hidden, m], { m: ["a", "b"] }).size, 0);
  });

  it("enforces number bounds and maxItems for required fields", () => {
    const n: WireFormField = {
      key: "n",
      type: "number",
      required: true,
      minimum: 1,
      maximum: 5,
    };
    assert.deepEqual([...missingRequired([n], { n: 0 })], ["n"]);
    assert.deepEqual([...missingRequired([n], { n: 6 })], ["n"]);
    assert.equal(missingRequired([n], { n: 3 }).size, 0);

    const capped = multi({ key: "m", required: true, maxItems: 1 });
    assert.equal(missingRequired([capped], { m: ["a"] }).size, 0);
    assert.deepEqual([...missingRequired([capped], { m: ["a", "b"] })], ["m"]);
  });
});

describe("buildAnswerPayload", () => {
  it("omits blanks, empty multiselect, external and hidden fields", () => {
    const fields: WireFormField[] = [
      text({ key: "a" }),
      text({ key: "blank" }),
      multi({ key: "m" }),
      multi({ key: "m2", default: ["a"] }),
      { key: "e", type: "external", url: "https://x" },
      text({
        key: "hidden",
        when: [{ key: "a", op: "eq", value: "no" }],
      }),
    ];
    const payload = buildAnswerPayload(fields, {
      a: "yes",
      blank: "",
      m: [],
      m2: ["a", "b"],
    });
    assert.deepEqual(payload, { a: "yes", m2: ["a", "b"] });
  });

  it("always serializes booleans (absent ⇒ false) and drops non-finite numbers", () => {
    const fields: WireFormField[] = [
      { key: "b", type: "boolean" },
      { key: "b2", type: "boolean", default: true },
      { key: "n", type: "number" },
    ];
    assert.deepEqual(buildAnswerPayload(fields, { b2: false }), {
      b: false,
      b2: false,
    });
    assert.deepEqual(buildAnswerPayload(fields, { b: true, n: 3 }), {
      b: true,
      b2: false,
      n: 3,
    });
  });
});
