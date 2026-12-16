import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatArgv, parseArgv } from "../webview-src/lib/mcpArgv";

describe("mcp argv editing", () => {
  it("round-trips arguments containing spaces and Windows paths", () => {
    const argv = ["C:\\Program Files\\srv.exe", "--x"];
    const text = formatArgv(argv);
    assert.equal(text, '"C:\\Program Files\\srv.exe" --x');
    assert.deepEqual(parseArgv(text), argv);
  });

  it("round-trips empty, quoted, trailing-backslash and multi-backslash args", () => {
    const argv = [
      "npx",
      "-y",
      "some-server",
      "",
      "a b",
      'say "hi"',
      "trail\\",
      "a\\b",
      "two\\\\slashes",
    ];
    assert.deepEqual(parseArgv(formatArgv(argv)), argv);
  });

  it("parses plain whitespace-separated commands and single quotes", () => {
    assert.deepEqual(parseArgv("  node   server.js --flag  "), ["node", "server.js", "--flag"]);
    assert.deepEqual(parseArgv("'my server' --x"), ["my server", "--x"]);
    assert.deepEqual(parseArgv('"" --x'), ["", "--x"]);
  });
});
