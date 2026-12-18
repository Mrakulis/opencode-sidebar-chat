import path from "node:path";

/**
 * True when `p` sits at or under `dir`. Case-insensitive on win32.
 *
 * One implementation for every "is this path inside the workspace?" question
 * (the config-document picker here, the plan writer below): the plan writer
 * used to compare string prefixes itself and got drive roots wrong.
 */
export function isInside(p: string, dir: string): boolean {
  const a = path.normalize(p);
  const b = path.normalize(dir);
  // `path.normalize` keeps a trailing separator on a root (`E:\`, `/`), so only
  // add one when the string does not already end with it.
  const withSep = (s: string): string => (s.endsWith(path.sep) ? s : s + path.sep);
  if (process.platform === "win32") {
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    return al === bl || al.startsWith(withSep(bl));
  }
  return a === b || a.startsWith(withSep(b));
}

/** Result of validating a `plan.save` destination. */
export interface WorkspaceFilePlan {
  ok: boolean;
  /** Absolute path to write — present only when `ok`. */
  path?: string;
  error?: string;
}

/**
 * Validate the file a plan checkbox is written to (`rpc:plan.save`).
 *
 * `filePath` may be absolute or relative to the workspace. The previous inline
 * check appended a separator unconditionally, so a workspace opened at a drive
 * root (`E:\` → `E:\\`) rejected every child and the plan checklist could not
 * be saved at all.
 */
export function planWorkspaceFile(baseDir: string, filePath: unknown): WorkspaceFilePlan {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    return { ok: false, error: "path must be a non-empty string" };
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, filePath.trim());
  if (!isInside(resolved, base)) return { ok: false, error: "path escapes workspace" };
  // The workspace folder itself is a directory, not a writable plan file.
  if (resolved === base) return { ok: false, error: "path must name a file inside the workspace" };
  return { ok: true, path: resolved };
}

/**
 * Win32 drive-letter canonicalization. VERIFIED LIVE 2026-08-26: the V2
 * server's instruction initializer crashes ("Maximum call stack size
 * exceeded" → Instructions.InitializationBlocked) when a session's location
 * carries a lowercase drive letter — every prompt on such a session then
 * silently fails to persist. Uppercasing the drive avoids it entirely.
 *
 * vscode-free so it stays unit-testable under plain node.
 */
export function canonicalizeDirectory(dir: string): string {
  if (process.platform !== "win32") return dir;
  const out = path.normalize(dir);
  // Drive letter sits directly before the COLON ("e:\..."), so anchor on
  // that — a separator lookahead after the letter never matches.
  return out.replace(/^[a-z](?=:)/, (c) => c.toUpperCase());
}

/** Result of validating a companion "create folder" request. */
export interface MkdirPlan {
  ok: boolean;
  /** Canonical absolute path to create — present only when `ok`. */
  path?: string;
  /** Human-readable rejection reason — present only when `!ok`. */
  error?: string;
}

/**
 * Validate + canonicalize a `POST /opencode2/fs/mkdir` request. The path may
 * point anywhere on the host: the caller already cleared the companion's
 * Host/Origin/Basic-auth gates, so we only require a non-empty ABSOLUTE path.
 * Canonicalization reuses the session-directory rule so the returned path is
 * byte-identical to what `session.create` will later send (win32 drive case is
 * a P0: a lowercase drive letter silently wedges every prompt).
 */
export function planMkdir(raw: unknown): MkdirPlan {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: "path must be a non-empty string" };
  }
  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: "path must be absolute" };
  }
  return { ok: true, path: canonicalizeDirectory(trimmed) };
}
