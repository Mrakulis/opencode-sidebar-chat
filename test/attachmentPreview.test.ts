import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  extensionOf,
  imageMimeFor,
  isTextPreviewable,
  mediaHashFromUri,
  planAttachmentPreview,
} from "../src/attachmentPreview";

describe("extensionOf", () => {
  it("lowercases the last extension", () => {
    assert.equal(extensionOf("Photo.PNG"), "png");
    assert.equal(extensionOf("archive.tar.gz"), "gz");
  });

  it("ignores dotfiles and extension-less names", () => {
    assert.equal(extensionOf("Makefile"), "");
    assert.equal(extensionOf(".env"), "");
    assert.equal(extensionOf("file:///tmp/123-Makefile"), "");
  });

  it("reads the last path segment of a URI", () => {
    assert.equal(extensionOf("file:///C:/tmp/x/123-photo.jpeg"), "jpeg");
  });
});

describe("imageMimeFor", () => {
  it("trusts an explicit image mime", () => {
    assert.equal(imageMimeFor("x", "image/png"), "image/png");
    assert.equal(imageMimeFor("x", "IMAGE/JPEG"), "image/jpeg");
  });

  it("falls back to the extension", () => {
    assert.equal(imageMimeFor("photo.webp", ""), "image/webp");
    assert.equal(imageMimeFor("logo.svg", ""), "image/svg+xml");
    assert.equal(imageMimeFor("notes.txt", ""), undefined);
  });
});

describe("isTextPreviewable", () => {
  it("accepts text and source files", () => {
    assert.equal(isTextPreviewable("notes.txt", "text/plain"), true);
    assert.equal(isTextPreviewable("data.json", "application/json"), true);
    assert.equal(isTextPreviewable("app.ts", "application/octet-stream"), true);
    assert.equal(isTextPreviewable("Makefile", ""), true);
  });

  it("rejects images, pdf and other binaries", () => {
    assert.equal(isTextPreviewable("photo.png", "image/png"), false);
    assert.equal(isTextPreviewable("doc.pdf", "application/pdf"), false);
    assert.equal(isTextPreviewable("clip.mp4", "video/mp4"), false);
    assert.equal(isTextPreviewable("blob.bin", "application/octet-stream"), false);
  });
});

describe("mediaHashFromUri", () => {
  it("extracts the hash from a daemon media path or absolute URL", () => {
    assert.equal(mediaHashFromUri("/api/experimental/media/abc123"), "abc123");
    assert.equal(mediaHashFromUri("http://127.0.0.1:4096/api/experimental/media/abc123"), "abc123");
    assert.equal(
      mediaHashFromUri("https://host.example/api/experimental/media/abc123?download=1"),
      "abc123",
    );
  });

  it("ignores ordinary, nested and empty references", () => {
    assert.equal(mediaHashFromUri("file:///tmp/image.png"), undefined);
    assert.equal(mediaHashFromUri("/api/experimental/media/"), undefined);
    assert.equal(mediaHashFromUri("/api/experimental/media/a/b"), undefined);
    assert.equal(mediaHashFromUri(""), undefined);
  });
});

describe("planAttachmentPreview", () => {
  it("returns folder for directories without reading bytes", () => {
    assert.deepEqual(planAttachmentPreview({ size: 0, isDirectory: true }), { kind: "folder" });
  });

  it("inlines images within the cap", () => {
    assert.deepEqual(planAttachmentPreview({ size: PREVIEW_IMAGE_MAX_BYTES, name: "photo.png" }), {
      kind: "image",
      mime: "image/png",
    });
  });

  it("skips oversized images before reading", () => {
    assert.deepEqual(
      planAttachmentPreview({ size: PREVIEW_IMAGE_MAX_BYTES + 1, name: "huge.png" }),
      { kind: "none", reason: "too-large" },
    );
  });

  it("plans text for source files regardless of size (the reader truncates)", () => {
    assert.deepEqual(
      planAttachmentPreview({ size: PREVIEW_TEXT_MAX_BYTES * 100, name: "app.ts" }),
      { kind: "text" },
    );
  });

  it("skips binaries", () => {
    assert.deepEqual(
      planAttachmentPreview({ size: 10, name: "doc.pdf", mime: "application/pdf" }),
      {
        kind: "none",
        reason: "binary",
      },
    );
  });
});

describe("preview caps", () => {
  it("stay small enough for one postMessage round trip", () => {
    assert.equal(PREVIEW_IMAGE_MAX_BYTES, 4_000_000);
    assert.equal(PREVIEW_TEXT_MAX_BYTES, 64_000);
  });
});
