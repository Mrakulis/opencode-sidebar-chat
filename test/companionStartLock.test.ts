import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { START_LOCK_FILE, START_LOCK_MS, acquireStartLock } from "../src/companionStartLock";
import type { StartLockFs } from "../src/companionStartLock";

/**
 * Two spawners deciding "nothing is running" inside the same second is what
 * produced 43 duplicate hosts across 73 launches (measured 2026-11-03). The
 * lock is the cross-process half of the fix, so its stale-steal rules matter:
 * too strict and a crash wedges the companion forever, too loose and peers
 * spawn together.
 */

const DIR = "/profile/globalStorage";
const FILE = path.join(DIR, START_LOCK_FILE);

class FakeFs implements StartLockFs {
  files = new Map<string, string>();
  mtimes = new Map<string, number>();

  createExclusive(file: string, content: string): boolean {
    if (this.files.has(file)) return false;
    this.files.set(file, content);
    return true;
  }

  read(file: string): string | undefined {
    return this.files.get(file);
  }

  mtimeMs(file: string): number | undefined {
    return this.mtimes.get(file);
  }

  rename(from: string, to: string): boolean {
    if (!this.files.has(from)) return false;
    this.files.set(to, this.files.get(from) ?? "");
    const mtime = this.mtimes.get(from);
    if (mtime !== undefined) this.mtimes.set(to, mtime);
    this.files.delete(from);
    this.mtimes.delete(from);
    return true;
  }

  remove(file: string): void {
    this.files.delete(file);
    this.mtimes.delete(file);
  }
}

const alive = (pid: number): boolean => pid !== 9999;
const dead = (): boolean => false;

describe("companion start lock", () => {
  it("lets exactly one process create the lock", () => {
    const fs = new FakeFs();
    const first = acquireStartLock(DIR, 100, 1_000, fs, alive);
    const second = acquireStartLock(DIR, 101, 1_000, fs, alive);

    assert.equal(first.acquired, true);
    assert.equal(second.acquired, false);
    assert.equal(second.acquired === false ? second.holder : undefined, 100);
    assert.equal(fs.files.get(FILE), JSON.stringify({ pid: 100, at: 1_000 }));
  });

  it("frees the lock when the holder releases it", () => {
    const fs = new FakeFs();
    const first = acquireStartLock(DIR, 100, 1_000, fs, alive);
    assert.equal(first.acquired, true);
    if (!first.acquired) return;

    first.release();
    assert.equal(fs.files.has(FILE), false);
    assert.equal(acquireStartLock(DIR, 101, 1_100, fs, alive).acquired, true);
  });

  it("steals a lock whose holder is gone", () => {
    const fs = new FakeFs();
    acquireStartLock(DIR, 9999, 1_000, fs, dead);

    const next = acquireStartLock(DIR, 101, 1_100, fs, alive);
    assert.equal(next.acquired, true);
    assert.equal(fs.files.get(FILE), JSON.stringify({ pid: 101, at: 1_100 }));
  });

  it("steals a lock a live holder has held far longer than a start can take", () => {
    const fs = new FakeFs();
    acquireStartLock(DIR, 100, 1_000, fs, alive);

    const early = acquireStartLock(DIR, 101, 1_000 + START_LOCK_MS - 1, fs, alive);
    assert.equal(early.acquired, false);

    const late = acquireStartLock(DIR, 101, 1_000 + START_LOCK_MS, fs, alive);
    assert.equal(late.acquired, true);
  });

  it("treats a just-created but unwritten file as held, and an old one as stale", () => {
    const fresh = new FakeFs();
    fresh.files.set(FILE, "");
    fresh.mtimes.set(FILE, 5_000);
    assert.equal(acquireStartLock(DIR, 101, 5_200, fresh, alive).acquired, false);

    const old = new FakeFs();
    old.files.set(FILE, "not json");
    old.mtimes.set(FILE, 5_000);
    assert.equal(acquireStartLock(DIR, 101, 5_000 + START_LOCK_MS, old, alive).acquired, true);
  });

  it("does not delete a lock a peer has since taken", () => {
    const fs = new FakeFs();
    const first = acquireStartLock(DIR, 100, 1_000, fs, alive);
    assert.equal(first.acquired, true);
    if (!first.acquired) return;

    // The peer stole it (holder is our pid but the record was replaced), then
    // our own release must leave the peer's lock alone.
    fs.files.set(FILE, JSON.stringify({ pid: 101, at: 1_100 }));
    first.release();
    assert.equal(fs.files.get(FILE), JSON.stringify({ pid: 101, at: 1_100 }));
  });
});
