import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assetDisplayName, assetSourceLabel, formatAssetBytes } from "../webview-src/lib/assets";

describe("asset UI helpers", () => {
  it("prefers name, then path basename, then key", () => {
    assert.equal(
      assetDisplayName({ id: "a", key: "k", name: "shot.png", path: "/tmp/other.png" }),
      "shot.png",
    );
    assert.equal(assetDisplayName({ id: "a", key: "k", path: "/tmp/other.png" }), "other.png");
    assert.equal(assetDisplayName({ id: "a", key: "sha256:abc" }), "sha256:abc");
  });

  it("formats byte counts and labels sources", () => {
    assert.equal(formatAssetBytes(undefined), "");
    assert.equal(formatAssetBytes(512), "512 B");
    assert.equal(formatAssetBytes(1536), "1.5 KB");
    assert.equal(formatAssetBytes(2 * 1024 * 1024), "2.0 MB");
    assert.equal(assetSourceLabel("reply"), "reply");
    assert.equal(assetSourceLabel(undefined), "asset");
  });
});
