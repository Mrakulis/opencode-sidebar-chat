/**
 * Pure helpers for the composer slash/`@` popovers.
 * Kept free of vscode/webview globals so they stay unit-testable under node.
 */

export interface SlashEntry {
  kind: "command" | "skill";
  name: string;
  /** Upstream spellings that resolve to the same local action (`summarize` for `compact`). */
  aliases?: string[];
  description?: string;
  /** Local GUI action (no server round-trip) — run() executes it. */
  local?: boolean;
  run?: () => void;
  /**
   * Local action that consumes an inline argument payload (`/btw why?`).
   * Preferred over run() when the composer holds text after the command token,
   * so the typed argument is used instead of being discarded by a re-prefill.
   */
  runWithArgs?: (args: string) => void;
}

/** What executing a picked slash entry should do. */
export type SlashSubmitPlan =
  | { kind: "run" }
  | { kind: "args"; args: string }
  | { kind: "command"; name: string; args: string }
  | { kind: "skill"; name: string };

/**
 * Decide how a picked slash entry runs, given the trimmed text after its name.
 *
 * A local builtin that declared `runWithArgs` consumes the inline payload
 * (`/btw why?`); a local builtin without one always runs its plain action, so a
 * stray argument can never turn `/compact` into a model prompt. Every other
 * entry goes to the server as a command or a skill.
 */
export function planSlashSubmit(entry: SlashEntry, rest: string): SlashSubmitPlan {
  const args = rest.trim();
  if (entry.local) {
    if (args && entry.runWithArgs) return { kind: "args", args };
    return { kind: "run" };
  }
  if (entry.kind === "skill") return { kind: "skill", name: entry.name };
  return { kind: "command", name: entry.name, args };
}

export type SlashKind = "all" | "command" | "skill" | "gui";

/** A server catalog row as returned by the commands/skills list RPCs. */
export interface SlashCatalogRow {
  name: string;
  description?: string;
}

/**
 * Merge a fresh commands/skills read into the existing server catalog.
 * `undefined` means that half of the fetch failed: keep the previous rows for
 * it so a transient error never blanks the popover, and return null when both
 * halves failed so the caller leaves the current catalog untouched.
 */
export function mergeSlashCatalog(
  prev: SlashEntry[],
  commands: SlashCatalogRow[] | undefined,
  skills: SlashCatalogRow[] | undefined,
): SlashEntry[] | null {
  if (commands === undefined && skills === undefined) return null;
  const toRows = (rows: SlashCatalogRow[], kind: SlashEntry["kind"]): SlashEntry[] =>
    rows.map((r) => ({ kind, name: r.name, description: r.description }));
  return [
    ...(commands !== undefined
      ? toRows(commands, "command")
      : prev.filter((e) => e.kind === "command")),
    ...(skills !== undefined ? toRows(skills, "skill") : prev.filter((e) => e.kind === "skill")),
  ];
}

/** Filter/sort slash entries by free-text query and entry kind. */
export function filterSlashEntries(
  entries: SlashEntry[],
  query: string,
  kind: SlashKind = "all",
): SlashEntry[] {
  const q = query.trim().toLowerCase();
  // Catalog rows can drift without a name — never let one kill the composer.
  const safe = entries.map((e) => (e.name ? e : { ...e, name: "" }));
  let rows =
    q.length === 0
      ? safe
      : safe.filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            (e.aliases ?? []).some((alias) => alias.toLowerCase().includes(q)),
        );
  if (kind === "gui") rows = rows.filter((e) => e.local === true);
  else if (kind !== "all") rows = rows.filter((e) => e.kind === kind && e.local !== true);
  return rows.slice(0, 40);
}
