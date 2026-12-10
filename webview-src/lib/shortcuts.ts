/**
 * Matching a normalized panel chord (see `parseShortcut` in `src/protocol.ts`)
 * against a keyboard event. Kept pure and DOM-free so the rules are unit
 * tested: `ctrl` in a chord means Ctrl-or-Cmd, modifiers must match exactly,
 * and shifted punctuation (`>` for Shift+``.`` on a US layout) folds back to
 * its unshifted key so `ctrl+shift+.` matches the key the user pressed.
 */

export interface ShortcutEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** US-layout shifted punctuation to the key it is shifted from. */
const SHIFTED_PUNCTUATION: Record<string, string> = {
  ">": ".",
  "?": "/",
  "<": ",",
  ":": ";",
  '"': "'",
  "{": "[",
  "}": "]",
  "|": "\\",
  _: "-",
  "+": "=",
  "~": "`",
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
};

function normalizeEventKey(key: string): string {
  if (key === " ") return "space";
  const unshifted = SHIFTED_PUNCTUATION[key] ?? key;
  return unshifted.length === 1 ? unshifted.toLowerCase() : unshifted.toLowerCase();
}

/** Whether `event` is exactly the chord `chord` (a disabled chord never matches). */
export function eventMatchesShortcut(event: ShortcutEventLike, chord: string | null): boolean {
  if (chord === null) return false;
  const parts = chord.split("+");
  const key = parts[parts.length - 1];
  if (key === undefined || key === "") return false;
  const wantCtrl = parts.includes("ctrl");
  const wantAlt = parts.includes("alt");
  const wantShift = parts.includes("shift");
  if ((event.ctrlKey || event.metaKey) !== wantCtrl) return false;
  if (event.altKey !== wantAlt) return false;
  if (event.shiftKey !== wantShift) return false;
  return normalizeEventKey(event.key) === key;
}
