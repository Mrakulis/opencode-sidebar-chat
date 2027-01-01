/**
 * Validation for a command string opened in an integrated terminal.
 *
 * `terminal.sendText` writes to a shell; any command that arrives from the
 * daemon/provider catalog (or a webview RPC) must not be able to inject shell
 * syntax (`;`, `|`, `&`, `$(...)`, backticks, quotes, newlines, redirection).
 * A small argv alphabet covers real login commands (`claude auth login`,
 * `npx -y @scope/pkg`) while rejecting every metacharacter.
 */

export type TerminalCommandCheck = { ok: true; parts: string[] } | { ok: false; error: string };

/** Executable/argument alphabet: no whitespace, quotes, or shell operators. */
const SAFE_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function validateTerminalCommand(raw: unknown): TerminalCommandCheck {
  if (!Array.isArray(raw)) return { ok: true, parts: [] };
  const parts: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item === "") continue;
    if (!SAFE_ARGUMENT.test(item)) {
      return {
        ok: false,
        error: "Provider command contains characters that are not safe for a terminal command.",
      };
    }
    parts.push(item);
  }
  if (parts.length > 0 && (parts[0] ?? "").startsWith("-")) {
    return { ok: false, error: "Provider command must start with an executable name." };
  }
  return { ok: true, parts };
}
