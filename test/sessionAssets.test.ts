import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assetCacheDir,
  normalizeSessionAssets,
  parseAssetListParams,
  parseAssetListResponse,
  safeAssetFilename,
} from "../src/sessionAssets";

describe("normalizeSessionAssets", () => {
  it("allowlists asset rows, cursor and counts", () => {
    const result = normalizeSessionAssets({
      data: [
        {
          id: "msg_1:file:0",
          messageID: "msg_1",
          callID: "call_1",
          source: "user",
          type: "image",
          mime: "image/png",
          name: "shot.png",
          key: "file:local:/tmp/shot.png",
          blobID: "blob_1",
          path: "/tmp/shot.png",
          environmentID: "local",
          bytes: 1200,
          size: { width: 800, height: 600 },
          durationMs: 5,
          text: "screenshot",
          time: { created: 100, updated: 200 },
          secret: "must not pass through",
        },
      ],
      cursor: { next: "12.2" },
      counts: { image: 1, video: 0, audio: 0, document: 2 },
    });
    assert.deepEqual(result, {
      rows: [
        {
          id: "msg_1:file:0",
          messageID: "msg_1",
          callID: "call_1",
          source: "user",
          type: "image",
          mime: "image/png",
          name: "shot.png",
          key: "file:local:/tmp/shot.png",
          blobID: "blob_1",
          path: "/tmp/shot.png",
          environmentID: "local",
          bytes: 1200,
          size: { width: 800, height: 600 },
          durationMs: 5,
          text: "screenshot",
          time: { created: 100, updated: 200 },
        },
      ],
      cursor: "12.2",
      counts: { image: 1, video: 0, audio: 0, document: 2 },
    });
  });

  it("accepts a wrapped envelope and drops malformed rows and counts", () => {
    const result = normalizeSessionAssets({
      data: {
        data: [
          { id: "ok", messageID: "msg_ok", mime: "image/png", type: "image", source: "tool", key: "k", time: { created: 1, updated: 1 } },
          { id: "", mime: "image/png" },
          { id: "badtype", type: "unknown", source: "tool", key: "k", time: { created: 1, updated: 1 } },
        ],
        cursor: {},
        counts: { image: 2, video: "x" },
      },
    });
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.id, "ok");
    assert.equal(result.cursor, undefined);
    assert.equal(result.counts, undefined);
  });

  it("returns an empty shape for unusable bodies", () => {
    assert.deepEqual(normalizeSessionAssets(undefined), { rows: [] });
    assert.deepEqual(normalizeSessionAssets({ data: "nope" }), { rows: [] });
  });
});

describe("parseAssetListResponse", () => {
  it("normalizes a 200 body and throws on unreadable 200 HTML/JSON", () => {
    assert.deepEqual(parseAssetListResponse(200, JSON.stringify({ data: [] })), {
      available: true,
      rows: [],
    });
    assert.throws(() => parseAssetListResponse(200, "<html>proxy</html>"), /unreadable|invalid/i);
  });

  it("maps 503 flag-off and 404 unsupported, and surfaces other errors", () => {
    assert.deepEqual(
      parseAssetListResponse(
        503,
        JSON.stringify({
          _tag: "ServiceUnavailableError",
          service: "session_asset",
          message: "Session assets are off. Turn on the session_asset flag.",
        }),
      ),
      {
        available: false,
        reason: "disabled",
        message: "Session assets are off. Turn on the session_asset flag.",
      },
    );
    assert.deepEqual(parseAssetListResponse(404, "not found"), {
      available: false,
      reason: "unsupported",
    });
    assert.throws(
      () => parseAssetListResponse(500, JSON.stringify({ message: "boom" })),
      /boom/,
    );
  });
});

describe("parseAssetListParams", () => {
  it("keeps valid filters and drops invalid ones", () => {
    assert.deepEqual(
      parseAssetListParams({
        sessionID: " ses_1 ",
        type: "image",
        source: "tool",
        limit: 50,
        cursor: "12.2",
      }),
      { sessionID: "ses_1", type: "image", source: "tool", limit: 50, cursor: "12.2" },
    );
    assert.deepEqual(
      parseAssetListParams({ sessionID: "ses_1", type: "nope", source: 2, limit: -4, cursor: 7 }),
      { sessionID: "ses_1" },
    );
  });

  it("requires a session id", () => {
    assert.throws(() => parseAssetListParams({}), /session/i);
    assert.throws(() => parseAssetListParams({ sessionID: " " }), /session/i);
  });
});

describe("asset cache names", () => {
  it("sanitizes path separators and control characters", () => {
    const name = safeAssetFilename("../../evil\u0000\\name.png", "image/png");
    assert.ok(!name.includes("/") && !name.includes("\\") && !name.includes(".."));
    assert.ok(name.endsWith(".png"));
  });

  it("falls back by mime and uses the asset cache directory", () => {
    assert.equal(safeAssetFilename(undefined, "audio/webm"), "asset.webm");
    assert.equal(safeAssetFilename(" ", "application/octet-stream"), "asset.bin");
    assert.match(assetCacheDir("/tmp"), /opencode-asset-cache$/);
  });
});
