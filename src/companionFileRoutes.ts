import * as fs from "node:fs";
import * as path from "node:path";
import type * as http from "node:http";
import { planMkdir } from "./directory";
import {
  BINARY_SNIFF_BYTES,
  planFsDelete,
  planFsPath,
  planFsRename,
  planFsWrite,
  sha256Bytes,
} from "./fsPlan";
import {
  FS_READ_MAX_BYTES,
  FS_WRITE_BODY_LIMIT,
  FS_WRITE_MAX_BYTES,
  inspectFile,
  jsonResponder,
  readJsonBodyOrSend,
  requireMethod,
  statOrUndefined,
} from "./companionHttp";
import type { CompanionLogger } from "./companionCore";

/**
 * The companion's file-workspace routes (`/opencode2/fs/*`).
 *
 * Extracted from `companionCore` so the server class keeps the transport, the
 * auth gates and the routing table, while the per-route logic lives in its own
 * module. The only dependency on the server is the logger, passed per call.
 */

export async function serveFsMkdir(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "POST", "/opencode2/fs/mkdir", send)) return;
  const parsed = await readJsonBodyOrSend(req, send);
  if (!parsed.ok) return;
  const plan = planMkdir((parsed.body as { path?: unknown } | undefined)?.path);
  if (!plan.ok || !plan.path) {
    send(400, { ok: false, error: plan.error ?? "invalid path" });
    return;
  }
  const target = plan.path;
  try {
    const existing = await fs.promises.stat(target).then(
      (stats) => stats,
      (error: NodeJS.ErrnoException) => {
        if (error?.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (existing && !existing.isDirectory()) {
      send(409, { ok: false, error: "a file already exists at that path" });
      return;
    }
    if (existing) {
      send(200, { ok: true, path: target, existed: true });
      return;
    }
    await fs.promises.mkdir(target, { recursive: true });
    send(200, { ok: true, path: target, existed: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer mkdir ${target} failed: ${message}`, error);
    // A file occupying the target (or an intermediate segment) is a conflict,
    // not a server fault, so it is surfaced as 409 so the app can say "already taken".
    if (code === "EEXIST" || code === "ENOTDIR") {
      send(409, { ok: false, error: "a file already exists at that path" });
      return;
    }
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}

/**
 * `GET /opencode2/fs/stat?path=...` — metadata for the phone's read-only
 * preview and its edit gate. A missing path answers `200 { exists:false }`,
 * never a 404: unknown `/opencode2/*` paths already answer 404, so a 404 here
 * could not be told apart from "extension too old".
 *
 * A directory reports `isDirectory:true` with size/mtime; the text fields are
 * only meaningful for files, so they are present only when it is one.
 */
export async function serveFsStat(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "GET", "/opencode2/fs/stat", send)) return;
  let requested = "";
  try {
    requested = new URL(req.url ?? "/", "http://localhost").searchParams.get("path") ?? "";
  } catch {
    requested = "";
  }
  const plan = planFsPath(requested);
  if (!plan.ok || plan.path === undefined) {
    send(400, { ok: false, error: plan.error ?? "path must be absolute" });
    return;
  }
  const target = plan.path;
  try {
    const stats = await statOrUndefined(target);
    if (!stats) {
      send(200, { ok: true, path: target, exists: false });
      return;
    }
    if (stats.isDirectory()) {
      send(200, {
        ok: true,
        path: target,
        exists: true,
        isDirectory: true,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
      });
      return;
    }
    // Hashes and text traits are only useful for files fs/read can return.
    // Larger or non-regular entries (FIFO/device) answer metadata only, so a
    // stat can never stream a huge file or block on a pipe.
    if (!stats.isFile() || stats.size > FS_READ_MAX_BYTES) {
      send(200, {
        ok: true,
        path: target,
        exists: true,
        isDirectory: false,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
      });
      return;
    }
    const info = await inspectFile(target);
    send(200, {
      ok: true,
      path: target,
      exists: true,
      isDirectory: false,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      hash: info.hash,
      binary: info.binary,
      bom: info.bom,
      crlf: info.crlf,
      encoding: info.encoding,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer fs/stat ${target} failed: ${message}`, error);
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}

/**
 * `GET /opencode2/fs/read?path=...` — the file workspace's read half.
 *
 * `fs/stat` answers metadata and `fs/write` takes `expectedHash`, but without a
 * read a client cannot safely edit a document it must *merge* into: rebuilding
 * one from `config.get` drops comments, project overrides and any key the daemon
 * synthesized. This route answers the text plus the hash to save back.
 *
 * `hash` is computed from the very bytes that became `content`, not from a
 * separate streaming pass, so a `read` then `write { expectedHash }` can never
 * conflict with itself. `content` is the UTF-8 decode of those bytes, BOM
 * included, and `fs/write` writes bytes as given, so a round trip is
 * byte-identical.
 *
 * A missing path answers `200 { exists:false }` (`fs/stat`'s rule: a local 404
 * must stay distinguishable from "extension too old"). A binary or non-UTF-8
 * file is refused exactly as `fs/write` refuses it, so a client can never
 * transcode a file it did not understand.
 */
export async function serveFsRead(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "GET", "/opencode2/fs/read", send)) return;
  let requested = "";
  try {
    requested = new URL(req.url ?? "/", "http://localhost").searchParams.get("path") ?? "";
  } catch {
    requested = "";
  }
  const plan = planFsPath(requested);
  if (!plan.ok || plan.path === undefined) {
    send(400, { ok: false, error: plan.error ?? "path must be absolute" });
    return;
  }
  const target = plan.path;
  try {
    const stats = await statOrUndefined(target);
    if (!stats) {
      send(200, { ok: true, path: target, exists: false });
      return;
    }
    if (stats.isDirectory()) {
      send(409, { ok: false, error: "is-directory" });
      return;
    }
    if (!stats.isFile()) {
      send(409, { ok: false, error: "not-regular-file" });
      return;
    }
    if (stats.size > FS_READ_MAX_BYTES) {
      send(413, { ok: false, error: "too-large", size: stats.size, limit: FS_READ_MAX_BYTES });
      return;
    }
    const bytes = await fs.promises.readFile(target);
    // Whole-buffer facts, taken from the same bytes the hash covers.
    const binary = bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
    if (binary) {
      send(409, { ok: false, error: "binary" });
      return;
    }
    let content: string;
    try {
      // `ignoreBOM: true` keeps U+FEFF in the string instead of silently
      // stripping it, so `content` re-encodes to the same bytes and a
      // read-then-save round trip cannot drop a BOM.
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      send(409, { ok: false, error: "unsupported-encoding" });
      return;
    }
    send(200, {
      ok: true,
      path: target,
      exists: true,
      isDirectory: false,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      hash: sha256Bytes(bytes),
      binary: false,
      bom: bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      crlf: bytes.includes("\r\n"),
      encoding: "utf8",
      content,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      send(200, { ok: true, path: target, exists: false });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer fs/read ${target} failed: ${message}`, error);
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}

/**
 * `POST /opencode2/fs/write` — save an edit under an optional hash
 * precondition. The bytes go to a temp file in the destination directory and
 * are renamed over the target, so a crash mid-write cannot truncate the
 * user's file. `expectedHash` is a best-effort compare-and-swap: hashing and
 * renaming are separate steps, which is the honest limit of a portable
 * filesystem write. The content is written exactly as given, no newline or
 * BOM fixups.
 */
export async function serveFsWrite(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "POST", "/opencode2/fs/write", send)) return;
  const parsed = await readJsonBodyOrSend(req, send, FS_WRITE_BODY_LIMIT);
  if (!parsed.ok) return;
  const plan = planFsWrite(parsed.body);
  if (!plan.ok || plan.path === undefined || plan.content === undefined) {
    send(400, { ok: false, error: plan.error ?? "invalid request" });
    return;
  }
  const target = plan.path;
  const content = Buffer.from(plan.content, "utf8");
  if (content.length > FS_WRITE_MAX_BYTES) {
    send(413, { ok: false, error: "too-large" });
    return;
  }
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.oc2-${process.pid}-${Date.now().toString(36)}.tmp`,
  );
  try {
    const stats = await statOrUndefined(target);
    if (stats?.isDirectory()) {
      send(409, { ok: false, error: "is-directory" });
      return;
    }
    if (stats && !stats.isFile()) {
      send(409, { ok: false, error: "not-regular-file" });
      return;
    }
    if (!stats) {
      // A caller that asserted a hash believed a file existed; if it is gone
      // now, that is a conflict, never a silent create.
      if (plan.expectedHash !== undefined) {
        send(409, { ok: false, error: "conflict" });
        return;
      }
      if (!plan.allowCreate) {
        send(404, { ok: false, error: "not-found" });
        return;
      }
    } else {
      const info = await inspectFile(target);
      if (plan.expectedHash !== undefined && plan.expectedHash !== info.hash) {
        send(409, {
          ok: false,
          error: "conflict",
          hash: info.hash,
          mtimeMs: stats.mtimeMs,
          size: stats.size,
        });
        return;
      }
      if (info.binary) {
        send(409, { ok: false, error: "binary" });
        return;
      }
      if (info.encoding !== "utf8") {
        send(409, { ok: false, error: "unsupported-encoding" });
        return;
      }
    }
    await fs.promises.writeFile(temp, content);
    if (stats) {
      // Best effort: on Windows this is effectively the read-only bit.
      try {
        await fs.promises.chmod(temp, stats.mode & 0o777);
      } catch {
        /* permission preservation is best-effort */
      }
    }
    await fs.promises.rename(temp, target);
    send(200, { ok: true, path: target, hash: sha256Bytes(content), bytes: content.length });
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer fs/write ${target} failed: ${message}`, error);
    if (code === "ENOENT") {
      send(404, { ok: false, error: "not-found" });
      return;
    }
    if (code === "EISDIR") {
      send(409, { ok: false, error: "is-directory" });
      return;
    }
    if (code === "ENOTDIR") {
      send(409, { ok: false, error: "destination-parent-missing" });
      return;
    }
    if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
      send(409, {
        ok: false,
        error: `the file is locked by another process (${code}); close it and retry`,
      });
      return;
    }
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}

/**
 * `POST /opencode2/fs/rename` — fix a typo or add an extension. Refuses to
 * clobber an existing destination and never creates parent directories, so a
 * mistyped name cannot silently replace a real file. A case-only rename on
 * Windows takes a temp-name hop because the direct rename can be treated as a
 * no-op.
 */
export async function serveFsRename(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "POST", "/opencode2/fs/rename", send)) return;
  const parsed = await readJsonBodyOrSend(req, send);
  if (!parsed.ok) return;
  const plan = planFsRename(parsed.body);
  if (!plan.ok || plan.from === undefined || plan.to === undefined) {
    send(400, { ok: false, error: plan.error ?? "invalid request" });
    return;
  }
  const from = plan.from;
  const to = plan.to;
  const samePath =
    process.platform === "win32"
      ? path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase()
      : from === to;
  try {
    const source = await statOrUndefined(from);
    if (!source) {
      send(404, { ok: false, error: "not-found" });
      return;
    }
    if (from === to) {
      send(200, { ok: true, from, to });
      return;
    }
    if (!samePath) {
      const existing = await statOrUndefined(to);
      if (existing) {
        send(409, { ok: false, error: "destination-exists" });
        return;
      }
      const parent = await statOrUndefined(path.dirname(to));
      if (!parent || !parent.isDirectory()) {
        send(409, { ok: false, error: "destination-parent-missing" });
        return;
      }
      await fs.promises.rename(from, to);
    } else {
      // Case-only rename: hop through a temp name so Windows cannot treat it
      // as a no-op, and put it back if the second step fails.
      const temp = path.join(
        path.dirname(to),
        `.oc2-rename-${process.pid}-${Date.now().toString(36)}`,
      );
      await fs.promises.rename(from, temp);
      try {
        await fs.promises.rename(temp, to);
      } catch (error) {
        await fs.promises.rename(temp, from).catch(() => undefined);
        throw error;
      }
    }
    send(200, { ok: true, from, to });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer fs/rename ${from} -> ${to} failed: ${message}`, error);
    if (code === "ENOENT") {
      send(404, { ok: false, error: "not-found" });
      return;
    }
    if (code === "EEXIST") {
      send(409, { ok: false, error: "destination-exists" });
      return;
    }
    if (code === "EXDEV") {
      send(409, { ok: false, error: "cross-device" });
      return;
    }
    if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
      send(409, {
        ok: false,
        error: `the path is locked by another process (${code}); close it and retry`,
      });
      return;
    }
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}

/**
 * `POST /opencode2/fs/delete` — remove a file, or a folder tree with
 * `recursive:true`. `confirm:true` is required: the app owns the confirmation
 * window, and this makes a delete with no acknowledgement impossible on the
 * wire. A non-empty folder without `recursive` is refused, so a mistyped
 * click cannot take a whole tree.
 */
export async function serveFsDelete(
  log: CompanionLogger,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  setCorsHeaders: () => void,
): Promise<void> {
  const send = jsonResponder(res, setCorsHeaders);
  if (!requireMethod(req, res, "POST", "/opencode2/fs/delete", send)) return;
  const parsed = await readJsonBodyOrSend(req, send);
  if (!parsed.ok) return;
  const plan = planFsDelete(parsed.body);
  if (!plan.ok || plan.path === undefined) {
    send(400, { ok: false, error: plan.error ?? "invalid request" });
    return;
  }
  const target = plan.path;
  try {
    const stats = await statOrUndefined(target);
    if (!stats) {
      send(404, { ok: false, error: "not-found" });
      return;
    }
    if (stats.isDirectory()) {
      if (plan.recursive) await fs.promises.rm(target, { recursive: true, force: false });
      else await fs.promises.rmdir(target);
    } else {
      await fs.promises.unlink(target);
    }
    send(200, { ok: true, path: target });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    log.debug(`extensionServer fs/delete ${target} failed: ${message}`, error);
    if (code === "ENOENT") {
      send(404, { ok: false, error: "not-found" });
      return;
    }
    if (code === "ENOTEMPTY" || code === "EEXIST") {
      send(409, { ok: false, error: "directory-not-empty" });
      return;
    }
    if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
      send(409, {
        ok: false,
        error: `the path is locked by another process (${code}); close it and retry`,
      });
      return;
    }
    // Keep OS paths and error text in the server log; clients get a stable code.
    send(500, { ok: false, error: "internal-error" });
  }
}
