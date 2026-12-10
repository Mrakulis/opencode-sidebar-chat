import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alwaysSaveLines,
  autoReplyFor,
  canAlwaysAllow,
  isBroadSave,
  permissionNote,
  permissionTitle,
  planAutoReplies,
  RespondedTracker,
  PERMISSION_RESPONDED_TTL_MS,
  sameSessionPending,
  lostReplyIds,
  type PermissionCardData,
} from "../webview-src/lib/permissions";

describe("autoReplyFor", () => {
  it("always grants the question gate, in every mode (never answers it)", () => {
    // Live-verified 2026-09-15: form.created only lands AFTER the gate is
    // answered, so an unanswered question gate hangs the run forever.
    assert.equal(autoReplyFor("autoAllow", "question"), "once");
    assert.equal(autoReplyFor("askFirst", "question"), "once");
    assert.equal(autoReplyFor("askFirst", "question", true), "once");
    assert.equal(autoReplyFor("autoAllow", "Question"), "once");
  });
  it("autoAllow replies once", () => {
    assert.equal(autoReplyFor("autoAllow", "shell"), "once");
    assert.equal(autoReplyFor("autoAllow", "edit", true), "once");
  });
  it("askFirst asks unless the session is auto-accepting", () => {
    assert.equal(autoReplyFor("askFirst", "shell"), undefined);
    assert.equal(autoReplyFor("askFirst", "edit", true), "once");
  });
  it("autoAllow approves everything the server asks about (like --auto)", () => {
    assert.equal(autoReplyFor("autoAllow", "external_directory"), "once");
    assert.equal(autoReplyFor("autoAllow", "external_directory", true), "once");
    assert.equal(autoReplyFor("autoAllow", "edit"), "once");
  });
  it("askFirst with a session allow approves external_directory too", () => {
    assert.equal(autoReplyFor("askFirst", "external_directory"), undefined);
    assert.equal(autoReplyFor("askFirst", "external_directory", true), "once");
  });
});

describe("RespondedTracker", () => {
  it("marks, checks and clears", () => {
    const t = new RespondedTracker();
    assert.equal(t.had("rid1"), false);
    t.mark("rid1");
    assert.equal(t.had("rid1"), true);
    t.clear("rid1");
    assert.equal(t.had("rid1"), false);
  });
  it("re-marks a seen id (MRU) and returns keys in insertion order", () => {
    const t = new RespondedTracker();
    t.mark("a");
    t.mark("b");
    assert.equal(t.had("a"), true);
    t.mark("a");
    assert.deepEqual(t.order(), ["b", "a"]);
  });
  it("prunes entries past the TTL via the injected clock", () => {
    const t = new RespondedTracker();
    t.mark("a", 0);
    t.mark("b", 1000);
    const past = PERMISSION_RESPONDED_TTL_MS + 2000;
    assert.equal(t.had("a", past), false);
    assert.equal(t.had("b", past), false);
    // a freshly marked entry at `past` is still present
    t.mark("c", past);
    assert.equal(t.had("c", past), true);
  });
  it("keeps entries within the TTL", () => {
    const t = new RespondedTracker();
    t.mark("a", 0);
    assert.equal(t.had("a", PERMISSION_RESPONDED_TTL_MS - 1), true);
  });
  it("caps the map at PERMISSION_RESPONDED_MAX", () => {
    const t = new RespondedTracker();
    for (let i = 0; i < 1100; i++) t.mark(`id-${i}`);
    assert.ok(t.order().length <= 1000);
  });
});

describe("sameSessionPending", () => {
  const list = [
    { sessionID: "s1", requestID: "r1" },
    { sessionID: "s1", requestID: "r2" },
    { sessionID: "s2", requestID: "r3" },
  ];
  it("returns only same-session IDs, excluding the rejected one", () => {
    assert.deepEqual(sameSessionPending(list, "s1", "r1"), ["r2"]);
  });
  it("returns [] when no other requests share the session", () => {
    assert.deepEqual(sameSessionPending(list, "s2", "r3"), []);
  });
  it("excludes other sessions entirely", () => {
    assert.deepEqual(sameSessionPending(list, "s1", "x"), ["r1", "r2"]);
  });
});

describe("lostReplyIds", () => {
  it("returns still-pending ids whose reply mark was lost on resync", () => {
    const t = new RespondedTracker();
    t.mark("r1");
    t.mark("r2");
    // Server still lists r1 (reply lost); r2 dropped (answered); r3 is new.
    assert.deepEqual(lostReplyIds(t, ["r1", "r3"]), ["r1"]);
  });
  it("returns [] when no marked id is still pending", () => {
    const t = new RespondedTracker();
    t.mark("r1");
    assert.deepEqual(lostReplyIds(t, ["r2", "r3"]), []);
  });
  it("returns [] when nothing was marked", () => {
    const t = new RespondedTracker();
    assert.deepEqual(lostReplyIds(t, ["r1"]), []);
  });
});

