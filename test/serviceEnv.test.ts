import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  mergeServiceEnv,
  parseServiceEnv,
  readServiceEnv,
  serviceConfigFileForDir,
  serviceConfigFiles,
} from "../src/serviceEnv";

describe("mergeServiceEnv", () => {
  it("lets the file win and keeps every base key", () => {
    const base = { PATH: "/usr/bin", HTTP_PROXY: "old", HOME: "/home/x" };
    const merged = mergeServiceEnv(base, { HTTP_PROXY: "http://proxy:8080" });
    assert.equal(merged.HTTP_PROXY, "http://proxy:8080");
    assert.equal(merged.PATH, "/usr/bin");
    assert.equal(merged.HOME, "/home/x");
  });
  it("returns the base object untouched when there is no extra env", () => {
    const base = { A: "1" };
    assert.equal(mergeServiceEnv(base, undefined), base);
  });
});

describe("parseServiceEnv", () => {
  it("reads a string env block", () => {
    assert.deepEqual(parseServiceEnv('{"env":{"HTTP_PROXY":"http://p:1","A":"b"}}'), {
      HTTP_PROXY: "http://p:1",
      A: "b",
    });
  });
  it("drops non-string values so spawn never sees a number or object", () => {
    assert.deepEqual(parseServiceEnv('{"env":{"GOOD":"yes","NUM":5,"NIL":null,"OBJ":{"a":1}}}'), {
      GOOD: "yes",
    });
  });
  it("is undefined when the file is malformed, empty, or has no usable env", () => {
    assert.equal(parseServiceEnv("{ not json"), undefined);
    assert.equal(parseServiceEnv(""), undefined);
    assert.equal(parseServiceEnv(undefined), undefined);
    assert.equal(parseServiceEnv("{}"), undefined);
    assert.equal(parseServiceEnv('{"env":{}}'), undefined);
    assert.equal(parseServiceEnv('{"env":{"NUM":1}}'), undefined);
    assert.equal(parseServiceEnv('{"env":"nope"}'), undefined);
    assert.equal(parseServiceEnv('["env"]'), undefined);
  });
  it("ignores the other service keys (password, hostname, port, cors)", () => {
    assert.deepEqual(
      parseServiceEnv('{"password":"p","hostname":"h","port":123,"cors":true,"env":{"A":"1"}}'),
      { A: "1" },
    );
  });
});

describe("serviceConfigFileForDir", () => {
  it("joins the opencode service config path", () => {
    assert.equal(
      serviceConfigFileForDir(path.join("/", "home", "x", ".config")),
      path.join("/", "home", "x", ".config", "opencode", "service.json"),
    );
  });
});

describe("serviceConfigFiles", () => {
  const home = path.join("/", "home", "x");
  const canonical = serviceConfigFileForDir(path.join(home, ".config"));

  it("uses XDG_CONFIG_HOME first when set", () => {
    const xdg = path.join("/xdg", "config");
    assert.deepEqual(serviceConfigFiles({ XDG_CONFIG_HOME: xdg }, home, false), [
      serviceConfigFileForDir(xdg),
      canonical,
    ]);
  });
  it("falls back to ~/.config with no duplicates", () => {
    assert.deepEqual(serviceConfigFiles({}, home, false), [canonical]);
  });
  it("tries the Flatpak host escape first when sandboxed", () => {
    assert.deepEqual(
      serviceConfigFiles(
        {
          HOST_XDG_CONFIG_HOME: path.join("/host", "config"),
          XDG_CONFIG_HOME: path.join(home, ".var/app/id/config"),
        },
        home,
        true,
      ),
      [
        serviceConfigFileForDir(path.join("/host", "config")),
        canonical,
        serviceConfigFileForDir(path.join(home, ".var/app/id/config")),
      ],
    );
  });
});

describe("readServiceEnv", () => {
  it("returns the first candidate that carries an env block", async () => {
    const seen: string[] = [];
    const got = await readServiceEnv(["/a", "/b"], async (file) => {
      seen.push(file);
      if (file === "/a") throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return '{"env":{"A":"1"}}';
    });
    assert.deepEqual(got, { A: "1" });
    assert.deepEqual(seen, ["/a", "/b"]);
  });
  it("is undefined when no candidate has a usable env block", async () => {
    assert.equal(await readServiceEnv(["/a", "/b"], async () => "{}"), undefined);
  });
  it("skips a missing file but surfaces any other read failure", async () => {
    await assert.rejects(
      readServiceEnv(["/a"], async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
      /denied/,
    );
  });
});
