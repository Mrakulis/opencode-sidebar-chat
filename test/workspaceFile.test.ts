import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { planWorkspaceFile } from "../src/directory";

/**
 * `plan.save` writes a file inside the workspace folder. The guard that decides
 * "inside" used a raw string prefix, which rejected every child of a drive-root
 * workspace (`E:\` + separator is `E:\\`, so `E:\plan.md` never matched).
 */
describe("planWorkspaceFile", () => {
  const root = path.parse(process.cwd()).root;

  it("accepts a file directly under a drive-root workspace", () => {
    const target = path.join(root, "implementation_plan.md");
    const plan = planWorkspaceFile(root, target);
    assert.equal(plan.ok, true);
    assert.equal(plan.path, target);
  });

  it("accepts a nested workspace and resolves a relative path", () => {
    const base = path.join(root, "work", "project");
    const plan = planWorkspaceFile(base, path.join(".opencode", "implementation_plan.md"));
    assert.equal(plan.ok, true);
    assert.equal(plan.path, path.join(base, ".opencode", "implementation_plan.md"));
  });

  it("refuses a path outside the workspace", () => {
    const base = path.join(root, "work", "project");
    const plan = planWorkspaceFile(base, path.join(root, "work", "other", "plan.md"));
    assert.equal(plan.ok, false);
    assert.match(plan.error ?? "", /escapes workspace/);
  });

  it("refuses the workspace folder itself", () => {
    const base = path.join(root, "work", "project");
    const plan = planWorkspaceFile(base, base);
    assert.equal(plan.ok, false);
    assert.match(plan.error ?? "", /file inside the workspace/);
  });

  it("refuses an empty path", () => {
    assert.equal(planWorkspaceFile(root, "  ").ok, false);
  });
});
