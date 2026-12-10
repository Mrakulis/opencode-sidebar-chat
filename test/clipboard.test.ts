import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clipboardCommand, copyToClipboard, type ClipboardChild } from "../src/clipboard";

/**
 * The tray's "Copy phone URL" resolves the address when it is clicked, so the
 * only thing left that can fail silently is the clipboard write itself. A
 * missing tool must be reported, never treated as "copied".
 */
describe("clipboard command", () => {
  it("uses each platform's own tool", () => {
    assert.deepEqual(clipboardCommand("win32"), { program: "clip", args: [] });
    assert.deepEqual(clipboardCommand("darwin"), { program: "pbcopy", args: [] });
    assert.deepEqual(clipboardCommand("linux"), {
      program: "xclip",
      args: ["-selection", "clipboard"],
    });
  });

  it("has nothing for platforms without a known tool", () => {
    assert.equal(clipboardCommand("freebsd"), undefined);
  });
});

describe("copy to clipboard", () => {
  function fakeSpawn(record: { program?: string; data?: string; error?: Error }): {
    spawn: (program: string, args: string[]) => ClipboardChild;
  } {
    return {
      spawn: (program) => {
        record.program = program;
        const listeners: Array<(error: unknown) => void> = [];
        setTimeout(() => {
          if (record.error) for (const listener of listeners) listener(record.error);
        }, 0);
        return {
          on: (_event, listener) => {
            listeners.push(listener);
            return undefined;
          },
          stdin: {
            end: (data: string) => {
              record.data = data;
            },
          },
        };
      },
    };
  }

  it("pipes the URL to the platform tool", () => {
    const record: { program?: string; data?: string } = {};
    assert.equal(
      copyToClipboard("http://100.64.0.10:12421", {
        ...fakeSpawn(record),
        platform: "win32",
      }),
      true,
    );
    assert.equal(record.program, "clip");
    assert.equal(record.data, "http://100.64.0.10:12421");
  });

  it("reports a missing tool instead of pretending it worked", async () => {
    const errors: string[] = [];
    assert.equal(
      copyToClipboard("http://x", {
        ...fakeSpawn({}),
        platform: "freebsd",
        log: { error: (m) => errors.push(m) },
      }),
      false,
    );
    assert.match(errors[0] ?? "", /not supported/);

    const failed: string[] = [];
    copyToClipboard("http://x", {
      ...fakeSpawn({ error: new Error("ENOENT") }),
      platform: "linux",
      log: { error: (m) => failed.push(m) },
    });
    // The spawn failure arrives on the child's 'error' event.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(failed[0] ?? "", /is 'xclip' available|clipboard copy failed/);
  });
});
