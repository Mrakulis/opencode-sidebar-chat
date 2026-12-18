import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startOwned } from "./companionHarness";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger } from "../src/companionCore";

/**
 * Contract test for the companion's file workspace routes. Like
 * `companionHealth.test.ts` this drives the real `CompanionServer` over loopback
 * with a stubbed daemon, so the wire shape (status + field names) is what the
 * Android app will actually see. Every path is inside one temp directory.
 */

const USER = "opencode";
const PASS = "test-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const silentLog: CompanionLogger = {
  info: () => {},
  debug: () => {},
  error: () => {},
};

let server: CompanionServer;
let url = "";
let dir = "";

function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url + pathname, {
    ...init,
    headers: { Authorization: AUTH, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

function statUrl(target: string): string {
  return `/opencode2/fs/stat?path=${encodeURIComponent(target)}`;
}

function write(body: unknown): Promise<Response> {
  return api("/opencode2/fs/write", { method: "POST", body: JSON.stringify(body) });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-fs-"));
  const started = await startOwned({
    configFor: (port) => ({
      enabled: true,
      hostname: "127.0.0.1",
      port,
      username: USER,
      password: PASS,
      cors: [],
    }),
    serverFor: () =>
      new CompanionServer({
        log: silentLog,
        discoverEndpoint: async () => undefined,
        endpointHeaders: () => ({}),
        hostVersion: "1.4.0",
      }),
  });
  server = started.server;
  url = started.url;
});

after(async () => {
  await server.stop().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("companion fs/stat", () => {
  it("answers 200 exists:false for a missing path, never 404", async () => {
    const res = await api(statUrl(path.join(dir, "nope.txt")));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.exists, false);
  });

  it("reports the documented traits for a real file", async () => {
    const target = path.join(dir, "hello.txt");
    fs.writeFileSync(target, "hello\nworld\n");
    const res = await api(statUrl(target));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.exists, true);
    assert.equal(body.isDirectory, false);
    assert.equal(body.binary, false);
    assert.equal(body.bom, false);
    assert.equal(body.crlf, false);
    assert.equal(body.encoding, "utf8");
    assert.equal(body.size, Buffer.byteLength("hello\nworld\n"));
    assert.equal(typeof body.mtimeMs, "number");
    assert.match(String(body.hash), /^sha256:[0-9a-f]{64}$/);
  });

  it("flags BOM, CRLF and binary independently", async () => {
    const bom = path.join(dir, "bom.txt");
    fs.writeFileSync(bom, Buffer.from([0xef, 0xbb, 0xbf, 0x41]));
    const bomBody = (await (await api(statUrl(bom))).json()) as Record<string, unknown>;
    assert.equal(bomBody.bom, true);
    assert.equal(bomBody.encoding, "utf8");

    const crlf = path.join(dir, "crlf.txt");
    fs.writeFileSync(crlf, "a\r\nb");
    const crlfBody = (await (await api(statUrl(crlf))).json()) as Record<string, unknown>;
    assert.equal(crlfBody.crlf, true);

    const bin = path.join(dir, "bin.dat");
    fs.writeFileSync(bin, Buffer.from([0x41, 0x00, 0x42]));
    const binBody = (await (await api(statUrl(bin))).json()) as Record<string, unknown>;
    assert.equal(binBody.binary, true);
  });

  it("marks a directory", async () => {
    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const body = (await (await api(statUrl(sub))).json()) as Record<string, unknown>;
    assert.equal(body.exists, true);
    assert.equal(body.isDirectory, true);
  });

  it("rejects non-GET with an Allow header", async () => {
    const res = await api(statUrl(path.join(dir, "x.txt")), { method: "POST" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
  });

  it("requires auth", async () => {
    const res = await fetch(url + statUrl(path.join(dir, "x.txt")));
    assert.equal(res.status, 401);
  });
});

describe("companion fs/write", () => {
  it("creates a file only with allowCreate", async () => {
    const target = path.join(dir, "new.txt");
    const refused = await write({ path: target, content: "x" });
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as Record<string, unknown>).error, "not-found");

    const created = await write({ path: target, content: "x", allowCreate: true });
    assert.equal(created.status, 200);
    const createdBody = (await created.json()) as Record<string, unknown>;
    assert.equal(createdBody.bytes, 1);
    assert.match(String(createdBody.hash), /^sha256:[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(target, "utf8"), "x");
  });

  it("creates a zero-byte file from empty content", async () => {
    const target = path.join(dir, "empty.txt");
    const res = await write({ path: target, content: "", allowCreate: true });
    assert.equal(res.status, 200);
    assert.equal(fs.statSync(target).size, 0);
  });

  it("writes unconditionally without expectedHash", async () => {
    const target = path.join(dir, "uncond.txt");
    fs.writeFileSync(target, "old");
    const res = await write({ path: target, content: "new" });
    assert.equal(res.status, 200);
    assert.equal(fs.readFileSync(target, "utf8"), "new");
  });

  it("answers 409 conflict when expectedHash is stale", async () => {
    const target = path.join(dir, "conflict.txt");
    fs.writeFileSync(target, "one");
    const stale = "sha256:" + "0".repeat(64);
    const res = await write({ path: target, content: "two", expectedHash: stale });
    assert.equal(res.status, 409);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, "conflict");
    assert.match(String(body.hash), /^sha256:[0-9a-f]{64}$/);
    assert.equal(typeof body.mtimeMs, "number");
    assert.equal(typeof body.size, "number");
    assert.equal(fs.readFileSync(target, "utf8"), "one");
  });

  it("accepted expectedHash round-trips identical bytes", async () => {
    const target = path.join(dir, "round.txt");
    const text = "byte exact\n";
    fs.writeFileSync(target, text);
    const before = (await (await api(statUrl(target))).json()) as Record<string, unknown>;
    const res = await write({ path: target, content: text, expectedHash: before.hash });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.hash, before.hash);
    assert.equal(fs.readFileSync(target, "utf8"), text);
  });

  it("refuses a directory, a binary file and non-UTF8 content", async () => {
    const sub = path.join(dir, "wsub");
    fs.mkdirSync(sub, { recursive: true });
    const dirRes = await write({ path: sub, content: "x" });
    assert.equal(dirRes.status, 409);
    assert.equal(((await dirRes.json()) as Record<string, unknown>).error, "is-directory");

    const bin = path.join(dir, "wbin.dat");
    fs.writeFileSync(bin, Buffer.from([0x41, 0x00, 0x42]));
    const binRes = await write({ path: bin, content: "x" });
    assert.equal(binRes.status, 409);
    assert.equal(((await binRes.json()) as Record<string, unknown>).error, "binary");

    const other = path.join(dir, "wother.txt");
    fs.writeFileSync(other, Buffer.from([0xff, 0xfe, 0x41]));
    const otherRes = await write({ path: other, content: "x" });
    assert.equal(otherRes.status, 409);
    assert.equal(
      ((await otherRes.json()) as Record<string, unknown>).error,
      "unsupported-encoding",
    );
  });

  it("answers 413 for content over the cap", async () => {
    const target = path.join(dir, "big.txt");
    const res = await write({
      path: target,
      content: "a".repeat(2 * 1024 * 1024 + 1),
      allowCreate: true,
    });
    assert.equal(res.status, 413);
    assert.equal(((await res.json()) as Record<string, unknown>).error, "too-large");
  });

  it("rejects a relative path with 400", async () => {
    const res = await write({ path: "relative.txt", content: "x" });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Record<string, unknown>).error, "path must be absolute");
  });

  it("rejects non-POST with an Allow header", async () => {
    const res = await api("/opencode2/fs/write");
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  });
});

