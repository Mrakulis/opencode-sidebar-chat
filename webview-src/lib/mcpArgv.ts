/**
 * Format and parse the MCP local-server argv text field.
 *
 * Arguments are stored as an argv array by the daemon, but the drawer edits
 * them as one line. A plain `join(" ")` / `split(/\s+/)` round trip corrupts
 * any argument containing spaces (for example `C:\Program Files\srv.exe`).
 * Formatting quotes those arguments and parsing honours single/double quotes.
 */

function quoteArg(arg: string): string {
  if (arg.length > 0 && !/[\s"']/.test(arg)) return arg;
  let out = '"';
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i] ?? "";
    if (ch === '"') {
      out += '\\"';
    } else if (ch === "\\") {
      const next = arg[i + 1];
      // Inside double quotes a backslash only escapes a quote or backslash.
      // Keep ordinary Windows separators readable, but escape when needed.
      out += next === '"' || next === "\\" || next === undefined ? "\\\\" : "\\";
    } else {
      out += ch;
    }
  }
  return out + '"';
}

/** Render an argv array as an editable command line. */
export function formatArgv(argv: readonly string[]): string {
  return argv.map(quoteArg).join(" ");
}

/** Parse the drawer's command line back into an argv array. */
export function parseArgv(text: string): string[] {
  const out: string[] = [];
  let token = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        token += text[i + 1] ?? "";
        i += 1;
      } else {
        token += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(token);
        token = "";
        started = false;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else {
      token += ch;
      started = true;
    }
  }
  if (started) out.push(token);
  return out;
}
