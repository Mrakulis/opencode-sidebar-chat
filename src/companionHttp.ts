import * as fs from "node:fs";
import * as http from "node:http";
import { createHash } from "node:crypto";
import { BINARY_SNIFF_BYTES } from "./fsPlan";

/**
 * Shared HTTP plumbing for the companion's control routes.
 *
 * Kept out of `companionCore` so the route groups (file workspace, and any
 * future group) can be their own modules without importing the server class,
 * and so the body limits, the JSON response shape and the streaming
 * byte-inspection rules live in exactly one place.
 */

/**
 * A body over the route's limit. Typed so the file-write route can answer the
 * specified `413` while every existing caller keeps its previous behaviour
 * (they catch `Error` and surface `.message`, which is unchanged).
 */
export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Read a bounded JSON body for an extension-owned control route. Rejects on
 * oversize or malformed JSON; a blank body resolves `undefined` so callers can
 * report a precise "missing field" instead of a parse error.
 */
export function readJsonBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(new BodyTooLargeError());
        // Discard the rest instead of destroying the socket: the caller still
        // has to write its 413 answer.
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  });
}

/**
 * Read a bounded raw body. Keystrokes go upstream byte for byte, so unlike the
 * JSON control routes this keeps the `Buffer` as it arrived.
 */
export function readRawBody(
  req: http.IncomingMessage,
  limit = 64 * 1024,
): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(new BodyTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  });
}

/** JSON response writer for a control route: CORS first, then status and body. */
export type JsonSend = (status: number, payload: unknown) => void;

export function jsonResponder(res: http.ServerResponse, setCorsHeaders: () => void): JsonSend {
  return (status, payload) => {
    setCorsHeaders();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
}

/** Enforce one HTTP method on a route; sends the 405 and returns false. */
export function requireMethod(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: "GET" | "POST",
  route: string,
  send: JsonSend,
): boolean {
  if (req.method === method) return true;
  res.setHeader("Allow", method);
  send(405, { ok: false, error: `Method Not Allowed: ${method} ${route}` });
  return false;
}

/**
 * Read a JSON body, sending the matching error response first when it fails:
 * 413 for an over-limit body, 400 otherwise. `ok:false` means a response was
 * already written, so the caller must bail.
 */
export type JsonBodyResult = { ok: true; body: unknown } | { ok: false };

export async function readJsonBodyOrSend(
  req: http.IncomingMessage,
  send: JsonSend,
  limit?: number,
): Promise<JsonBodyResult> {
  try {
    return { ok: true, body: await readJsonBody(req, limit) };
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      send(413, { ok: false, error: "too-large" });
      return { ok: false };
    }
    send(400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return { ok: false };
  }
}

/** 2 MB of content, with an 8 MB JSON body limit so escaping can never reject a legal file. */
export const FS_WRITE_MAX_BYTES = 2 * 1024 * 1024;
export const FS_WRITE_BODY_LIMIT = 8 * 1024 * 1024;
/**
 * Largest file `fs/read` will hand to a client as text. Matches the write cap so
 * a file the phone can read is always a file it can save back: a larger one is
 * refused with `413 too-large` rather than truncated, because truncating would
 * turn the next save into a corrupt write.
 */
export const FS_READ_MAX_BYTES = FS_WRITE_MAX_BYTES;

export interface FileInspection {
  hash: string;
  binary: boolean;
  bom: boolean;
  crlf: boolean;
  encoding: "utf8" | "other";
}

/**
 * Stream a file once and derive every `stat`/`write` trait from the raw bytes.
 * Streaming (not `readFile`) keeps a large file from being buffered whole.
 * Field rules are the spec's, deliberately: the hash covers the exact bytes on
 * disk, a NUL in the first 8 KB means binary, `EF BB BF` is a BOM, any CRLF
 * counts as crlf, and only a strict UTF-8 decode reports utf8.
 */
export async function inspectFile(target: string): Promise<FileInspection> {
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let binary = false;
  let bom = false;
  let crlf = false;
  let utf8 = true;
  let seen = 0;
  let prevWasCr = false;
  let first = true;
  const stream = fs.createReadStream(target);
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      if (first) {
        bom = chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf;
        first = false;
      }
      if (!binary && seen < BINARY_SNIFF_BYTES) {
        const end = Math.min(chunk.length, BINARY_SNIFF_BYTES - seen);
        if (chunk.subarray(0, end).includes(0)) binary = true;
      }
      if (!crlf) {
        if ((prevWasCr && chunk[0] === 0x0a) || chunk.indexOf("\r\n") !== -1) crlf = true;
        prevWasCr = chunk.length > 0 && chunk[chunk.length - 1] === 0x0d;
      }
      if (utf8) {
        try {
          decoder.decode(chunk, { stream: true });
        } catch {
          utf8 = false;
        }
      }
      hash.update(chunk);
      seen += chunk.length;
    }
    if (utf8) {
      try {
        decoder.decode();
      } catch {
        utf8 = false;
      }
    }
  } finally {
    stream.destroy();
  }
  return {
    hash: "sha256:" + hash.digest("hex"),
    binary,
    bom,
    crlf,
    encoding: utf8 ? "utf8" : "other",
  };
}

/** `stat`, mapping ENOENT to undefined so callers can report a precise absence. */
export async function statOrUndefined(target: string): Promise<fs.Stats | undefined> {
  return fs.promises.stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
}

/**
 * Wait for a response buffer to drain, or for the client to go away. Racing the
 * close event and a timeout matters: a phone that disappears mid-write, or
 * stops reading while keeping the socket open, would otherwise leave the
 * stream awaiting a drain that never comes and never reach its idle cap.
 */
export async function waitForDrain(res: http.ServerResponse, timeoutMs = 30_000): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const done = (drained: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      resolve(drained);
    };
    const onDrain = (): void => done(true);
    const onClose = (): void => done(false);
    timer = setTimeout(() => done(false), timeoutMs);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}
