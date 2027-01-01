import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathWithinRoots } from "../src/hostPaths";

describe("pathWithinRoots", () => {
  it("accepts paths inside a root and rejects escapes", () => {
    const posix = path.posix;
    const root = posix.resolve("/tmp/project");
    assert.equal(pathWithinRoots(posix.join(root, "src/a.ts"), [root], "linux"), true);
    assert.equal(pathWithinRoots(root, [root], "linux"), true);
    assert.equal(
      pathWithinRoots(posix.join(root, "..", "other", "secret"), [root], "linux"),
      false,
    );
    assert.equal(pathWithinRoots("/etc/passwd", [root], "linux"), false);
  });

  it("uses case-insensitive matching on Windows and handles separators", () => {
    const root = "C:\\Work\\App";
    assert.equal(pathWithinRoots("c:\\work\\app\\src\\file.ts", [root], "win32"), true);
    assert.equal(pathWithinRoots("C:\\Work\\App2\\file.ts", [root], "win32"), false);
    assert.equal(pathWithinRoots("C:\\Work\\Other\\file.ts", [root], "win32"), false);
  });

  it("supports multiple roots and rejects empty/NUL values", () => {
    const roots = ["/a", "/b/c"];
    assert.equal(pathWithinRoots("/b/c/d", roots, "linux"), true);
    assert.equal(pathWithinRoots("/a/../d", roots, "linux"), false);
    assert.equal(pathWithinRoots("", roots, "linux"), false);
    assert.equal(pathWithinRoots("/a\0x", roots, "linux"), false);
  });
});
