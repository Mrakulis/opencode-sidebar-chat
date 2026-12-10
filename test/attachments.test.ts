import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ATTACH_ACCEPT,
  MAX_ATTACH_BYTES,
  attachmentKind,
  extensionLabel,
  isImageAttachment,
  isModelVisibleAttachment,
  isTextualAttachment,
  lineRangeOf,
} from "../webview-src/lib/attachments";

describe("isImageAttachment", () => {
  it("trusts an explicit image mime", () => {
    assert.equal(isImageAttachment({ mime: "image/png", name: "photo.png" }), true);
    assert.equal(isImageAttachment({ mime: "IMAGE/JPEG", name: "photo.jpg" }), true);
  });

  it("rejects non-image mimes", () => {
    assert.equal(isImageAttachment({ mime: "application/pdf", name: "doc.pdf" }), false);
    assert.equal(isImageAttachment({ mime: "text/plain", name: "notes.txt" }), false);
    assert.equal(isImageAttachment({ mime: "audio/mpeg", name: "clip.mp3" }), false);
    assert.equal(isImageAttachment({ mime: "video/mp4", name: "clip.mp4" }), false);
  });

  it("falls back to the file extension when mime is empty", () => {
    assert.equal(isImageAttachment({ mime: "", name: "photo.png" }), true);
    assert.equal(isImageAttachment({ name: "photo.JPG" }), true);
    assert.equal(isImageAttachment({ mime: "", name: "doc.pdf" }), false);
    assert.equal(isImageAttachment({ uri: "/tmp/x.webp" }), true);
    assert.equal(isImageAttachment({ uri: "/tmp/x.pdf" }), false);
  });

  it("is false when nothing identifies an image", () => {
    assert.equal(isImageAttachment({}), false);
    assert.equal(isImageAttachment({ name: "README" }), false);
    assert.equal(isImageAttachment({ mime: "  " }), false);
  });
});

describe("isModelVisibleAttachment (V2 Attachments -> Formats)", () => {
  it("accepts the four supported image types", () => {
    for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      assert.equal(isModelVisibleAttachment({ mime, name: "x" }), true, mime);
    }
  });

  it("accepts text and source files", () => {
    assert.equal(isModelVisibleAttachment({ mime: "text/plain", name: "notes.txt" }), true);
    assert.equal(isModelVisibleAttachment({ name: "Makefile", mime: "" }), true);
    assert.equal(
      isModelVisibleAttachment({ name: "app.ts", mime: "application/octet-stream" }),
      true,
    );
    assert.equal(isModelVisibleAttachment({ name: "logo.svg" }), true);
  });

  it("rejects binaries V2 drops from the request", () => {
    assert.equal(isModelVisibleAttachment({ mime: "application/pdf", name: "doc.pdf" }), false);
    assert.equal(isModelVisibleAttachment({ mime: "audio/mpeg", name: "clip.mp3" }), false);
    assert.equal(isModelVisibleAttachment({ mime: "video/mp4", name: "clip.mp4" }), false);
    assert.equal(isModelVisibleAttachment({ mime: "image/avif", name: "photo.avif" }), false);
    assert.equal(isModelVisibleAttachment({ mime: "image/bmp", name: "photo.bmp" }), false);
  });
});

describe("attachment constants", () => {
  it("accept lists model-visible types only", () => {
    for (const token of ["image/png", "image/jpeg", "image/gif", "image/webp", "text/*"]) {
      assert.ok(ATTACH_ACCEPT.includes(token), `ATTACH_ACCEPT should include ${token}`);
    }
    for (const token of ["application/pdf", "audio/*", "video/*"]) {
      assert.ok(!ATTACH_ACCEPT.includes(token), `ATTACH_ACCEPT should not include ${token}`);
    }
  });

  it("size cap fits the host rpc bound", () => {
    // base64 inflates ~4/3; host rejects past ~11MB raw.
    assert.ok(MAX_ATTACH_BYTES <= 11_000_000);
    assert.equal(MAX_ATTACH_BYTES, 10_000_000);
  });
});