describe("companion fs/rename", () => {
  it("renames a file and refuses a taken destination", async () => {
    const from = path.join(dir, "rename-a.txt");
    const to = path.join(dir, "rename-b.md");
    fs.writeFileSync(from, "x");
    const ok = await api("/opencode2/fs/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    });
    assert.equal(ok.status, 200);
    assert.equal(fs.existsSync(to), true);
    assert.equal(fs.existsSync(from), false);

    fs.writeFileSync(from, "y");
    const clash = await api("/opencode2/fs/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    });
    assert.equal(clash.status, 409);
    assert.equal(((await clash.json()) as Record<string, unknown>).error, "destination-exists");
  });

  it("answers 409 when the destination parent is missing", async () => {
    const from = path.join(dir, "rename-c.txt");
    fs.writeFileSync(from, "x");
    const to = path.join(dir, "missing-dir", "c.txt");
    const res = await api("/opencode2/fs/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    });
    assert.equal(res.status, 409);
    assert.equal(
      ((await res.json()) as Record<string, unknown>).error,
      "destination-parent-missing",
    );
  });

  it("answers 404 for a missing source", async () => {
    const res = await api("/opencode2/fs/rename", {
      method: "POST",
      body: JSON.stringify({ from: path.join(dir, "ghost.txt"), to: path.join(dir, "g.txt") }),
    });
    assert.equal(res.status, 404);
  });
});

describe("companion fs/delete", () => {
  it("requires confirm:true", async () => {
    const target = path.join(dir, "del-unconfirmed.txt");
    fs.writeFileSync(target, "x");
    const res = await api("/opencode2/fs/delete", {
      method: "POST",
      body: JSON.stringify({ path: target }),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as Record<string, unknown>).error, "confirmation-required");
    assert.equal(fs.existsSync(target), true);
  });

  it("removes a file once confirmed", async () => {
    const target = path.join(dir, "del-file.txt");
    fs.writeFileSync(target, "x");
    const res = await api("/opencode2/fs/delete", {
      method: "POST",
      body: JSON.stringify({ path: target, confirm: true }),
    });
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(target), false);
  });

  it("refuses a non-empty folder without recursive, then removes it with recursive", async () => {
    const folder = path.join(dir, "del-tree");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "a.txt"), "x");

    const refused = await api("/opencode2/fs/delete", {
      method: "POST",
      body: JSON.stringify({ path: folder, confirm: true }),
    });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as Record<string, unknown>).error, "directory-not-empty");

    const removed = await api("/opencode2/fs/delete", {
      method: "POST",
      body: JSON.stringify({ path: folder, confirm: true, recursive: true }),
    });
    assert.equal(removed.status, 200);
    assert.equal(fs.existsSync(folder), false);
  });

  it("answers 404 for a missing path", async () => {
    const res = await api("/opencode2/fs/delete", {
      method: "POST",
      body: JSON.stringify({ path: path.join(dir, "ghost.txt"), confirm: true }),
    });
    assert.equal(res.status, 404);
  });
});

