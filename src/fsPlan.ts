import path from "node:path";
import { createHash } from "node:crypto";
import { canonicalizeDirectory } from "./directory";

/**
 * Pure, vscode-free planning and byte inspection for the companion's file
 * workspace routes (`/opencode2/fs/stat`, `fs/write`, `fs/rename`, `fs/delete`).
 *
 * Same reasoning as `planMkdir`: the caller has already cleared the companion's
 * Host/Origin/Basic-auth gates, so these planners only enforce shape and
 * canonicalize the path. All disk I/O stays in `companionCore`, which keeps the
 * decision logic unit-testable under plain node.
 */

interface PathCheck {
  ok: boolean;
  path?: string;
  error?: string;
}

/** Non-empty, absolute, canonicalized (win32 drive-letter case is a P0). */
function requirePath(raw: unknown, label: string): PathCheck {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: `${label} must be a non-empty string` };
  }
  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) return { ok: false, error: `${label} must be absolute` };
  return { ok: true, path: canonicalizeDirectory(trimmed) };
}

/** `GET /opencode2/fs/stat?path=` — the path arrives as a query value. */
export function planFsPath(raw: unknown): PathCheck {
  return requirePath(raw, "path");
}

const HASH_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/i;

/**
 * Canonicalize a client-supplied content hash to `sha256:<lowercase hex>`.
 * Accepts the documented prefixed form and a bare 64-hex digest. Returns
 * undefined when the string is neither, so the route can answer `400` instead
 * of silently comparing against garbage.
 */
export function normalizeHash(raw: string): string | undefined {
  const match = HASH_RE.exec(raw.trim());
  return match?.[1] ? `sha256:${match[1].toLowerCase()}` : undefined;
}

export interface FsWritePlan {
  ok: boolean;
  path?: string;
  content?: string;
  /** Canonical `sha256:<hex>`, present only when the caller supplied one. */
  expectedHash?: string;
  allowCreate?: boolean;
  error?: string;
}

/**
 * `POST /opencode2/fs/write` body plan. `content` must be a string but an empty
 * one is valid: creating a zero-byte file is a real operation, so this checks
 * the type, never truthiness.
 */
export function planFsWrite(raw: unknown): FsWritePlan {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const body = raw as {
    path?: unknown;
    content?: unknown;
    expectedHash?: unknown;
    allowCreate?: unknown;
  };
  const target = requirePath(body.path, "path");
  if (!target.ok || target.path === undefined) {
    return { ok: false, error: target.error ?? "path must be absolute" };
  }
  if (typeof body.content !== "string") {
    return { ok: false, error: "content must be a string" };
  }
  let expectedHash: string | undefined;
  if (body.expectedHash !== undefined && body.expectedHash !== null) {
    if (typeof body.expectedHash !== "string") {
      return { ok: false, error: 'expectedHash must be a "sha256:<hex>" string' };
    }
    expectedHash = normalizeHash(body.expectedHash);
    if (expectedHash === undefined) {
      return { ok: false, error: 'expectedHash must be a "sha256:<hex>" string' };
    }
  }
  return {
    ok: true,
    path: target.path,
    content: body.content,
    expectedHash,
    allowCreate: body.allowCreate === true,
  };
}

export interface FsRenamePlan {
  ok: boolean;
  from?: string;
  to?: string;
  error?: string;
}

/** `POST /opencode2/fs/rename` body plan. Both paths must be absolute. */
export function planFsRename(raw: unknown): FsRenamePlan {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const body = raw as { from?: unknown; to?: unknown };
  const from = requirePath(body.from, "from");
  if (!from.ok || from.path === undefined) {
    return { ok: false, error: from.error ?? "from must be absolute" };
  }
  const to = requirePath(body.to, "to");
  if (!to.ok || to.path === undefined) {
    return { ok: false, error: to.error ?? "to must be absolute" };
  }
  return { ok: true, from: from.path, to: to.path };
}

export interface FsDeletePlan {
  ok: boolean;
  path?: string;
  recursive: boolean;
  error?: string;
}

/**
 * `POST /opencode2/fs/delete` body plan. `confirm` must be literally `true`: the
 * app owns the confirmation window, and this flag makes a delete with no
 * acknowledgement impossible on the wire. `recursive` is a separate opt-in so a
 * folder tree is never removed by accident.
 */
export function planFsDelete(raw: unknown): FsDeletePlan {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, recursive: false, error: "body must be a JSON object" };
  }
  const body = raw as { path?: unknown; confirm?: unknown; recursive?: unknown };
  const target = requirePath(body.path, "path");
  if (!target.ok || target.path === undefined) {
    return { ok: false, recursive: false, error: target.error ?? "path must be absolute" };
  }
  if (body.confirm !== true) {
    return { ok: false, recursive: false, error: "confirmation-required" };
  }
  // A recursive delete of a drive/filesystem root would wipe the whole volume.
  // Resolve first: POSIX paths like `/..`, `/.` and `//` are not equal to `/`
  // as strings but fs.rm reaches the root through them.
  const resolved = path.resolve(target.path);
  if (resolved === path.parse(resolved).root) {
    return { ok: false, recursive: false, error: "cannot delete a filesystem root" };
  }
  return { ok: true, path: target.path, recursive: body.recursive === true };
}

/** Byte prefix the `binary` check inspects: a NUL in the first 8 KB means binary. */
export const BINARY_SNIFF_BYTES = 8 * 1024;

export function sha256Bytes(buf: Buffer): string {
  return "sha256:" + createHash("sha256").update(buf).digest("hex");
}

/**
 * Note: the `binary`, `bom`, `crlf` and `encoding` facts are computed by the
 * companion's streaming `inspectFile`, not from whole buffers here, so large
 * files are never fully read into memory. The former whole-buffer helpers were
 * removed because they were an unreachable second copy of that contract.
 */
