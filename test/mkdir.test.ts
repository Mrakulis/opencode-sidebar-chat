import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planMkdir } from "../src/directory";

/**
 * `planMkdir` backs the companion app's `POST /opencode2/fs/mkdir` route: it
 * gates the request to a non-empty absolute path and reuses the session
 * directory canonicalization (win32 drive case is a P0 agent-wedging bug).
 */
describe("planMkdir", () => {
  const winOnly = { skip: process.platform !== "win32" };
  const posixOnly = { skip: process.platform === "win32" };

  it("rejects non-string and blank input", () => {
    for (const input of [undefined, null, 42, {}, [], "", "   "]) {
      assert.equal(planMkdir(input).ok, false);
    }
    assert.match(planMkdir("").error ?? "", /non-empty string/);
  });

  it("rejects relative paths", () => {
    for (const input of ["foo", "foo/bar", "foo\\bar", "./foo", "C:foo"]) {
      const plan = planMkdir(input);
      assert.equal(plan.ok, false, `${input} should be rejected`);
      assert.equal(plan.error, "path must be absolute");
    }
  });

  it("accepts an absolute win32 path and uppercases the drive", winOnly, () => {
    const plan = planMkdir("e:\\projects\\New Folder");
    assert.equal(plan.ok, true);
    assert.equal(plan.path, "E:\\projects\\New Folder");
  });

  it("normalizes mixed separators and .. segments", winOnly, () => {
    const plan = planMkdir("e:/projects/old/../New");
    assert.equal(plan.ok, true);
    assert.equal(plan.path, "E:\\projects\\New");
  });

  it("trims surrounding whitespace", () => {
    const win = process.platform === "win32";
    const plan = planMkdir(win ? "  E:\\projects\\New  " : "  /home/user/new  ");
    assert.equal(plan.ok, true);
    assert.equal(plan.path, win ? "E:\\projects\\New" : "/home/user/new");
  });

  it("accepts an absolute POSIX path unchanged", posixOnly, () => {
    const plan = planMkdir("/home/user/new project");
    assert.equal(plan.ok, true);
    assert.equal(plan.path, "/home/user/new project");
  });
});
