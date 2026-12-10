import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { isInside, pickConfigPath } from "../src/configDoc";

const WS = path.resolve("C:/work/project");
const HOME = path.resolve("C:/home/u");

describe("isInside", () => {
  it("accepts the directory itself and its children", () => {
    assert.equal(isInside(path.join(WS, "opencode.json"), WS), true);
    assert.equal(isInside(path.join(WS, ".opencode", "opencode.json"), WS), true);
  });
  it("rejects a sibling with a shared prefix", () => {
    assert.equal(isInside(path.resolve("C:/work/project-other/opencode.json"), WS), false);
  });
});

describe("pickConfigPath", () => {
  it("prefers the innermost document inside the workspace for project scope", () => {
    const docs = [
      { path: path.join(WS, "opencode.json"), info: {} },
      { path: path.join(WS, ".opencode", "opencode.json"), info: {} },
      { path: path.join(HOME, ".config", "opencode", "opencode.json"), info: {} },
    ];
    const picked = pickConfigPath(docs, "project", WS, HOME);
    assert.equal(picked.path, path.join(WS, ".opencode", "opencode.json"));
    assert.equal(picked.existing, true);
  });

  it("prefers a document outside the workspace for global scope", () => {
    const global = path.join(HOME, ".config", "opencode", "opencode.json");
    const docs = [
      { path: path.join(WS, "opencode.json"), info: {} },
      { path: global, info: {} },
    ];
    const picked = pickConfigPath(docs, "global", WS, HOME);
    assert.equal(picked.path, global);
    assert.equal(picked.existing, true);
  });

  it("falls back to the conventional project path when nothing is loaded", () => {
    const picked = pickConfigPath([], "project", WS, HOME);
    assert.equal(picked.path, path.join(WS, ".opencode", "opencode.json"));
    assert.equal(picked.existing, false);
  });

  it("falls back to ~/.config/opencode/opencode.json when nothing is loaded", () => {
    const picked = pickConfigPath([], "global", WS, HOME);
    assert.equal(picked.path, path.join(HOME, ".config", "opencode", "opencode.json"));
    assert.equal(picked.existing, false);
  });

  it("treats every document as global when there is no workspace", () => {
    const global = path.join(HOME, ".config", "opencode", "opencode.json");
    const picked = pickConfigPath([{ path: global, info: {} }], "global", undefined, HOME);
    assert.equal(picked.path, global);
  });

  it("ignores directory markers with no path", () => {
    const picked = pickConfigPath([{ path: "", info: {} }], "global", WS, HOME);
    assert.equal(picked.existing, false);
  });
});
