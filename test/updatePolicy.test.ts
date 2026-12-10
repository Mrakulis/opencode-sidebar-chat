import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as os from "node:os";
import * as path from "node:path";
import {
  automaticUpdateMode,
  decodeUpdatePolicy,
  parseJsonc,
  resolveUpdatePolicy,
  updatePolicyConfigDirs,
  updatePolicyFiles,
} from "../src/updatePolicy";

/**
 * The CLI's `update` policy is the switch the terminal UI obeys, so reading it
 * the same way is what "the extension behaves like the TUI" means. The
 * precedence rules are pinned here because a wrong read either ignores a
 * user's disable or updates when they asked to be told only.
 */
describe("parseJsonc", () => {
  it("drops line and block comments", () => {
    const text = `{
      // the policy
      "update": "auto", /* inline */
      "theme": "dark"
    }`;
    assert.deepEqual(parseJsonc(text), { update: "auto", theme: "dark" });
  });

  it("allows trailing commas in both containers", () => {
    assert.deepEqual(parseJsonc('{ "update": "notify", }'), { update: "notify" });
    assert.deepEqual(parseJsonc('{ "list": [1, 2,], }'), { list: [1, 2] });
  });

  it("leaves comment-like characters inside strings alone", () => {
    const text = '{ "url": "https://opencode.ai//v2", "note": "/* not a comment */" }';
    assert.deepEqual(parseJsonc(text), {
      url: "https://opencode.ai//v2",
      note: "/* not a comment */",
    });
  });

  it("answers undefined for malformed JSON instead of throwing", () => {
    assert.equal(parseJsonc("{ update: "), undefined);
  });
});

describe("decodeUpdatePolicy", () => {
  it("reads the three policies", () => {
    assert.equal(decodeUpdatePolicy('{"update":"disable"}'), "disable");
    assert.equal(decodeUpdatePolicy('{"update":"notify"}'), "notify");
    assert.equal(decodeUpdatePolicy('{"update":"auto"}'), "auto");
  });

  it("reads the legacy autoupdate key", () => {
    assert.equal(decodeUpdatePolicy('{"autoupdate": false}'), "disable");
    assert.equal(decodeUpdatePolicy('{"autoupdate": "notify"}'), "notify");
    assert.equal(decodeUpdatePolicy('{"autoupdate": true}'), "auto");
  });

  it("lets update win over autoupdate, including when it is invalid", () => {
    assert.equal(decodeUpdatePolicy('{"update":"disable","autoupdate":true}'), "disable");
    // Upstream returns nothing rather than falling through to the legacy key.
    assert.equal(decodeUpdatePolicy('{"update":"sometimes","autoupdate":true}'), undefined);
    assert.equal(decodeUpdatePolicy('{"update":1,"autoupdate":true}'), undefined);
  });

  it("has no opinion when the document says nothing", () => {
    assert.equal(decodeUpdatePolicy("{}"), undefined);
    assert.equal(decodeUpdatePolicy('{"theme":"dark"}'), undefined);
    assert.equal(decodeUpdatePolicy("[]"), undefined);
    assert.equal(decodeUpdatePolicy("not json"), undefined);
  });
});

describe("resolveUpdatePolicy", () => {
  it("takes the last document that answers", () => {
    assert.equal(resolveUpdatePolicy(['{"update":"disable"}', undefined, '{"update":"auto"}']), "auto");
    assert.equal(resolveUpdatePolicy(['{"update":"auto"}', '{"update":"disable"}', undefined]), "disable");
  });

  it("skips documents without a policy", () => {
    assert.equal(resolveUpdatePolicy([undefined, "{}", '{"update":"notify"}']), "notify");
  });

  it("answers undefined when nothing states one", () => {
    assert.equal(resolveUpdatePolicy([undefined, "{}"]), undefined);
    assert.equal(resolveUpdatePolicy([]), undefined);
  });
});

describe("updatePolicyFiles", () => {
  it("reads the same three names in the same order as the CLI", () => {
    const files = updatePolicyFiles("/home/me/.config/opencode");
    assert.deepEqual(
      files.map((file) => file.split(/[\\/]/).pop()),
      ["config.json", "opencode.json", "opencode.jsonc"],
    );
  });
});

describe("updatePolicyConfigDirs", () => {
  const home = path.join(os.tmpdir(), "fake-home");

  it("uses the XDG base, then the conventional ~/.config", () => {
    assert.deepEqual(updatePolicyConfigDirs({}, home, false), [
      path.join(home, ".config", "opencode"),
    ]);
    const xdg = path.join(home, "xdg");
    assert.deepEqual(updatePolicyConfigDirs({ XDG_CONFIG_HOME: xdg }, home, false), [
      path.join(xdg, "opencode"),
    ]);
  });

  it("puts an explicit OPENCODE_CONFIG_DIR first, as upstream does", () => {
    const override = path.join(home, "custom");
    const dirs = updatePolicyConfigDirs({ OPENCODE_CONFIG_DIR: override }, home, false);
    assert.equal(dirs[0], override);
    assert.ok(dirs.length > 1, "the default stays as a fallback");
  });

  it("reads the host's config inside a Flatpak sandbox", () => {
    const hostConfig = path.join(home, "host-xdg");
    const dirs = updatePolicyConfigDirs({ HOST_XDG_CONFIG_HOME: hostConfig }, home, true);
    assert.equal(dirs[0], path.join(hostConfig, "opencode"));
  });

  it("ignores the host variable outside a sandbox", () => {
    const hostConfig = path.join(home, "host-xdg");
    const dirs = updatePolicyConfigDirs({ HOST_XDG_CONFIG_HOME: hostConfig }, home, false);
    assert.equal(dirs.includes(path.join(hostConfig, "opencode")), false);
  });
});

describe("automaticUpdateMode", () => {
  it("does nothing when automatic checks are off", () => {
    assert.equal(
      automaticUpdateMode({ policy: "auto", checkForUpdates: false, autoUpdate: true }),
      "off",
    );
  });

  it("obeys a disable policy even when our own auto setting is on", () => {
    assert.equal(
      automaticUpdateMode({ policy: "disable", checkForUpdates: true, autoUpdate: true }),
      "off",
    );
  });

  it("installs when the policy says auto", () => {
    assert.equal(
      automaticUpdateMode({ policy: "auto", checkForUpdates: true, autoUpdate: false }),
      "auto",
    );
  });

  it("installs when our own setting says auto", () => {
    assert.equal(
      automaticUpdateMode({ policy: "notify", checkForUpdates: true, autoUpdate: true }),
      "auto",
    );
  });

  it("only offers when nobody says auto, which is the default", () => {
    assert.equal(
      automaticUpdateMode({ checkForUpdates: true, autoUpdate: false }),
      "notify",
    );
  });
});
