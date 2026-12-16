import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  normalizeHash,
  planFsDelete,
  planFsPath,
  planFsRename,
  planFsWrite,
  sha256Bytes,
} from "../src/fsPlan";

/**
 * `fsPlan` backs the companion's file workspace routes. The planners mirror
 * `planMkdir` (non-empty, absolute, canonicalized) and `sha256Bytes` covers the
 * write hash. The `binary`, `bom`, `crlf` and `encoding` field rules are defined
 * by the companion's streaming `inspectFile` and asserted end-to-end through the
 * real routes in `companionFs.test.ts`, so the Android app and the server cannot
 * drift on what those names mean.
 */
describe("planFsPath", () => {
  const winOnly = { skip: process.platform !== "win32" };

  it("rejects non-string and blank input", () => {
    for (const input of [undefined, null, 42, {}, [], "", "   "]) {
      const plan = planFsPath(input);
      assert.equal(plan.ok, false);
      assert.equal(plan.error, "path must be a non-empty string");
    }
  });

  it("rejects relative paths", () => {
    for (const input of ["foo", "foo/bar", "./foo", "C:foo"]) {
      const plan = planFsPath(input);
      assert.equal(plan.ok, false);
      assert.equal(plan.error, "path must be absolute");
    }
  });

  it("uppercases a win32 drive letter", winOnly, () => {
    assert.equal(planFsPath("e:\\projects\\a.txt").path, "E:\\projects\\a.txt");
  });

  it("trims and normalizes", () => {
    if (process.platform === "win32") {
      assert.equal(planFsPath("  e:/projects/old/../a.txt  ").path, "E:\\projects\\a.txt");
    } else {
      // canonicalizeDirectory only normalizes on win32 (the drive-case P0);
      // elsewhere it is identity, so only the trim is asserted here.
      assert.equal(planFsPath("  /home/u/a.txt  ").path, "/home/u/a.txt");
    }
  });
});

describe("normalizeHash", () => {
  it("accepts the prefixed and bare forms, case-insensitively", () => {
    const hex = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    assert.equal(normalizeHash(`sha256:${hex}`), `sha256:${hex}`);
    assert.equal(normalizeHash(hex), `sha256:${hex}`);
    assert.equal(normalizeHash(`SHA256:${hex.toUpperCase()}`), `sha256:${hex}`);
    assert.equal(normalizeHash(`  sha256:${hex}  `), `sha256:${hex}`);
  });

  it("rejects anything else", () => {
    for (const bad of ["", "sha256:", "deadbeef", "sha256:xyz", "0".repeat(63)]) {
      assert.equal(normalizeHash(bad), undefined, `${bad} should be rejected`);
    }
  });
});

describe("planFsWrite", () => {
  it("rejects a non-object body", () => {
    for (const bad of [undefined, null, "x", 7, []]) {
      assert.equal(planFsWrite(bad).ok, false);
    }
  });

  it("requires a string content but allows the empty string", () => {
    const missing = planFsWrite({ path: "/tmp/a.txt" });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? "", /content must be a string/);

    const empty = planFsWrite({ path: "/tmp/a.txt", content: "" });
    assert.equal(empty.ok, true);
    assert.equal(empty.content, "");
  });

  it("only treats literal true as allowCreate", () => {
    const asString = planFsWrite({ path: "/tmp/a.txt", content: "x", allowCreate: "true" });
    assert.equal(asString.allowCreate, false);
    const yes = planFsWrite({ path: "/tmp/a.txt", content: "x", allowCreate: true });
    assert.equal(yes.allowCreate, true);
  });

  it("normalizes a supplied expectedHash and rejects a malformed one", () => {
    const hex = "0".repeat(64);
    assert.equal(
      planFsWrite({ path: "/tmp/a.txt", content: "", expectedHash: hex }).expectedHash,
      `sha256:${hex}`,
    );
    const bad = planFsWrite({ path: "/tmp/a.txt", content: "", expectedHash: "nope" });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /expectedHash/);
  });

  it("rejects a relative path with the documented error", () => {
    const plan = planFsWrite({ path: "a.txt", content: "" });
    assert.equal(plan.error, "path must be absolute");
  });
});

describe("planFsRename", () => {
  it("requires both absolute paths", () => {
    const from = process.platform === "win32" ? "C:\\tmp\\a" : "/tmp/a";
    const to = process.platform === "win32" ? "C:\\tmp\\b" : "/tmp/b";
    assert.match(planFsRename({ from: "a", to }).error ?? "", /from must be absolute/);
    assert.match(planFsRename({ from, to: "b" }).error ?? "", /to must be absolute/);
    const ok = planFsRename({ from, to });
    assert.equal(ok.ok, true);
    assert.equal(ok.from, from);
    assert.equal(ok.to, to);
  });
});

describe("planFsDelete", () => {
  it("requires confirm:true", () => {
    assert.equal(planFsDelete({ path: "/tmp/a" }).error, "confirmation-required");
    assert.equal(planFsDelete({ path: "/tmp/a", confirm: "true" }).error, "confirmation-required");
    assert.equal(planFsDelete({ path: "/tmp/a", confirm: true }).ok, true);
  });

  it("reports recursive only for literal true", () => {
    assert.equal(planFsDelete({ path: "/tmp/a", confirm: true }).recursive, false);
    assert.equal(planFsDelete({ path: "/tmp/a", confirm: true, recursive: 1 }).recursive, false);
    assert.equal(planFsDelete({ path: "/tmp/a", confirm: true, recursive: true }).recursive, true);
  });

  it("refuses to delete a filesystem root", () => {
    const root = path.parse(process.cwd()).root;
    const plan = planFsDelete({ path: root, confirm: true, recursive: true });
    assert.equal(plan.ok, false);
    assert.equal(plan.recursive, false);
    assert.match(plan.error ?? "", /filesystem root/);
  });
});

describe("byte inspection", () => {
  it("hashes raw bytes", () => {
    assert.equal(
      sha256Bytes(Buffer.from("abc")),
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
