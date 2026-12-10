import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionSummary } from "../webview-src/lib/rpc";
import {
  defaultOpenKey,
  folderKey,
  folderLabel,
  groupByActivity,
  groupByProject,
  rootSessions,
  sessionMatches,
  sortByUpdated,
} from "../webview-src/lib/sessionGroups";

const session = (
  id: string,
  directory: string,
  updated: number,
  extra: { parentID?: string; title?: string } = {},
): SessionSummary =>
  ({
    id,
    title: extra.title ?? id,
    parentID: extra.parentID,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated },
    location: { directory },
  }) as SessionSummary;

const ids = (groups: Array<{ sessions: SessionSummary[] }>): string[][] =>
  groups.map((group) => group.sessions.map((s) => s.id));

describe("sortByUpdated", () => {
  it("orders newest first without mutating the input", () => {
    const list = [session("a", "C:/p", 10), session("b", "C:/p", 30), session("c", "C:/p", 20)];
    assert.deepEqual(
      sortByUpdated(list).map((s) => s.id),
      ["b", "c", "a"],
    );
    assert.deepEqual(
      list.map((s) => s.id),
      ["a", "b", "c"],
    );
  });
});

describe("folderKey", () => {
  it("normalises separators and trailing slashes", () => {
    assert.equal(folderKey("D:\\projects\\Proj\\"), "D:/projects/Proj");
    assert.equal(folderKey("D:/projects/Proj"), "D:/projects/Proj");
  });
  it("folds a probe leaf into its parent", () => {
    assert.equal(folderKey("C:/Users/me/Temp/oc2-probe-9f2a1c"), "C:/Users/me/Temp");
  });
  it("keeps a probe leaf when it has no parent", () => {
    assert.equal(folderKey("oc2-probe-9f2a1c"), "oc2-probe-9f2a1c");
  });
  it("has a home for sessions without a directory", () => {
    assert.equal(folderKey("  "), "No folder");
    assert.equal(folderLabel("No folder"), "No folder");
  });
});

describe("folderLabel", () => {
  it("shows the last segment of the path", () => {
    assert.equal(
      folderLabel("D:/projects/Demo Project"),
      "Demo Project",
    );
  });
});

describe("rootSessions", () => {
  it("drops subagent child sessions", () => {
    const list = [session("root", "C:/p", 1), session("child", "C:/p", 2, { parentID: "root" })];
    assert.deepEqual(
      rootSessions(list).map((s) => s.id),
      ["root"],
    );
  });
});

describe("groupByProject", () => {
  it("groups by folder, newest-used group first, sessions newest first", () => {
    const list = [
      session("a1", "C:/alpha", 10),
      session("b1", "C:/beta", 40),
      session("a2", "C:/alpha", 30),
      session("c1", "C:/alpha/src", 5),
    ];
    const groups = groupByProject(list);
    assert.deepEqual(
      groups.map((g) => [g.key, g.sessions.length]),
      [
        ["C:/beta", 1],
        ["C:/alpha", 2],
        ["C:/alpha/src", 1],
      ],
    );
    assert.deepEqual(
      groups[1]?.sessions.map((s) => s.id),
      ["a2", "a1"],
    );
  });

  it("pins the workspace folder above newer projects", () => {
    const list = [session("home", "C:/work/app", 10), session("other", "C:/beta", 99)];
    const groups = groupByProject(list, "C:/work/app");
    assert.equal(groups[0]?.key, "C:/work/app");
    assert.equal(groups[1]?.key, "C:/beta");
  });

  it("pins a folder that contains the workspace directory", () => {
    const list = [session("nested", "C:/work/app", 10), session("other", "C:/beta", 99)];
    const groups = groupByProject(list, "C:/work");
    assert.equal(groups[0]?.key, "C:/work/app");
  });

  it("does not pin a sibling that only shares a prefix", () => {
    const list = [session("app", "C:/work/app", 10), session("app2", "C:/work/app2", 99)];
    const groups = groupByProject(list, "C:/work/app");
    assert.equal(groups[0]?.key, "C:/work/app");
    assert.equal(groups[1]?.key, "C:/work/app2");
  });

  it("keeps subagent runs out of the drawers", () => {
    const list = [session("root", "C:/p", 1), session("child", "C:/p", 9, { parentID: "root" })];
    assert.deepEqual(ids(groupByProject(list)), [["root"]]);
  });

  it("returns nothing for an empty list", () => {
    assert.deepEqual(groupByProject([]), []);
  });
});

describe("groupByActivity", () => {
  const now = new Date(2026, 9, 21, 12, 0, 0).getTime(); // Wed 21 Oct 2026, local noon
  const at = (days: number, hours = 0): number => now - days * 86_400_000 - hours * 3_600_000;

  it("uses coarse buckets rather than one heading per day", () => {
    const list = [
      session("today", "C:/p", at(0, 1)),
      session("yesterday", "C:/p", at(1)),
      session("week", "C:/p", at(4)),
      session("month1", "C:/p", at(10)),
      session("month2", "C:/p", at(29)),
      session("older", "C:/p", at(45)),
    ];
    const groups = groupByActivity(list, now);
    assert.deepEqual(
      groups.map((g) => [g.key, g.sessions.map((s) => s.id)]),
      [
        ["today", ["today"]],
        ["yesterday", ["yesterday"]],
        ["week", ["week"]],
        ["month", ["month1", "month2"]],
        ["older", ["older"]],
      ],
    );
  });

  it("drops empty buckets", () => {
    const groups = groupByActivity([session("old", "C:/p", at(90))], now);
    assert.deepEqual(
      groups.map((g) => g.key),
      ["older"],
    );
  });

  it("counts calendar days, not elapsed hours", () => {
    // 23:50 yesterday is one bucket away from 00:10 today, two hours apart.
    const late = new Date(2026, 9, 20, 23, 50, 0);
    const early = new Date(2026, 9, 21, 0, 10, 0);
    const groups = groupByActivity(
      [session("late", "C:/p", late.getTime()), session("early", "C:/p", early.getTime())],
      early.getTime(),
    );
    assert.deepEqual(
      groups.map((g) => [g.key, g.sessions.map((s) => s.id)]),
      [
        ["today", ["early"]],
        ["yesterday", ["late"]],
      ],
    );
  });
});

describe("defaultOpenKey", () => {
  const groups = groupByProject([session("a", "C:/alpha", 10), session("b", "C:/beta", 99)]);

  it("opens the group holding the last-opened session", () => {
    assert.equal(defaultOpenKey(groups, "a"), "C:/alpha");
  });
  it("falls back to the newest group", () => {
    assert.equal(defaultOpenKey(groups, "missing"), "C:/beta");
  });
  it("returns undefined when there is nothing to open", () => {
    assert.equal(defaultOpenKey([], "a"), undefined);
  });
});

describe("sessionMatches", () => {
  const s = session("ses_1", "D:/projects/Proj", 1, { title: "Fix archiving" });
  it("matches title, id or folder case-insensitively", () => {
    assert.equal(sessionMatches(s, "ARCHIV"), true);
    assert.equal(sessionMatches(s, "SES_1"), true);
    assert.equal(sessionMatches(s, "projects"), true);
    assert.equal(sessionMatches(s, "nope"), false);
  });
  it("matches everything when the query is blank", () => {
    assert.equal(sessionMatches(s, "   "), true);
  });
});
