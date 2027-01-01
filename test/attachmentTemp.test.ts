import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  pruneAttachmentDir,
  ATTACHMENT_MAX_AGE_MS,
  PRIVATE_DIR_MODE,
  ensurePrivateDir,
} from "../src/attachmentTemp";

/**
 * Attachments are copied into a temp folder for the daemon to read. Nothing
 * ever removed them, so a few large files a day grew without bound.
 */
describe("pruneAttachmentDir", () => {
  const withDir = async (run: (dir: string) => Promise<void>): Promise<void> => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-attach-"));
    try {
      await run(dir);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  };

  it("removes only the files older than the age limit", async () => {
    await withDir(async (dir) => {
      const now = Date.now();
      const old = path.join(dir, "1700000000000-old.png");
      const fresh = path.join(dir, "1700000000001-new.png");
      await fs.promises.writeFile(old, "x");
      await fs.promises.writeFile(fresh, "x");
      await fs.promises.utimes(
        old,
        new Date(now - ATTACHMENT_MAX_AGE_MS - 60_000),
        new Date(now - ATTACHMENT_MAX_AGE_MS - 60_000),
      );

      const removed = await pruneAttachmentDir(dir, now);
      assert.equal(removed, 1);
      assert.equal(fs.existsSync(old), false);
      assert.equal(fs.existsSync(fresh), true);
    });
  });

  it("reports nothing when the folder does not exist", async () => {
    const missing = path.join(os.tmpdir(), `oc2-missing-${Date.now()}`);
    assert.equal(await pruneAttachmentDir(missing), 0);
  });

  it("creates the private temp directory with owner-only permissions", async () => {
    const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-attach-"));
    try {
      const dir = path.join(base, "opencode-files");
      await ensurePrivateDir(dir);
      const stats = await fs.promises.lstat(dir);
      assert.equal(stats.isDirectory(), true);
      assert.equal(stats.isSymbolicLink(), false);
      if (process.platform !== "win32") {
        assert.equal(stats.mode & 0o777, PRIVATE_DIR_MODE);
      }
      await ensurePrivateDir(dir); // idempotent on an existing owned directory
    } finally {
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked root when writing and pruning", async (t) => {
    const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-attach-"));
    const victim = path.join(base, "victim");
    const link = path.join(base, "opencode-files");
    await fs.promises.mkdir(victim);
    const old = path.join(victim, "old.txt");
    await fs.promises.writeFile(old, "x");
    const past = new Date(Date.now() - ATTACHMENT_MAX_AGE_MS - 60_000);
    await fs.promises.utimes(old, past, past);
    try {
      try {
        await fs.promises.symlink(victim, link, "dir");
      } catch {
        t.skip("symlink creation is not permitted on this host");
        return;
      }
      await assert.rejects(ensurePrivateDir(link), /not a real directory/);
      assert.equal(await pruneAttachmentDir(link, Date.now()), 0);
      assert.equal(fs.existsSync(old), true, "a symlinked root must not be pruned");
    } finally {
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });
});
