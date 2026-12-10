import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readConfigForMerge } from "../src/configDoc";

/**
 * `providers.saveSettings` merges into the user's config file. Reading used to
 * treat EVERY failure as "no file", so a locked file (Windows sharing
 * violation, EPERM) produced an empty base and the write replaced the whole
 * config with one provider's settings.
 */
describe("readConfigForMerge", () => {
  it("treats a missing file as an empty base", async () => {
    const result = await readConfigForMerge(() =>
      Promise.reject(Object.assign(new Error("nope"), { code: "ENOENT" })),
    );
    assert.equal(result, undefined);
  });

  it("rethrows any other read failure instead of silently starting empty", async () => {
    await assert.rejects(
      readConfigForMerge(() =>
        Promise.reject(Object.assign(new Error("locked"), { code: "EPERM" })),
      ),
      /locked/,
    );
  });

  it("returns the text when the read succeeds", async () => {
    assert.equal(await readConfigForMerge(() => Promise.resolve('{"a":1}')), '{"a":1}');
  });
});
