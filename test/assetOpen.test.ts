import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openSessionAsset, type AssetOpenDeps } from "../src/sessionAssetOpen";
import type { SessionAssetRow } from "../src/sessionAssets";

const row = (extra: Partial<SessionAssetRow> = {}): SessionAssetRow => ({
  id: "m1:file:0",
  messageID: "m1",
  source: "tool",
  type: "image",
  mime: "image/png",
  key: "file:local:/tmp/shot.png",
  time: { created: 1, updated: 1 },
  ...extra,
});

function deps(overrides: Partial<AssetOpenDeps> = {}): AssetOpenDeps & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    findAsset: async () => row({ blobID: "blob_1", name: "../shot.png" }),
    cacheDir: () => "/cache",
    exists: async () => false,
    downloadBlob: async () => ({ ok: true as const }),
    statFile: async () => ({ isFile: () => true }),
    openFile: async (path) => void opened.push(path),
    ...overrides,
  };
}

describe("openSessionAsset", () => {
  it("returns not-found when the id is not in the list", async () => {
    assert.deepEqual(
      await openSessionAsset({ sessionID: "s", assetID: "x" }, deps({ findAsset: async () => undefined })),
      { opened: false, reason: "not-found" },
    );
  });

  it("downloads a blob into the cache and opens it", async () => {
    const d = deps();
    let downloaded = "";
    d.downloadBlob = async (_row, dest) => {
      downloaded = dest;
      return { ok: true as const };
    };
    const result = await openSessionAsset({ sessionID: "s", assetID: "m1:file:0" }, d);
    assert.deepEqual(result, { opened: true, via: "blob" });
    assert.match(downloaded, /shot\.png$/);
    assert.ok(!downloaded.includes(".."));
    assert.deepEqual(d.opened, [downloaded]);
  });

  it("reuses an existing cached file without downloading", async () => {
    const d = deps({ exists: async () => true });
    let downloads = 0;
    d.downloadBlob = async () => {
      downloads += 1;
      return { ok: true as const };
    };
    const result = await openSessionAsset({ sessionID: "s", assetID: "m1:file:0" }, d);
    assert.deepEqual(result, { opened: true, via: "blob" });
    assert.equal(downloads, 0);
  });

  it("explains blob download failures", async () => {
    const d = deps({
      downloadBlob: async () => ({ ok: false as const, message: "HTTP 503" }),
    });
    assert.deepEqual(await openSessionAsset({ sessionID: "s", assetID: "x" }, d), {
      opened: false,
      reason: "blob-unavailable",
      message: "HTTP 503",
    });
  });

  it("opens a local path and reports missing or remote files", async () => {
    const local = deps({ findAsset: async () => row({ path: "/tmp/shot.png", environmentID: "local" }) });
    assert.deepEqual(await openSessionAsset({ sessionID: "s", assetID: "x" }, local), {
      opened: true,
      via: "path",
    });
    const missing = deps({
      findAsset: async () => row({ path: "/tmp/shot.png", environmentID: "local" }),
      statFile: async () => {
        throw new Error("ENOENT");
      },
    });
    assert.deepEqual(await openSessionAsset({ sessionID: "s", assetID: "x" }, missing), {
      opened: false,
      reason: "missing-file",
    });
    const nonRegular = deps({
      findAsset: async () => row({ path: "/tmp", environmentID: "local" }),
      statFile: async () => ({ isFile: () => false }),
    });
    assert.deepEqual(await openSessionAsset({ sessionID: "s", assetID: "x" }, nonRegular), {
      opened: false,
      reason: "no-local-content",
    });
    const remote = deps({
      findAsset: async () => row({ path: "/sandbox/shot.png", environmentID: "workspace_1" }),
    });
    assert.deepEqual(await openSessionAsset({ sessionID: "s", assetID: "x" }, remote), {
      opened: false,
      reason: "no-local-content",
    });
  });

  it("surfaces an asset-list failure instead of calling it not found", async () => {
    const failing = deps({
      findAsset: async () => {
        throw new Error("The daemon answered HTTP 503 while reading this session's assets.");
      },
    });
    await assert.rejects(
      openSessionAsset({ sessionID: "s", assetID: "x" }, failing),
      /HTTP 503/,
    );
  });
});
