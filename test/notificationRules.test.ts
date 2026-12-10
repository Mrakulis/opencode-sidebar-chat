import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actionLabel,
  CompletionCoalescer,
  normalizeAction,
  permissionNeedsAttention,
  SeenIdTracker,
} from "../src/notificationRules";

describe("normalizeAction", () => {
  it("lowercases, trims and unifies separators", () => {
    assert.equal(normalizeAction("  Edit  "), "edit");
    assert.equal(normalizeAction("External-Directory"), "external_directory");
  });
  it("returns empty for non-strings", () => {
    assert.equal(normalizeAction(undefined), "");
    assert.equal(normalizeAction(null), "");
    assert.equal(normalizeAction(42), "");
  });
});

describe("permissionNeedsAttention", () => {
  it("always grants the question gate without notifying", () => {
    assert.equal(permissionNeedsAttention("question", "askFirst"), false);
    assert.equal(permissionNeedsAttention("Question", "autoAllow"), false);
  });
  it("stays silent in autoAllow mode", () => {
    assert.equal(permissionNeedsAttention("edit", "autoAllow"), false);
    assert.equal(permissionNeedsAttention("bash", "autoAllow"), false);
  });
  it("notifies for real asks in askFirst mode", () => {
    assert.equal(permissionNeedsAttention("edit", "askFirst"), true);
    assert.equal(permissionNeedsAttention("external-directory", "askFirst"), true);
  });
});

describe("actionLabel", () => {
  it("maps known enums to readable text", () => {
    assert.equal(actionLabel("edit"), "edit a file");
    assert.equal(actionLabel("bash"), "run a command");
    assert.equal(actionLabel("webfetch"), "fetch a URL");
    assert.equal(actionLabel("skill"), "use a skill");
    assert.equal(actionLabel("execute"), "run code");
    assert.equal(actionLabel("subagent"), "launch a subagent");
    assert.equal(actionLabel("websearch"), "search the web");
  });
  it("humanizes unknown enums and blanks", () => {
    assert.equal(actionLabel("some_new_action"), "some new action");
    assert.equal(actionLabel(undefined), "an action");
  });
});

describe("SeenIdTracker", () => {
  it("suppresses a repeated id inside the TTL", () => {
    const t = new SeenIdTracker(1000, 10);
    assert.equal(t.markSeen("r1", 0), true);
    assert.equal(t.markSeen("r1", 999), false);
  });
  it("allows an id again once its TTL elapses uninterrupted", () => {
    const t = new SeenIdTracker(1000, 10);
    assert.equal(t.markSeen("r1", 0), true);
    assert.equal(t.markSeen("r1", 1000), true);
  });
  it("never suppresses a missing id", () => {
    const t = new SeenIdTracker();
    assert.equal(t.markSeen(undefined), true);
    assert.equal(t.markSeen(""), true);
  });
  it("caps the map size", () => {
    const t = new SeenIdTracker(60_000, 2);
    t.markSeen("a", 0);
    t.markSeen("b", 1);
    t.markSeen("c", 2);
    // "a" was evicted, so it counts as unseen again
    assert.equal(t.markSeen("a", 3), true);
  });
});

describe("CompletionCoalescer", () => {
  it("opens a batch once and yields it after the window", () => {
    const c = new CompletionCoalescer(1000);
    assert.equal(c.add("s1", 0), true);
    assert.equal(c.add("s2", 100), false);
    assert.equal(c.due(500), undefined);
    assert.deepEqual(c.due(1000), ["s1", "s2"]);
    assert.equal(c.due(1001), undefined);
  });
  it("starts a new batch after a flush", () => {
    const c = new CompletionCoalescer(1000);
    c.add("s1", 0);
    assert.deepEqual(c.due(1000), ["s1"]);
    assert.equal(c.add("s2", 1000), true);
    assert.deepEqual(c.due(2000), ["s2"]);
  });
  it("dedupes the same session within a batch and ignores blanks", () => {
    const c = new CompletionCoalescer(1000);
    assert.equal(c.add(undefined, 0), false);
    c.add("s1", 0);
    c.add("s1", 10);
    assert.deepEqual(c.due(1000), ["s1"]);
  });
});
