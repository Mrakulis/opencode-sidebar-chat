import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import {
  planWorkingChanges,
  resolveChangePath,
  workingChangeTotals,
  workingChangesTitle,
} from "../src/workingDiffPlan";
import type { VcsFileChange } from "../src/protocol";

const row = (
  file: string,
  additions: number,
  deletions: number,
  status: VcsFileChange["status"] = "modified",
): VcsFileChange => ({ file, additions, deletions, status });

describe("resolveChangePath", () => {
  it("joins a server-relative forward-slash path onto the scope directory", () => {
    const dir = "E:\\projects\\demo";
    assert.equal(
      resolveChangePath(dir, "graphify-out/cache/index.json"),
      path.join(dir, "graphify-out", "cache", "index.json"),
    );
  });

  it("keeps absolute paths (both separator styles) as-is", () => {
    assert.equal(
      resolveChangePath("E:\\projects\\demo", "D:\\other\\a.ts"),
      path.normalize("D:\\other\\a.ts"),
    );
    assert.equal(resolveChangePath("/repo", "/tmp/a.ts"), path.normalize("/tmp/a.ts"));
  });
});

describe("planWorkingChanges", () => {
  it("carries status and counts through, preserving server order", () => {
    const plan = planWorkingChanges("E:\\projects\\demo", [
      row("src/a.ts", 3, 1),
      row("src/new.ts", 12, 0, "added"),
      row("src/gone.ts", 0, 40, "deleted"),
    ]);
    assert.deepEqual(
      plan.map((f) => [f.relative, f.status, f.additions, f.deletions]),
      [
        ["src/a.ts", "modified", 3, 1],
        ["src/new.ts", "added", 12, 0],
        ["src/gone.ts", "deleted", 0, 40],
      ],
    );
    assert.equal(plan[0]!.absPath, path.join("E:\\projects\\demo", "src", "a.ts"));
  });

  it("drops blank names and de-duplicates repeated paths", () => {
    const plan = planWorkingChanges("E:\\projects\\demo", [
      row("", 1, 1),
      row("  ", 1, 1),
      row("src/a.ts", 3, 1),
      row("src/a.ts", 3, 1),
    ]);
    assert.deepEqual(
      plan.map((f) => f.relative),
      ["src/a.ts"],
    );
  });

  it("returns an empty plan for an empty change set", () => {
    assert.deepEqual(planWorkingChanges("E:\\projects\\demo", []), []);
  });
});

describe("workingChangeTotals", () => {
  it("sums additions and deletions across rows", () => {
    assert.deepEqual(workingChangeTotals([row("a", 5, 2), row("b", 0, 7, "deleted")]), {
      added: 5,
      removed: 9,
    });
  });

  it("is zero for no rows", () => {
    assert.deepEqual(workingChangeTotals([]), { added: 0, removed: 0 });
  });
});

describe("workingChangesTitle", () => {
  it("names the repo, branch, file count and totals", () => {
    assert.equal(
      workingChangesTitle({
        directory: "E:\\projects\\demo",
        branch: "master",
        fileCount: 20,
        added: 76234,
        removed: 34110,
      }),
      "OpenCode Changes — demo · master · 20 files (+76234 −34110)",
    );
  });

  it("uses the singular and omits the branch when unknown", () => {
    assert.equal(
      workingChangesTitle({ directory: "/srv/demo", fileCount: 1, added: 2, removed: 1 }),
      "OpenCode Changes — demo · 1 file (+2 −1)",
    );
  });

  it("omits totals when a file only changed mode/metadata", () => {
    assert.equal(
      workingChangesTitle({ directory: "/srv/demo", fileCount: 2, added: 0, removed: 0 }),
      "OpenCode Changes — demo · 2 files",
    );
  });
});