describe("companion fs capability flags", () => {
  it("reports the five flags on health without breaking existing fields", async () => {
    const res = await api("/opencode2/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.fsRead, true);
    assert.equal(body.fsStat, true);
    assert.equal(body.fsWrite, true);
    assert.equal(body.fsRename, true);
    assert.equal(body.fsDelete, true);
  });
});

describe("companion fs/mkdir", () => {
  function mkdir(body: unknown): Promise<Response> {
    return api("/opencode2/fs/mkdir", { method: "POST", body: JSON.stringify(body) });
  }

  it("creates a folder and reports existed:false", async () => {
    const target = path.join(dir, "made", "nested");
    const res = await mkdir({ path: target });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.existed, false);
    assert.equal(fs.statSync(target).isDirectory(), true);
  });

  it("reports existed:true for an existing folder", async () => {
    const target = path.join(dir, "already");
    fs.mkdirSync(target, { recursive: true });
    const res = await mkdir({ path: target });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as Record<string, unknown>).existed, true);
  });

  it("answers 409 when a file occupies the target", async () => {
    const target = path.join(dir, "occupied");
    fs.writeFileSync(target, "x");
    const res = await mkdir({ path: target });
    assert.equal(res.status, 409);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.match(String(body.error), /file already exists/);
  });
});

