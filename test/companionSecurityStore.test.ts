import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { before, describe, it } from "node:test";
import { PairDeviceStore } from "../src/pairDevices";

/**
 * Extension-host password storage and loopback token behavior, driven through
 * the vscode-facing wrapper with a tiny stub (same loader pattern as
 * `rpcDispatcher.test.ts`). `src/extensionServer.ts` imports `vscode`.
 */

const settings: Record<string, unknown> = {};
const secrets = new Map<string, string>();
const fakeVscode = {
  workspace: {
    getConfiguration: () => ({
      get: <T>(key: string, fallback: T): T => (key in settings ? (settings[key] as T) : fallback),
      update: async (key: string, value: unknown) => {
        if (value === undefined) delete settings[key];
        else settings[key] = value;
      },
    }),
  },
  ConfigurationTarget: { Global: 1 },
};

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
let extensionServer: typeof import("../src/extensionServer");

before(async () => {
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    if (request === "vscode") return fakeVscode;
    if (request === "@opencode/client/service") {
      return {
        Service: { headers: () => ({}), discover: async () => undefined },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  extensionServer = await import("../src/extensionServer");
});

describe("companion password storage and loopback token", () => {
  it("migrates legacy settings to SecretStorage and uses a loopback token when empty", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-store-"));
    const secretApi = {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => {
        secrets.set(key, value);
      },
      delete: async (key: string) => {
        secrets.delete(key);
      },
    } as unknown as Parameters<typeof extensionServer.initCompanionSecurity>[0];
    try {
      settings["server.listenHostname"] = "127.0.0.1";
      settings["server.listenPassword"] = "legacy-pass";
      await extensionServer.initCompanionSecurity(secretApi, dir);
      assert.equal(secrets.get(extensionServer.COMPANION_PASSWORD_SECRET_KEY), "legacy-pass");
      assert.equal("server.listenPassword" in settings, false, "legacy setting cleared");
      const migrated = extensionServer.readListenConfig();
      assert.equal(migrated.password, "legacy-pass");
      assert.equal(migrated.generatedPassword, undefined);

      const devices = new PairDeviceStore(path.join(dir, "pairing-devices.json"));
      const device = devices.issue(Date.now());
      await extensionServer.writeCompanionPassword("stored-pass");
      assert.equal(secrets.get(extensionServer.COMPANION_PASSWORD_SECRET_KEY), "stored-pass");
      assert.equal(extensionServer.readListenConfig().password, "stored-pass");
      assert.equal(
        devices.isActive(device.id, Date.now()),
        false,
        "password change clears devices",
      );

      await extensionServer.writeCompanionPassword("");
      assert.equal(secrets.has(extensionServer.COMPANION_PASSWORD_SECRET_KEY), false);
      const loopback = extensionServer.readListenConfig();
      assert.equal(loopback.generatedPassword, true);
      assert.match(loopback.password, /^[A-Za-z0-9_-]{32,}$/);
      assert.equal(extensionServer.readListenConfig().password, loopback.password);

      // A remote bind never gets the generated loopback token.
      settings["server.listenHostname"] = "0.0.0.0";
      const remote = extensionServer.readListenConfig();
      assert.equal(remote.password, "");
      assert.equal(remote.generatedPassword, undefined);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});