describe("always-allow transparency", () => {
  it("returns the patterns the server would persist", () => {
    assert.deepEqual(alwaysSaveLines(["git status *"]), ["git status *"]);
    assert.deepEqual(alwaysSaveLines(["*"]), ["*"]);
  });
  it("is undefined when there is nothing to save", () => {
    assert.equal(alwaysSaveLines(undefined), undefined);
    assert.equal(alwaysSaveLines([]), undefined);
  });
  it("flags a blanket wildcard", () => {
    assert.equal(isBroadSave(["*"]), true);
    assert.equal(isBroadSave(["git status *"]), false);
    assert.equal(isBroadSave(["*", "x"]), false);
    assert.equal(isBroadSave(undefined), false);
  });
  it("only offers Allow always when something will be saved", () => {
    assert.equal(canAlwaysAllow(["*"]), true);
    assert.equal(canAlwaysAllow([]), false);
    assert.equal(canAlwaysAllow(undefined), false);
  });
});

describe("permissionTitle / permissionNote", () => {
  it("names the common actions", () => {
    assert.equal(permissionTitle("shell"), "Shell command");
    assert.equal(permissionTitle("edit"), "Edit file");
    assert.equal(permissionTitle("skill"), "Use skill");
    assert.equal(permissionTitle("todowrite"), "Update the todo list");
    assert.equal(permissionTitle("todoread"), "Update the todo list");
    assert.equal(permissionTitle("execute"), "Run code");
    assert.equal(permissionTitle("external_directory"), "Access external directory");
    assert.equal(permissionTitle("doom_loop"), "Continue after repeated failures");
  });
  it("normalizes case and hyphens", () => {
    assert.equal(permissionTitle("Shell"), "Shell command");
    assert.equal(permissionTitle("external-directory"), "Access external directory");
  });
  it("names MCP tools by their server", () => {
    assert.equal(permissionTitle("github_create_issue"), "Use github tool");
  });
  it("falls back for unknown actions", () => {
    assert.equal(permissionTitle("frobnicate"), "Use frobnicate");
    assert.equal(permissionTitle(""), "Permission required");
  });
  it("explains the actions that are not obvious from resources", () => {
    assert.equal(
      permissionNote("doom_loop"),
      "This keeps the session running despite repeated failures.",
    );
    assert.match(permissionNote("external_directory") ?? "", /outside the workspace/);
    assert.equal(permissionNote("shell"), undefined);
  });
});

describe("planAutoReplies", () => {
  const card = (requestID: string, action = "edit", sessionID = "s1"): PermissionCardData => ({
    sessionID,
    requestID,
    action,
    resources: [],
  });

  it("plans a reply per grantable request and records the next attempt", () => {
    const plan = planAutoReplies({
      permissions: [card("r1"), card("r2")],
      mode: "autoAllow",
      sessionAutoAccepting: () => false,
      alreadyResponded: () => false,
      attempts: new Map([["r1", 1]]),
      maxAttempts: 3,
    });
    assert.deepEqual(plan, [
      { requestID: "r1", reply: "once", attempt: 2 },
      { requestID: "r2", reply: "once", attempt: 1 },
    ]);
  });

  it("keeps the question gate grantable even in askFirst", () => {
    const plan = planAutoReplies({
      permissions: [card("q1", "question")],
      mode: "askFirst",
      sessionAutoAccepting: () => false,
      alreadyResponded: () => false,
      attempts: new Map(),
      maxAttempts: 3,
    });
    assert.equal(plan.length, 1);
  });

  it("skips answered requests and requests at the retry cap", () => {
    const plan = planAutoReplies({
      permissions: [card("answered"), card("capped"), card("ok")],
      mode: "autoAllow",
      sessionAutoAccepting: () => false,
      alreadyResponded: (id) => id === "answered",
      attempts: new Map([["capped", 3]]),
      maxAttempts: 3,
    });
    assert.deepEqual(
      plan.map((e) => e.requestID),
      ["ok"],
    );
  });

  it("returns nothing in askFirst without a session auto-accept", () => {
    const plan = planAutoReplies({
      permissions: [card("r1", "edit")],
      mode: "askFirst",
      sessionAutoAccepting: () => false,
      alreadyResponded: () => false,
      attempts: new Map(),
      maxAttempts: 3,
    });
    assert.deepEqual(plan, []);
  });
});
