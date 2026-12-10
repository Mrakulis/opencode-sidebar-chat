/**
 * Environment secrets (2.5.1), measured live by `scripts/context-routes-probe.mjs`:
 * the list answers `{ data: EnvSecretSummary[] }` where a summary carries
 * name/scope and NO value. The normalizer is the guarantee: even if a future
 * daemon put a value on the row, it cannot cross into the webview through
 * here, the same discipline `apiAdapter` applies to credential secrets.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { secretRows } from "../src/secretRows";

describe("secretRows", () => {
  it("maps the live envelope, keeping name and scope only", () => {
    const rows = secretRows({
      data: [
        {
          id: "sec_1",
          name: "OC2_PROBE_SECRET",
          scope: "global",
          timeCreated: 1796853515846,
          timeUpdated: 1796853515846,
        },
        {
          id: "sec_2",
          name: "PROJECT_TOKEN",
          scope: "project",
          projectID: "proj_1",
          timeCreated: 1,
          timeUpdated: 2,
        },
      ],
    });
    assert.deepEqual(rows, [
      {
        id: "sec_1",
        name: "OC2_PROBE_SECRET",
        scope: "global",
        timeCreated: 1796853515846,
        timeUpdated: 1796853515846,
      },
      {
        id: "sec_2",
        name: "PROJECT_TOKEN",
        scope: "project",
        projectID: "proj_1",
        timeCreated: 1,
        timeUpdated: 2,
      },
    ]);
  });

  it("never forwards a value, even if the daemon sent one", () => {
    const rows = secretRows([
      { id: "sec_1", name: "LEAKY", scope: "global", value: "hunter2", secret: "hunter2" },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(JSON.stringify(rows).includes("hunter2"), false);
  });

  it("accepts a bare array, because the envelope is a build detail", () => {
    const rows = secretRows([{ name: "BARE", scope: "project" }]);
    assert.deepEqual(rows, [{ name: "BARE", scope: "project" }]);
  });

  it("drops rows without a name and answers nothing for a non-list body", () => {
    assert.deepEqual(
      secretRows({ data: [{ scope: "global" }, null, "nope", { name: "ok" }] }).map((r) => r.name),
      ["ok"],
    );
    assert.deepEqual(secretRows(undefined), []);
    assert.deepEqual(secretRows({ data: {} }), []);
    assert.deepEqual(secretRows("text"), []);
  });

  it("treats an unknown scope as global rather than inventing one", () => {
    const [row] = secretRows([{ name: "ODD", scope: "workspace" }]);
    assert.equal(row?.scope, "global");
  });
});
