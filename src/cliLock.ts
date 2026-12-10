/**
 * Whether the resolved OpenCode CLI can be replaced right now.
 *
 * Kept vscode-free (like `./cliUpdate`) so plain node tests can load it. It
 * answers one question: "must the service stop before npm runs?"
 *
 * Windows: yes. A running image is locked, and the daemon runs the
 * package-internal `opencode.exe` that `npm install -g` has to replace, so npm
 * fails with EBUSY (measured live 2026-09-17).
 *
 * POSIX: no, but not because nothing locks the file - Linux refuses a
 * write-open of a running image too (ETXTBSY, measured 2026-09-17 in WSL). The
 * difference is what replacement needs: POSIX lets the package directory be
 * removed while the process runs (it keeps the unlinked inode), and Windows
 * does not. So this always reports "free" on POSIX and the stop-first branch
 * never runs there. The restart after the install is still required, because
 * the running daemon holds the old inode.
 */

import * as fs from "node:fs";

/**
 * True when `file` is a running executable this process cannot replace.
 *
 * The probe opens for write and closes immediately; it never writes a byte.
 * Missing files, non-`.exe` paths and every non-Windows platform are never
 * locked (see the note above: POSIX has ETXTBSY, but replacement is by unlink,
 * so no stop is needed).
 */
export function isExecutableLocked(file: string | undefined): boolean {
  if (!file || process.platform !== "win32" || !/\.exe$/i.test(file)) return false;
  try {
    fs.closeSync(fs.openSync(file, "r+"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
  }
}

/** Wait (bounded) for a locked executable to be released by its process. */
export async function waitForExecutableFree(
  file: string,
  attempts = 40,
  intervalMs = 250,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!isExecutableLocked(file)) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return !isExecutableLocked(file);
}