describe("companion fs/read", () => {
  function readUrl(target: string): string {
    return `/opencode2/fs/read?path=${encodeURIComponent(target)}`;
  }

  it("answers content plus a hash that fs/stat agrees with", async () => {
    const target = path.join(dir, "readable.txt");
    fs.writeFileSync(target, "line one\nline two\n");
    const res = await api(readUrl(target));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.exists, true);
    assert.equal(body.isDirectory, false);
    assert.equal(body.content, "line one\nline two\n");
    assert.equal(body.encoding, "utf8");
    assert.equal(body.binary, false);
    assert.equal(body.size, Buffer.byteLength("line one\nline two\n"));
    const stat = (await (await api(statUrl(target))).json()) as Record<string, unknown>;
    assert.equal(body.hash, stat.hash);
  });

  it("answers 200 exists:false for a missing path, never 404", async () => {
    const res = await api(readUrl(path.join(dir, "no-such-file.txt")));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.exists, false);
    assert.equal(body.content, undefined);
  });

  it("refuses a directory, a binary file and a non-UTF-8 file", async () => {
    const sub = path.join(dir, "read-sub");
    fs.mkdirSync(sub, { recursive: true });
    const dirRes = await api(readUrl(sub));
    assert.equal(dirRes.status, 409);
    assert.equal(((await dirRes.json()) as Record<string, unknown>).error, "is-directory");

    const bin = path.join(dir, "read-bin.dat");
    fs.writeFileSync(bin, Buffer.from([0x41, 0x00, 0x42]));
    const binRes = await api(readUrl(bin));
    assert.equal(binRes.status, 409);
    assert.equal(((await binRes.json()) as Record<string, unknown>).error, "binary");

    const latin1 = path.join(dir, "read-latin1.txt");
    fs.writeFileSync(latin1, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const encRes = await api(readUrl(latin1));
    assert.equal(encRes.status, 409);
    assert.equal(((await encRes.json()) as Record<string, unknown>).error, "unsupported-encoding");
  });

  it("keeps a BOM inside the text so a round trip is byte-identical", async () => {
    const target = path.join(dir, "read-bom.json");
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    fs.writeFileSync(target, bytes);
    const body = (await (await api(readUrl(target))).json()) as Record<string, unknown>;
    assert.equal(body.bom, true);
    assert.equal(body.content, "\uFEFF{}");
    const saved = (await (
      await write({ path: target, content: body.content, expectedHash: body.hash })
    ).json()) as Record<string, unknown>;
    assert.deepEqual(fs.readFileSync(target), bytes);
    assert.equal(saved.hash, body.hash);
  });

  it("the hash it answers is accepted by fs/write, so read-then-save never self-conflicts", async () => {
    const target = path.join(dir, "merge-target.json");
    fs.writeFileSync(target, '{\n  "a": 1\n}\n');
    const first = (await (await api(readUrl(target))).json()) as Record<string, unknown>;
    const save = await write({
      path: target,
      content: '{\n  "a": 1,\n  "b": 2\n}\n',
      expectedHash: first.hash,
    });
    assert.equal(save.status, 200);
    const second = (await (await api(readUrl(target))).json()) as Record<string, unknown>;
    assert.equal(second.content, '{\n  "a": 1,\n  "b": 2\n}\n');
    assert.notEqual(second.hash, first.hash);
  });

  it("requires an absolute path and GET", async () => {
    const relative = await api("/opencode2/fs/read?path=relative.txt");
    assert.equal(relative.status, 400);
    const missing = await api("/opencode2/fs/read");
    assert.equal(missing.status, 400);
    const post = await api(readUrl(path.join(dir, "readable.txt")), { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
  });
});
