import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findHostServiceProcesses,
  matchServiceProcesses,
  readHostRegistration,
  redactCommandLine,
  type HostRun,
} from "../src/hostService";

/** A host runner backed by a command table; anything else fails to run. */
function runner(table: Record<string, string>): HostRun {
  return async (args) => {
    const key = args.join(" ");
    const found = table[key];
    if (found === undefined) return { ok: false, stdout: "" };
    return { ok: true, stdout: found };
  };
}

const REGISTRATION = JSON.stringify({
  url: "http://127.0.0.1:49374",
  password: "s3cret",
  version: "2.0.19",
  pid: 29948,
});

describe("readHostRegistration", () => {
  it("reads the first candidate the host can answer", async () => {
    const file = "/home/u/.local/state/opencode/service.json";
    const found = await readHostRegistration([file], runner({ [`cat ${file}`]: REGISTRATION }));
    assert.equal(found?.file, file);
    assert.equal(found?.text, REGISTRATION);
  });

  it("falls through to the next candidate when the first is missing", async () => {
    const missing = "/home/u/.var/app/id/state/opencode/service.json";
    const file = "/home/u/.local/state/opencode/service.json";
    const found = await readHostRegistration(
      [missing, file],
      runner({ [`cat ${file}`]: REGISTRATION }),
    );
    assert.equal(found?.file, file);
  });

  it("skips a half-written file instead of returning it", async () => {
    const file = "/home/u/.local/state/opencode/service.json";
    const found = await readHostRegistration(
      [file],
      runner({ [`cat ${file}`]: '{"url":"http://127.0' }),
    );
    assert.equal(found, undefined);
  });

  it("returns undefined when the host answers nothing usable", async () => {
    const found = await readHostRegistration(["/nope/service.json"], runner({}));
    assert.equal(found, undefined);
  });

  it("survives a runner that throws", async () => {
    const throwing: HostRun = async () => {
      throw new Error("no flatpak-spawn");
    };
    assert.equal(await readHostRegistration(["/x"], throwing), undefined);
  });
});

describe("matchServiceProcesses", () => {
  const ps = [
    "    1 /sbin/init",
    "  123 /usr/bin/node /home/u/.opencode/bin/opencode serve --service",
    "  124 flatpak-spawn --host opencode serve --service",
    "  125 /usr/bin/opencode serve --service --password=hunter2",
    "  126 /usr/bin/code /home/u/projects/opencode/serve --service-notes.md",
    "  127 grep -i opencode",
    "",
  ].join("\n");

  it("keeps real service processes and drops wrappers and lookalikes", () => {
    const matches = matchServiceProcesses(ps);
    assert.equal(matches.length, 2);
    assert.match(matches[0]!, /node \/home\/u\/\.opencode\/bin\/opencode serve --service/);
    assert.match(matches[1]!, /\/usr\/bin\/opencode serve/);
  });

  it("never returns a password in the clear", () => {
    const matches = matchServiceProcesses(ps);
    assert.equal(
      matches.some((line) => line.includes("hunter2")),
      false,
    );
    assert.match(matches[1]!, /--password=\*\*\*/);
  });

  it("respects the limit", () => {
    assert.equal(matchServiceProcesses(ps, 1).length, 1);
  });

  it("finds nothing in an unrelated process list", () => {
    assert.deepEqual(matchServiceProcesses("  1 /sbin/init\n  2 /usr/bin/code\n"), []);
  });
});

describe("redactCommandLine", () => {
  it("masks both argument forms", () => {
    assert.equal(
      redactCommandLine("opencode serve --password=abc"),
      "opencode serve --password=***",
    );
    assert.equal(
      redactCommandLine("opencode serve --password abc"),
      "opencode serve --password ***",
    );
  });

  it("leaves a line without a password alone", () => {
    assert.equal(redactCommandLine("opencode serve --service"), "opencode serve --service");
  });
});

describe("findHostServiceProcesses", () => {
  it("uses the first process-list command that runs", async () => {
    const found = await findHostServiceProcesses(
      runner({ "ps ax": "  123 opencode serve --service\n" }),
    );
    assert.equal(found.length, 1);
  });

  it("returns nothing when no process-list command runs", async () => {
    assert.deepEqual(await findHostServiceProcesses(runner({})), []);
  });
});
