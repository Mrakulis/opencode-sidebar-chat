import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { persistDisabled, readDisabledMarker, type MinimalLogger } from "../src/companionSettings";

/**
 * `persistDisabled` is the guarantee that tray "Disable companion" and the
 * extension checkbox cannot disagree: the tray must write the setting off, or
 * the next VS Code window would silently restart what the user just disabled.
 *
 * Settings files are JSONC (comments + trailing commas), so a naive
 * `JSON.parse` round-trip would destroy user formatting — these tests assert
 * the targeted rewrite preserves everything except the one boolean.
 */

const silent: MinimalLogger = {
  info: () => undefined,
  debug: () => undefined,
  error: () => undefined,
};

/** `node:fs` satisfies the injected subset used by persistDisabled. */
const nodeFs = {
  existsSync: (p: string): boolean => fs.existsSync(p),
  readFileSync: (p: string, enc: "utf8"): string => fs.readFileSync(p, enc),
  writeFileSync: (p: string, data: string, enc: "utf8"): void => fs.writeFileSync(p, data, enc),
  mkdirSync: (p: string, opts: { recursive: boolean }): unknown => fs.mkdirSync(p, opts),
};

function persist(file: string, now?: number): boolean {
  return persistDisabled(file, silent, nodeFs, now);
}

function write(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-persist-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, contents, "utf8");
  return file;
}

function cleanup(file: string): void {
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}

test("persistDisabled flips a nested JSONC block without touching comments", () => {
  const raw = `{
  // My editor settings
  "editor.fontSize": 14,
  "opencode2.server": {
    "listenEnabled": true,
    "listenPort": 12496,
    // keep this comment
    "listenHostname": "0.0.0.0",
  },
  "workbench.colorTheme": "Default Dark+",
}`;
  const file = write(raw);
  try {
    assert.equal(persist(file), true);
    const out = fs.readFileSync(file, "utf8");
    assert.match(out, /"listenEnabled": false/);
    // Comments, unrelated keys and trailing commas must survive verbatim.
    assert.match(out, /\/\/ keep this comment/);
    assert.match(out, /\/\/ My editor settings/);
    assert.match(out, /"listenPort": 12496/);
    assert.match(out, /"workbench\.colorTheme": "Default Dark\+"/);
    assert.match(out, /"listenHostname": "0\.0\.0\.0",\n  \},/);
  } finally {
    cleanup(file);
  }
});

test("persistDisabled handles the flat dotted key form", () => {
  const file = write(`{\n  "opencode2.server.listenEnabled": true,\n  "editor.fontSize": 13\n}`);
  try {
    assert.equal(persist(file), true);
    const out = fs.readFileSync(file, "utf8");
    assert.match(out, /"opencode2\.server\.listenEnabled": false/);
    assert.match(out, /"editor\.fontSize": 13/);
  } finally {
    cleanup(file);
  }
});

test("persistDisabled inserts the key when it is absent entirely", () => {
  const file = write(`{\n  "editor.fontSize": 13\n}`);
  try {
    assert.equal(persist(file), true);
    const out = fs.readFileSync(file, "utf8");
    assert.match(out, /"opencode2\.server\.listenEnabled": false/);
    // Insertion must stay inside the object, before the final brace.
    assert.ok(out.lastIndexOf("}") > out.indexOf("listenEnabled"));
    assert.match(out, /"editor\.fontSize": 13/);
  } finally {
    cleanup(file);
  }
});

test("persistDisabled returns false and logs when the write fails", () => {
  const file = write(`{\n  "opencode2.server.listenEnabled": true\n}`);
  const errors: string[] = [];
  const failingFs = {
    ...nodeFs,
    writeFileSync: (): void => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    },
  };
  try {
    const ok = persistDisabled(
      file,
      { ...silent, error: (message: string) => errors.push(message) },
      failingFs,
    );
    assert.equal(ok, false);
    assert.ok(errors.length > 0);
  } finally {
    cleanup(file);
  }
});

test("persistDisabled creates a settings file when none exists", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-persist-"));
  const file = path.join(dir, "nested", "settings.json");
  try {
    assert.equal(persist(file), true);
    assert.equal(
      JSON.parse(fs.readFileSync(file, "utf8"))["opencode2.server.listenEnabled"],
      false,
    );
  } finally {
    cleanup(file);
  }
});

test("persistDisabled is idempotent and preserves already-false values", () => {
  const file = write(`{\n  "opencode2.server": {\n    "listenEnabled": false\n  }\n}`);
  try {
    persist(file, 111);
    const once = fs.readFileSync(file, "utf8");
    persist(file, 111);
    const twice = fs.readFileSync(file, "utf8");
    assert.equal(once, twice);
    assert.match(once, /"listenEnabled": false/);
  } finally {
    cleanup(file);
  }
});

test("persistDisabled stamps when the disable happened, exactly once", () => {
  // The extension adopts the tray's choice only when it is newer than the last
  // explicit VS Code change, so the timestamp is part of the contract.
  const file = write(`{\n  "opencode2.server.listenEnabled": true\n}`);
  try {
    persist(file, 111);
    assert.match(fs.readFileSync(file, "utf8"), /"opencode2\.companion\.disabledAt": 111/);
    persist(file, 222);
    const out = fs.readFileSync(file, "utf8");
    assert.match(out, /"opencode2\.companion\.disabledAt": 222/);
    assert.equal(out.match(/disabledAt/g)?.length, 1);
  } finally {
    cleanup(file);
  }
});

test("readDisabledMarker ignores absent, stale and unparseable markers", () => {
  const file = write(`{\n  "opencode2.companion.disabledAt": 500\n}`);
  try {
    assert.equal(readDisabledMarker(file, nodeFs, 100), 500);
    // Already adopted (lastSeen at or after the marker): never adopt twice, or
    // the next window would undo a re-enable.
    assert.equal(readDisabledMarker(file, nodeFs, 500), undefined);
    assert.equal(readDisabledMarker(file, nodeFs, 900), undefined);
  } finally {
    cleanup(file);
  }
  const plain = write(`{\n  "opencode2.server.listenEnabled": false\n}`);
  try {
    assert.equal(readDisabledMarker(plain, nodeFs), undefined);
  } finally {
    cleanup(plain);
  }
  assert.equal(
    readDisabledMarker(path.join(os.tmpdir(), "oc2-absent-settings.json"), nodeFs),
    undefined,
  );
});

test("persisted output stays parseable after comment stripping", () => {
  // Guards against producing malformed JSONC that VS Code would reject.
  const file = write(`{\n  "opencode2.server": {\n    "listenEnabled": true,\n  },\n}`);
  try {
    persist(file);
    const out = fs.readFileSync(file, "utf8");
    const stripped = out.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
    assert.doesNotThrow(() => JSON.parse(stripped));
  } finally {
    cleanup(file);
  }
});
