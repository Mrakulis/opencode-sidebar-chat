/**
 * Cross-process "someone is already starting the companion host" lock.
 *
 * Why this exists: `CompanionHostSupervisor.sync()` is a check-then-spawn, and
 * the only check is an HTTP probe for a *running* host. Every VS Code window
 * runs the same reconcile on activation, and the login item spawns without
 * asking at all, so two or three spawners can all probe a free port inside the
 * same second and all decide to start a host (measured 2026-11-03: 43 extra
 * hosts across 73 real launches, bursts of 2 to 6).
 *
 * The lock is deliberately short-lived and self-healing:
 *  - it is created with `wx`, so exactly one process can win the create;
 *  - it names its holder, so a live holder means "a peer is spawning right now,
 *    leave it alone";
 *  - it is stolen once the holder is gone or the lock is older than
 *    `START_LOCK_MS`, so a crash mid-spawn can never wedge the companion
 *    permanently.
 *
 * Nothing here may import `vscode`, and the filesystem arrives as a parameter
 * so the decision logic is unit-testable (same shape as `persistDisabled`).
 */

import * as nodeFs from "node:fs";
import * as path from "node:path";
import { isProcessAlive } from "./companionSettings";

/** Lock file name inside the profile's runtime directory. */
export const START_LOCK_FILE = "companion.start.lock";

/**
 * How long a lock may be held before it is considered abandoned.
 *
 * Must exceed the supervisor's own bounded spawn wait (spawn plus 20 readiness
 * polls of 250 ms, i.e. about 5 s) with room for a slow cold start.
 */
export const START_LOCK_MS = 30_000;

/** The filesystem surface the lock needs; injected so tests can fake it. */
export interface StartLockFs {
  /** Create the file only when it does not exist. False when it already exists. */
  createExclusive(file: string, content: string): boolean;
  /** File contents, or undefined when it cannot be read. */
  read(file: string): string | undefined;
  /** Last-modified time in epoch ms, or undefined when it cannot be read. */
  mtimeMs(file: string): number | undefined;
  /** Move a file aside; false when the source is missing or the move fails. */
  rename(from: string, to: string): boolean;
  /** Best-effort delete. */
  remove(file: string): void;
}

/** Real filesystem, used by the supervisor. */
export function nodeStartLockFs(): StartLockFs {
  return {
    createExclusive(file, content) {
      try {
        nodeFs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EEXIST") return false;
        throw error;
      }
    },
    read(file) {
      try {
        return nodeFs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    mtimeMs(file) {
      try {
        return nodeFs.statSync(file).mtimeMs;
      } catch {
        return undefined;
      }
    },
    rename(from, to) {
      try {
        nodeFs.renameSync(from, to);
        return true;
      } catch {
        return false;
      }
    },
    remove(file) {
      try {
        nodeFs.rmSync(file, { force: true });
      } catch {
        /* nothing to clear */
      }
    },
  };
}

/** What we could learn about an existing lock. */
interface LockRecord {
  pid?: number;
  at?: number;
}

function parseRecord(raw: string | undefined): LockRecord {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return {
      pid: typeof record.pid === "number" ? record.pid : undefined,
      at: typeof record.at === "number" ? record.at : undefined,
    };
  } catch {
    return {};
  }
}

export type StartLock =
  | {
      acquired: true;
      /**
       * Give the lock back. Removes the file only when it still names us, so a
       * slow release cannot delete a peer's freshly stolen lock.
       */
      release: () => void;
    }
  | {
      acquired: false;
      /** Pid of the process that holds it, when the record named one. */
      holder?: number;
    };

/**
 * Try to take the start lock for this process.
 *
 * `dir` is the profile runtime directory (the same place as `companion.json`).
 * A held lock answers `acquired: false` and the caller must not spawn: a peer
 * is already doing exactly that.
 */
export function acquireStartLock(
  dir: string,
  pid: number,
  now: number,
  fs: StartLockFs = nodeStartLockFs(),
  alive: (pid: number) => boolean = isProcessAlive,
): StartLock {
  const file = path.join(dir, START_LOCK_FILE);
  const take = (): StartLock => {
    const content = JSON.stringify({ pid, at: now });
    if (!fs.createExclusive(file, content)) return { acquired: false };
    return {
      acquired: true,
      release: () => {
        const held = parseRecord(fs.read(file));
        if (held.pid !== undefined && held.pid !== pid) return;
        fs.remove(file);
      },
    };
  };

  const first = take();
  if (first.acquired) return first;

  // Someone holds it. A live holder is spawning right now; an unreadable record
  // falls back to the file's age, because an empty file is the one-moment gap
  // between `wx` create and the write that follows it.
  const staleRaw = fs.read(file);
  const record = parseRecord(staleRaw);
  const since = record.at ?? fs.mtimeMs(file) ?? 0;
  const fresh = since > 0 && now - since < START_LOCK_MS;
  if (record.pid !== undefined) {
    if (alive(record.pid) && fresh) return { acquired: false, holder: record.pid };
  } else if (fresh) {
    return { acquired: false };
  }

  // Stale: the holder died, or it has been "starting" far longer than a start
  // can take. Move the exact record we judged aside atomically, then confirm it
  // is still that record; if a peer created a fresh lock in between, restore
  // it instead of deleting it, so two stealers cannot both win.
  const aside = `${file}.stale-${pid}-${now}-${++stealSequence}`;
  if (!fs.rename(file, aside)) {
    const retry = take();
    if (retry.acquired) return retry;
    const current = parseRecord(fs.read(file));
    return { acquired: false, ...(current.pid !== undefined ? { holder: current.pid } : {}) };
  }
  const moved = fs.read(aside);
  if (staleRaw !== undefined && moved !== staleRaw) {
    fs.createExclusive(file, moved ?? "");
    fs.remove(aside);
    const current = parseRecord(fs.read(file));
    return { acquired: false, ...(current.pid !== undefined ? { holder: current.pid } : {}) };
  }
  fs.remove(aside);
  const second = take();
  if (second.acquired) return second;
  const again = parseRecord(fs.read(file));
  return { acquired: false, ...(again.pid !== undefined ? { holder: again.pid } : {}) };
}

/** Unique suffix for a moved-aside stale lock within this process. */
let stealSequence = 0;
