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
    settled: Promise<void>;
  } {
    let markSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    return {
      settled,
      spawn: (program) => {
        record.program = program;
        const listeners: Record<string, Array<(...args: never[]) => void>> = {
          error: [],
          spawn: [],
        };
        setTimeout(() => {
          if (record.error) {
            for (const listener of listeners["error"] ?? []) listener(record.error as never);
          } else {
            for (const listener of listeners["spawn"] ?? []) listener();
          }
          markSettled();
        }, 0);
        return {
          on: (event, listener) => {
            listeners[event]?.push(listener);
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

  it("pipes the URL to the platform tool", async () => {
    const record: { program?: string; data?: string } = {};
    const fake = fakeSpawn(record);
    const copied = copyToClipboard("http://100.64.0.10:12421", {
      spawn: fake.spawn,
      platform: "win32",
    });
    await fake.settled;
    assert.equal(await copied, true);
    assert.equal(record.program, "clip");
    assert.equal(record.data, "http://100.64.0.10:12421");
  });

  it("reports a missing tool instead of pretending it worked", async () => {
    const errors: string[] = [];
    assert.equal(
      await copyToClipboard("http://x", {
        ...fakeSpawn({}),
        platform: "freebsd",
        log: { error: (m) => errors.push(m) },
      }),
      false,
    );
    assert.match(errors[0] ?? "", /not supported/);

    const failed: string[] = [];
    const fake = fakeSpawn({ error: new Error("ENOENT") });
    const copied = copyToClipboard("http://x", {
      spawn: fake.spawn,
      platform: "linux",
      log: { error: (m) => failed.push(m) },
    });
    // The spawn failure arrives on the child's 'error' event.
    await fake.settled;
    assert.equal(await copied, false);
    assert.match(failed[0] ?? "", /is 'xclip' available|clipboard copy failed/);
  });
});
