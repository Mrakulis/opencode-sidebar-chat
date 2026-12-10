import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pruneAttachmentDir, ATTACHMENT_MAX_AGE_MS } from "../src/attachmentTemp";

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
});
