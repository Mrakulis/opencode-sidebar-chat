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

/** Private modes for the temp directory and the files written into it. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

function ownedByCurrentUser(stats: fs.Stats): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") return true;
  return typeof stats.uid === "number" && stats.uid === process.getuid();
}

/**
 * Validate a fixed-name temp directory before writing into or pruning it.
 * Refuses a symlink (including a pre-planted link to a victim directory) or a
 * directory owned by another local account, and tightens a permissive mode on
 * POSIX when we own it.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  let stats: fs.Stats | undefined;
  try {
    stats = await fs.promises.lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (!stats) {
    await fs.promises.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    stats = await fs.promises.lstat(dir);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("temporary directory is not a real directory");
  }
  if (!ownedByCurrentUser(stats)) {
    throw new Error("temporary directory is owned by another user");
  }
  if (process.platform !== "win32") {
    await fs.promises.chmod(dir, PRIVATE_DIR_MODE).catch(() => undefined);
  }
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
  let root: fs.Stats;
  try {
    root = await fs.promises.lstat(dir);
  } catch {
    return 0;
  }
  // Never follow a symlinked or foreign-owned root: the pruner must not become
  // an arbitrary-old-file deletion primitive for a pre-planted temp name.
  if (root.isSymbolicLink() || !root.isDirectory() || !ownedByCurrentUser(root)) return 0;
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
