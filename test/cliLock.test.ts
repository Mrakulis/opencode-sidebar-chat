import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isExecutableLocked, waitForExecutableFree } from "../src/cliLock";

/**
 * The Windows lock is what forces stop-then-install for a CLI update: the
 * daemon runs the package-internal `opencode.exe` that npm must replace, and a
 * running image cannot be overwritten. These tests pin the probe's contract
 * (and that it never reports a lock where there is nothing to lock).
 */

const IS_WINDOWS = process.platform === "win32";

describe("isExecutableLocked", () => {
  it("never locks nothing", () => {
    assert.equal(isExecutableLocked(undefined), false);
    assert.equal(isExecutableLocked(""), false);
  });

  it("ignores non-exe paths, so a shim is never mistaken for the binary", () => {
    assert.equal(isExecutableLocked("/usr/local/bin/opencode"), false);
    assert.equal(isExecutableLocked("C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd"), false);
  });

  it("treats a missing file as unlocked, not as an error", () => {
    const missing = `${process.cwd()}/test/__definitely-not-here__.exe`;
    assert.equal(isExecutableLocked(missing), false);
  });

  it("detects the running test binary on Windows only", () => {
    // `process.execPath` is node.exe, which is running right now.
    assert.equal(isExecutableLocked(process.execPath), IS_WINDOWS);
  });
});

describe("waitForExecutableFree", () => {
  it("returns immediately when nothing holds the file", async () => {
    const missing = `${process.cwd()}/test/__definitely-not-here__.exe`;
    assert.equal(await waitForExecutableFree(missing, 2, 1), true);
  });

  it("gives up when the lock never clears", async () => {
    // Only Windows can hold this lock; elsewhere the probe is a no-op.
    const free = await waitForExecutableFree(process.execPath, 2, 1);
    assert.equal(free, !IS_WINDOWS);
  });
});
