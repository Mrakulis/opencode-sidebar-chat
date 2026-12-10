import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Cleanup for the composer's attachment copies.
 *
 * `rpc:image.save` copies every attached file into `os.tmpdir()/opencode-files`
 * so the daemon can read it from disk. Nothing else ever removed those copies,
 * so a few large attachments a day accumulated for the life of the machine.
 */

/** Copies older than this are deleted on the next prune. */
export const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Folder the attachment copies live in (one place, so write and prune agree). */
export function attachmentDir(tmpdir: string = os.tmpdir()): string {
  return path.join(tmpdir, "opencode-files");
}

/**
 * Delete the attachment copies in `dir` older than `maxAgeMs`.
 *
 * Returns how many files were removed. Best effort by design: a locked file, or
 * a folder that was never created, is not an error (this runs at activation and
 * must never surface anything).
 */
export async function pruneAttachmentDir(
  dir: string,
  now: number = Date.now(),
  maxAgeMs: number = ATTACHMENT_MAX_AGE_MS,
): Promise<number> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stats = await fs.promises.lstat(file);
      if (!stats.isFile()) continue;
      if (now - stats.mtimeMs < maxAgeMs) continue;
      await fs.promises.unlink(file);
      removed++;
    } catch {
      /* vanished or locked: leave it for the next sweep */
    }
  }
  return removed;
}
