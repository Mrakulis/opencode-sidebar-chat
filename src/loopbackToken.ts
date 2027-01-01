/**
 * Local access token for no-password loopback companion mode (SEC-08).
 *
 * A companion bound to 127.0.0.1 with no user password used to accept requests
 * from every local process and account. Instead both hosts derive an effective
 * credential from a random token kept in a private runtime file: the extension
 * reads it automatically for its own probes/HTTP calls, the detached host reads
 * the same file at startup, and other local users/processes cannot guess it.
 * The file is 0600 on POSIX (and inherits the user profile ACL on Windows).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { lockPrivateFilePermissions } from "./companionAutostart";

export const LOOPBACK_TOKEN_FILE = "loopback-token";

export function loopbackTokenPath(dir: string): string {
  return path.join(dir, LOOPBACK_TOKEN_FILE);
}

/** Read the existing token or create a fresh private one; returns undefined on failure. */
export function ensureLoopbackToken(dir: string): string | undefined {
  const file = loopbackTokenPath(dir);
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(existing)) {
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          /* best effort */
        }
      }
      return existing;
    }
  } catch {
    /* missing or unreadable: create below */
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString("base64url");
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(tmp, token, { encoding: "utf8", mode: 0o600 });
    lockPrivateFilePermissions(tmp);
    fs.renameSync(tmp, file);
    return token;
  } catch {
    return undefined;
  }
}
