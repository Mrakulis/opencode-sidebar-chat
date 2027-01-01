import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { ensureLoopbackToken, loopbackTokenPath } from "../src/loopbackToken";

describe("ensureLoopbackToken", () => {
  it("creates a private token once and reuses the same value", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-loopback-"));
    try {
      const first = ensureLoopbackToken(dir);
      assert.match(first ?? "", /^[A-Za-z0-9_-]{32,}$/);
      const second = ensureLoopbackToken(dir);
      assert.equal(second, first);
      const stat = await fs.promises.stat(loopbackTokenPath(dir));
      if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined rather than throwing on an unusable storage path", () => {
    const dir = path.join(os.tmpdir(), `oc2-loopback-file-${Date.now()}`);
    fs.writeFileSync(dir, "not a directory");
    try {
      assert.equal(ensureLoopbackToken(dir), undefined);
    } finally {
      fs.rmSync(dir, { force: true });
    }
  });
});
