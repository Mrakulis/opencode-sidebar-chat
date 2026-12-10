import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anyRunning,
  mergeShellRows,
  outputTail,
  shellAge,
  shellCommandOf,
  shellMeta,
  shellStatus,
  type ShellRow,
} from "../webview-src/lib/shells";

describe("shellCommandOf", () => {
  it("reads the command in either server spelling", () => {
    assert.equal(shellCommandOf({ command: "npm test" }), "npm test");
    assert.equal(shellCommandOf({ cmd: "echo hi" }), "echo hi");
  });
  it("prefers command and ignores a non-string or absent value", () => {
    assert.equal(shellCommandOf({ command: "a", cmd: "b" }), "a");
    assert.equal(shellCommandOf({ command: 42 }), undefined);
    assert.equal(shellCommandOf({}), undefined);
    assert.equal(shellCommandOf(undefined), undefined);
  });
});

describe("shellStatus", () => {
  it("maps the four server statuses", () => {
    assert.deepEqual(shellStatus({ status: "running" }), { label: "running", tone: "ok" });
    assert.deepEqual(shellStatus({ status: "timeout" }), { label: "timed out", tone: "warn" });
    assert.deepEqual(shellStatus({ status: "killed" }), { label: "stopped", tone: "warn" });
    assert.deepEqual(shellStatus({ status: "exited", exit: 0 }), {
      label: "exited",
      tone: "dim",
    });
  });
  it("flags a non-zero exit as a failure", () => {
    assert.deepEqual(shellStatus({ status: "exited", exit: 2 }), {
      label: "exited 2",
      tone: "err",
    });
  });
  it("never invents a status it does not know", () => {
    assert.deepEqual(shellStatus({ status: "quantum" }), { label: "quantum", tone: "dim" });
    assert.deepEqual(shellStatus({}), { label: "unknown", tone: "dim" });
  });
});

describe("mergeShellRows", () => {
  it("keeps a command the server stopped listing, and reports it once", () => {
    const known: ShellRow[] = [
      { id: "a", status: "exited", command: "echo hi" },
      { id: "b", status: "running", command: "npm test" },
    ];
    const { rows, vanished } = mergeShellRows(known, []);
    assert.deepEqual(vanished, ["b"]); // 'a' was already finished
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.gone, true);
    assert.equal(rows[1]?.gone, true);
    assert.equal(rows[1]?.status, "running"); // status only changes if we refetch it
  });

  it("does not re-report a shell that is still running", () => {
    const known: ShellRow[] = [{ id: "a", status: "running" }];
    const live: ShellRow[] = [{ id: "a", status: "running", pid: 5 }];
    const { rows, vanished } = mergeShellRows(known, live);
    assert.deepEqual(vanished, []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.pid, 5); // live data wins
    assert.equal(rows[0]?.gone, undefined);
  });

  it("ignores rows without ids and keeps live order", () => {
    const known: ShellRow[] = [{ status: "running" }, { id: "old", status: "exited" }];
    const live: ShellRow[] = [{ id: "new", status: "running" }];
    const { rows } = mergeShellRows(known, live);
    assert.deepEqual(
      rows.map((r) => r.id),
      ["new", "old"],
    );
  });
});

describe("shellStatus with a vanished row", () => {
  it("says finished rather than pretending to know the exit code", () => {
    assert.deepEqual(shellStatus({ status: "running", gone: true }), {
      label: "running",
      tone: "ok",
    });
    assert.deepEqual(shellStatus({ gone: true }), { label: "finished", tone: "dim" });
  });
});

describe("shellAge", () => {
  const now = 1_000_000_000;
  it("scales from seconds to days", () => {
    assert.equal(shellAge(now - 12_000, now), "12s");
    assert.equal(shellAge(now - 4 * 60_000, now), "4m");
    assert.equal(shellAge(now - 3 * 3_600_000, now), "3h");
    assert.equal(shellAge(now - 2 * 86_400_000, now), "2d");
  });
  it("returns nothing without a usable timestamp", () => {
    assert.equal(shellAge(undefined, now), "");
    assert.equal(shellAge(Number.NaN, now), "");
  });
  it("clamps a clock skew instead of showing a negative age", () => {
    assert.equal(shellAge(now + 5_000, now), "0s");
  });
});

describe("anyRunning", () => {
  it("is true only while something runs", () => {
    assert.equal(anyRunning([{ status: "exited" }, { status: "running" }]), true);
    assert.equal(anyRunning([{ status: "exited" }, { status: "killed" }]), false);
    assert.equal(anyRunning([]), false);
  });
});

describe("outputTail", () => {
  it("keeps the tail and says how much was dropped", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
    const out = outputTail(text, 3);
    assert.match(out, /7 earlier lines omitted/);
    assert.match(out, /line 9$/);
    assert.doesNotMatch(out, /line 6\n/);
  });
  it("leaves short output untouched", () => {
    assert.equal(outputTail("a\nb", 5), "a\nb");
    assert.equal(outputTail("", 5), "");
  });
});

describe("shellMeta", () => {
  it("joins cwd, pid and age", () => {
    const row: ShellRow = { cwd: "E:\\proj", pid: 42, time: { started: 999_000 } };
    const meta = shellMeta(row, 1_000_000);
    assert.equal(meta, "E:\\proj · pid 42 · 1s");
  });
  it("omits what the server did not report", () => {
    assert.equal(shellMeta({}, 1_000_000), "");
  });
});
