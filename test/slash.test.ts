import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  filterSlashEntries,
  mergeSlashCatalog,
  planSlashSubmit,
  type SlashEntry,
} from "../webview-src/lib/slash";

const entries: SlashEntry[] = [
  { kind: "command", name: "review", description: "Review changes" },
  { kind: "command", name: "init", description: "AGENTS.md setup" },
  { kind: "skill", name: "deep-research", description: "Research a topic" },
  { kind: "skill", name: "testgen" },
];

describe("filterSlashEntries", () => {
  it("returns everything (capped) for an empty query", () => {
    assert.equal(filterSlashEntries(entries, "").length, 4);
    assert.equal(filterSlashEntries(entries, "   ").length, 4);
  });
  // The new alias-aware filter is exercised below so a renamed upstream command
  // stays discoverable under its old spelling.
  it("does not throw on drifted catalog rows without a name", () => {
    const drifted: SlashEntry[] = [
      { kind: "command", name: undefined as unknown as string },
      ...entries,
    ];
    const got = filterSlashEntries(drifted, "review");
    assert.deepEqual(
      got.map((e) => e.name),
      ["review"],
    );
    // unnamed row survives the empty-query pass with an empty-string name
    assert.ok(filterSlashEntries(drifted, "").some((e) => !e.name));
  });
  it("matches upstream aliases as well as the primary name", () => {
    const withAliases: SlashEntry[] = [
      ...entries,
      { kind: "command", name: "compact", aliases: ["summarize"], local: true },
    ];
    assert.deepEqual(
      filterSlashEntries(withAliases, "summarize").map((e) => e.name),
      ["compact"],
    );
    assert.deepEqual(
      filterSlashEntries(withAliases, "COMP").map((e) => e.name),
      ["compact"],
    );
  });
  it("matches case-insensitively on name", () => {
    const got = filterSlashEntries(entries, "RE");
    assert.deepEqual(got.map((e) => e.name).sort(), ["deep-research", "review"]);
    assert.deepEqual(
      filterSlashEntries(entries, "init").map((e) => e.name),
      ["init"],
    );
  });
  it("keeps commands and skills mixed", () => {
    const got = filterSlashEntries(entries, "e");
    assert.ok(got.some((e) => e.kind === "skill"));
    assert.ok(got.some((e) => e.kind === "command"));
  });
  it("filters by kind", () => {
    assert.deepEqual(
      filterSlashEntries(entries, "", "command").map((e) => e.name),
      ["review", "init"],
    );
    assert.deepEqual(
      filterSlashEntries(entries, "", "skill").map((e) => e.name),
      ["deep-research", "testgen"],
    );
    assert.equal(filterSlashEntries(entries, "", "all").length, 4);
    // query + kind compose
    assert.deepEqual(
      filterSlashEntries(entries, "re", "skill").map((e) => e.name),
      ["deep-research"],
    );
    assert.equal(filterSlashEntries(entries, "re", "command").length, 1); // review
    assert.equal(filterSlashEntries(entries, "zzz", "skill").length, 0);
  });
  it("routes local (gui) entries to their own filter", () => {
    const withGui: SlashEntry[] = [
      ...entries,
      { kind: "command", name: "undo", description: "revert", local: true },
    ];
    // plain Commands excludes gui entries…
    assert.equal(
      filterSlashEntries(withGui, "", "command").some((e) => e.local),
      false,
    );
    // …the GUI filter shows only them…
    const gui = filterSlashEntries(withGui, "", "gui");
    assert.equal(gui.length, 1);
    assert.equal(gui[0]!.name, "undo");
    // …and All still shows everything.
    assert.equal(filterSlashEntries(withGui, "", "all").length, 5);
  });
  it("caps results at 40", () => {
    const many: SlashEntry[] = Array.from({ length: 60 }, (_, i) => ({
      kind: "command",
      name: `cmd${i}`,
    }));
    assert.equal(filterSlashEntries(many, "").length, 40);
    assert.equal(filterSlashEntries(many, "", "skill").length, 0);
  });
});

describe("mergeSlashCatalog", () => {
  const prev: SlashEntry[] = [
    { kind: "command", name: "review", description: "Review changes" },
    { kind: "skill", name: "old-skill" },
  ];

  it("keeps the previous catalog when both halves fail", () => {
    assert.equal(mergeSlashCatalog(prev, undefined, undefined), null);
  });

  it("replaces the succeeded half and preserves the failed one", () => {
    const cmdsOnly = mergeSlashCatalog(prev, [{ name: "init" }], undefined);
    assert.deepEqual(
      cmdsOnly?.map((e) => [e.kind, e.name]),
      [
        ["command", "init"],
        ["skill", "old-skill"],
      ],
    );
    const skillsOnly = mergeSlashCatalog(prev, undefined, [{ name: "new-skill" }]);
    assert.deepEqual(
      skillsOnly?.map((e) => [e.kind, e.name]),
      [
        ["command", "review"],
        ["skill", "new-skill"],
      ],
    );
  });

  it("treats an empty successful read as a valid (empty) catalog", () => {
    assert.deepEqual(mergeSlashCatalog(prev, [], []), []);
  });
});

describe("planSlashSubmit", () => {
  const plainRun: SlashEntry = {
    kind: "command",
    name: "compact",
    local: true,
    run: () => undefined,
  };
  const argsRun: SlashEntry = {
    kind: "command",
    name: "btw",
    local: true,
    run: () => undefined,
    runWithArgs: () => undefined,
  };

  it("runs a local builtin with no arguments", () => {
    assert.deepEqual(planSlashSubmit(plainRun, ""), { kind: "run" });
    assert.deepEqual(planSlashSubmit(argsRun, "   "), { kind: "run" });
  });

  it("consumes the payload for a local builtin that declared runWithArgs", () => {
    // The `/btw why?` regression: the question must be used, not dropped.
    assert.deepEqual(planSlashSubmit(argsRun, "why did step 2 fail?"), {
      kind: "args",
      args: "why did step 2 fail?",
    });
  });

  it("never treats a stray argument on an arg-less builtin as a payload", () => {
    assert.deepEqual(planSlashSubmit(plainRun, "oops"), { kind: "run" });
  });

  it("routes server commands and skills with their arguments", () => {
    assert.deepEqual(planSlashSubmit({ kind: "command", name: "init" }, ""), {
      kind: "command",
      name: "init",
      args: "",
    });
    assert.deepEqual(planSlashSubmit({ kind: "command", name: "review" }, " main "), {
      kind: "command",
      name: "review",
      args: "main",
    });
    assert.deepEqual(planSlashSubmit({ kind: "skill", name: "testgen" }, "ignored"), {
      kind: "skill",
      name: "testgen",
    });
  });
});
