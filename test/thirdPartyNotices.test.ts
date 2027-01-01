import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const notices = fs.readFileSync(path.join(root, "THIRD-PARTY-NOTICES"), "utf8");

describe("THIRD-PARTY-NOTICES", () => {
  it("matches the installed dependency tree", () => {
    execFileSync(process.execPath, ["scripts/gen-third-party-notices.mjs", "--check"], {
      cwd: root,
      stdio: "pipe",
    });
  });

  it("reproduces a full license text for every shipped package", () => {
    const header = /^={80}\r?\n(.+) (\d+\.\d+\.\d+\S*) - (.+)\r?\n={80}$/gm;
    const matches = [...notices.matchAll(header)];
    assert.ok(matches.length >= 22, `expected at least 22 package sections, got ${matches.length}`);
    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      if (current === undefined) continue;
      const start = (current.index ?? 0) + current[0].length;
      const next = matches[i + 1];
      const end = next !== undefined ? (next.index ?? notices.length) : notices.length;
      const body = notices.slice(start, end).trim();
      assert.ok(
        body.length > 500,
        `${current[1]} should carry its full license text, got ${body.length} chars`,
      );
    }
  });

  it("includes license texts that are not shipped in the npm package", () => {
    assert.ok(notices.includes("Copyright (c) 2009 Kazuhiko Arase"));
    assert.ok(notices.includes("Copyright (c) 2025 opencode"));
    assert.ok(notices.includes("Copyright (c) 2026 opentunnel"));
    assert.ok(!notices.includes("Full license texts are available in the upstream packages"));
  });

  it("carries both dompurify license texts", () => {
    assert.ok(notices.includes("Apache License"));
    assert.ok(notices.includes("Mozilla Public License Version 2.0"));
  });
});
