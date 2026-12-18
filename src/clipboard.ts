/**
 * Copy text to the OS clipboard — used by the tray's "Copy phone URL".
 *
 * The tray deliberately shows no address list (a *displayed* address goes stale
 * the moment the interface table changes, which is how users ended up copying a
 * dead APIPA address). One item that resolves the address **when clicked**
 * cannot go stale, and copying beats the old behaviour of reading a label off a
 * disabled menu row and retyping it.
 *
 * No dependency: each platform's own tiny tool is used, and the text is piped to
 * it on stdin so nothing has to be quoted.
 */

export interface ClipboardCommand {
  program: string;
  args: string[];
}

/** The platform's clipboard tool, or undefined when there is none. */
export function clipboardCommand(platform: NodeJS.Platform): ClipboardCommand | undefined {
  switch (platform) {
    case "win32":
      return { program: "clip", args: [] };
    case "darwin":
      return { program: "pbcopy", args: [] };
    case "linux":
      return { program: "xclip", args: ["-selection", "clipboard"] };
    default:
      return undefined;
  }
}

/** Narrow view of a spawned clipboard tool; keeps this module testable. */
export interface ClipboardChild {
  on(event: "error" | "spawn", listener: (...args: never[]) => void): unknown;
  stdin?: { end(data: string): void } | null;
}

export interface ClipboardDeps {
  spawn(program: string, args: string[], options: Record<string, unknown>): ClipboardChild;
  log?: { error(message: string, error?: unknown): void };
  platform?: NodeJS.Platform;
}

/**
 * Write `text` to the clipboard. Resolves false when the tool could not be
 * started (spawn returns a child even for a missing program; ENOENT arrives on
 * the error event), so a silent no-op never reads as "copied".
 */
export function copyToClipboard(text: string, deps: ClipboardDeps): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const command = clipboardCommand(platform);
  if (!command) {
    deps.log?.error(`clipboard copy is not supported on ${platform}`);
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let child: ClipboardChild;
    try {
      child = deps.spawn(command.program, command.args, {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      deps.log?.error("clipboard copy threw", error);
      finish(false);
      return;
    }
    child.on("error", (...args: never[]) => {
      deps.log?.error(
        `clipboard copy failed — is '${command.program}' available on this machine?`,
        args[0],
      );
      finish(false);
    });
    child.on("spawn", () => {
      try {
        child.stdin?.end(text);
        finish(true);
      } catch (error) {
        deps.log?.error("clipboard copy threw", error);
        finish(false);
      }
    });
  });
}
