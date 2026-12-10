import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  childrenOf,
  isSubagentActive,
  isSubagentTool,
  subagentSessionIdOf,
} from "../webview-src/lib/subagents";

const s = (id: string, parentID?: string, time?: { idle?: number; archived?: number }) => ({
  id,
  parentID,
  time: { created: 1, updated: 2, idle: time?.idle, archived: time?.archived },
});

describe("childrenOf", () => {
  it("returns only direct children of the parent, newest first", () => {
    const list = [
      s("root"),
      { ...s("c1", "root"), time: { created: 1, updated: 10 } },
      { ...s("c2", "root"), time: { created: 1, updated: 20 } },
      s("other", "ses_other"),
    ];
    const kids = childrenOf(list as unknown as Parameters<typeof childrenOf>[0], "root");
    assert.deepEqual(
      kids.map((k) => k.id),
      ["c2", "c1"],
    );
  });
  it("returns nothing without a parent", () => {
    assert.equal(childrenOf([s("a")] as never[], undefined).length, 0);
  });
});

describe("isSubagentActive", () => {
  it("is active until an idle timestamp lands", () => {
    assert.equal(isSubagentActive(s("x") as never), true);
    assert.equal(isSubagentActive(s("y", undefined, { idle: 5 }) as never), false);
  });
  it("never active after archive", () => {
    assert.equal(isSubagentActive(s("z", undefined, { archived: 9 }) as never), false);
  });
});

describe("isSubagentTool", () => {
  it("accepts the released name and the aliases older transcripts carry", () => {
    assert.equal(isSubagentTool("subagent"), true);
    assert.equal(isSubagentTool("task"), true);
    assert.equal(isSubagentTool("agent"), true);
  });
  it("ignores case and surrounding space", () => {
    assert.equal(isSubagentTool(" SubAgent "), true);
  });
  it("leaves ordinary tools alone", () => {
    assert.equal(isSubagentTool("read"), false);
    assert.equal(isSubagentTool("bash"), false);
    assert.equal(isSubagentTool(""), false);
  });
});

describe("subagentSessionIdOf", () => {
  it("reads the child session the run points at", () => {
    assert.equal(
      subagentSessionIdOf({ state: { status: "completed", metadata: { sessionID: "ses_child" } } }),
      "ses_child",
    );
  });
  it("returns nothing when the part carries no link", () => {
    assert.equal(subagentSessionIdOf({ state: { status: "completed", metadata: {} } }), undefined);
    assert.equal(subagentSessionIdOf({ state: { status: "running" } }), undefined);
    assert.equal(subagentSessionIdOf({}), undefined);
    assert.equal(subagentSessionIdOf({ state: null }), undefined);
  });
  it("ignores a malformed or empty id instead of forwarding it", () => {
    assert.equal(subagentSessionIdOf({ state: { metadata: { sessionID: 42 } } }), undefined);
    assert.equal(subagentSessionIdOf({ state: { metadata: { sessionID: "" } } }), undefined);
    assert.equal(subagentSessionIdOf({ state: { metadata: "nope" } }), undefined);
  });
});
