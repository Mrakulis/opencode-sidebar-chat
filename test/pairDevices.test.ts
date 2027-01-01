import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { PairDeviceStore } from "../src/pairDevices";
import { PAIR_TOKEN_TTL_MS } from "../src/pairing";

describe("PairDeviceStore", () => {
  const withDir = async (run: (dir: string) => Promise<void>): Promise<void> => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oc2-devices-"));
    try {
      await run(dir);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  };

  it("issues, lists, persists across instances and revokes", async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, "pairing-devices.json");
      const now = 1_800_000_000_000;
      const first = new PairDeviceStore(file);
      const device = first.issue(now, "  Pixel 9\u0000  ");
      assert.match(device.id, /^[0-9a-f]{32}$/);
      assert.equal(device.label, "Pixel 9");
      assert.equal(device.expiresAt, now + PAIR_TOKEN_TTL_MS);
      assert.equal(first.isActive(device.id, now), true);

      // A second process (the detached host) sees the same registry file.
      const second = new PairDeviceStore(file);
      assert.equal(second.list(now).length, 1);
      assert.equal(second.isActive(device.id, now), true);

      // Revocation from the extension store reaches the second store.
      assert.equal(first.revoke(device.id, now), true);
      assert.equal(second.isActive(device.id, now), false);
      assert.equal(second.revoke(device.id, now), false);
      assert.deepEqual(second.list(now), []);
    });
  });

  it("drops expired devices and caps labels", async () => {
    await withDir(async (dir) => {
      const store = new PairDeviceStore(path.join(dir, "devices.json"));
      const now = 5_000;
      const device = store.issue(now, "x".repeat(300));
      assert.equal((device.label ?? "").length, 120);
      assert.equal(store.isActive(device.id, now + PAIR_TOKEN_TTL_MS + 1), false);
      assert.deepEqual(store.list(now + PAIR_TOKEN_TTL_MS + 1), []);
    });
  });

  it("fails closed on a corrupt registry and works in memory without a path", async () => {
    await withDir(async (dir) => {
      const file = path.join(dir, "devices.json");
      fs.writeFileSync(file, "{not json");
      const store = new PairDeviceStore(file);
      assert.deepEqual(store.list(1_000), []);
      const memory = new PairDeviceStore();
      const device = memory.issue(1_000);
      assert.equal(memory.isActive(device.id, 1_000), true);
      memory.revokeAll(1_000);
      assert.deepEqual(memory.list(1_000), []);
    });
  });
});