describe("attachmentKind (preview grouping)", () => {
  it("prefers image over text for svg", () => {
    assert.equal(attachmentKind({ name: "logo.svg", mime: "" }), "image");
  });

  it("classifies text and source files", () => {
    assert.equal(attachmentKind({ name: "notes.txt", mime: "text/plain" }), "text");
    assert.equal(attachmentKind({ name: "app.ts", mime: "" }), "text");
    assert.equal(attachmentKind({ name: "Makefile", mime: "" }), "text");
    assert.equal(attachmentKind({ name: "data.json", mime: "application/json" }), "text");
  });

  it("classifies opaque binaries", () => {
    assert.equal(attachmentKind({ name: "doc.pdf", mime: "application/pdf" }), "binary");
    assert.equal(attachmentKind({ name: "clip.mp4", mime: "video/mp4" }), "binary");
  });
});

describe("isTextualAttachment", () => {
  it("lets an explicit binary mime win", () => {
    assert.equal(isTextualAttachment({ name: "photo.png", mime: "image/png" }), false);
    assert.equal(isTextualAttachment({ name: "doc.pdf", mime: "application/pdf" }), false);
  });

  it("falls back to the extension when the mime is generic", () => {
    assert.equal(isTextualAttachment({ name: "app.ts", mime: "application/octet-stream" }), true);
    assert.equal(
      isTextualAttachment({ name: "blob.bin", mime: "application/octet-stream" }),
      false,
    );
  });
});

describe("extensionLabel", () => {
  it("uppercases short extensions", () => {
    assert.equal(extensionLabel("app.ts"), "TS");
    assert.equal(extensionLabel("photo.PNG"), "PNG");
    assert.equal(extensionLabel("archive.tar.gz"), "GZ");
  });

  it("uses the last URI segment", () => {
    assert.equal(extensionLabel("file:///C:/tmp/opencode-files/123-photo.jpeg"), "JPEG");
  });

  it("caps long extensions and names extension-less files FILE", () => {
    assert.equal(extensionLabel("page.markdown"), "MARK");
    assert.equal(extensionLabel("Makefile"), "FILE");
    assert.equal(extensionLabel("file:///tmp/123-Makefile"), "FILE");
  });

  it("treats dotfiles as an extension", () => {
    assert.equal(extensionLabel(".env"), "ENV");
  });
});

describe("lineRangeOf (ranged file attachments)", () => {
  it("reads a one-based start/end range from the query", () => {
    assert.deepEqual(lineRangeOf("file:///C:/p/server.ts?start=20&end=60"), {
      start: 20,
      end: 60,
    });
  });

  it("is undefined without a range", () => {
    assert.equal(lineRangeOf("file:///C:/p/server.ts"), undefined);
    assert.equal(lineRangeOf(undefined), undefined);
    assert.equal(lineRangeOf(""), undefined);
  });

  it("rejects malformed or inverted ranges", () => {
    assert.equal(lineRangeOf("file:///p/a.ts?start=10"), undefined);
    assert.equal(lineRangeOf("file:///p/a.ts?start=0&end=5"), undefined);
    assert.equal(lineRangeOf("file:///p/a.ts?start=60&end=20"), undefined);
    assert.equal(lineRangeOf("file:///p/a.ts?start=x&end=y"), undefined);
    assert.equal(lineRangeOf("file:///p/a.ts?start=1.5&end=3"), undefined);
  });

  it("accepts a single-line range", () => {
    assert.deepEqual(lineRangeOf("file:///p/a.ts?start=5&end=5"), { start: 5, end: 5 });
  });

  it("ignores other query params", () => {
    assert.deepEqual(lineRangeOf("file:///p/a.ts?foo=1&start=2&end=3"), { start: 2, end: 3 });
  });
});
