import { useMemo, useState } from "react";
import type { SlashEntry } from "../lib/slash";
import { Drawer } from "./Drawer";

interface Props {
  /** The same builtin list the composer offers, so this never drifts from it. */
  entries: SlashEntry[];
  onClose(): void;
}

/**
 * Searchable reference for the sidebar's client-side slash commands. The
 * daemon's own commands and skills arrive through `/api/command` and are listed
 * by the composer's `/` popover; this drawer covers what this GUI adds.
 */
export function HelpDrawer({ entries, onClose }: Props) {
  const [query, setQuery] = useState("");
  const locals = useMemo(
    () =>
      entries.filter((entry) => entry.local === true).sort((a, b) => a.name.localeCompare(b.name)),
    [entries],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return locals;
    return locals.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        (entry.aliases ?? []).some((alias) => alias.toLowerCase().includes(q)) ||
        (entry.description ?? "").toLowerCase().includes(q),
    );
  }, [locals, query]);

  return (
    <Drawer
      title="Slash commands"
      onClose={onClose}
      toolbar={
        <input
          className="search"
          aria-label="Search slash commands"
          placeholder="Search commands…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      }
    >
      <div className="usage-hint">
        These are the sidebar's own commands. Type <code>/</code> in the composer to browse them
        together with the daemon's commands and skills.
      </div>
      {filtered.length === 0 && <div className="drawer-empty">No matching commands.</div>}
      {filtered.map((entry) => (
        <div key={entry.name} className="shell-row">
          <div>
            <span className="shell-cmd">/{entry.name}</span>
            {(entry.aliases ?? []).length > 0 && (
              <span className="shell-meta">
                {" "}
                (alias: {(entry.aliases ?? []).map((alias) => `/${alias}`).join(", ")})
              </span>
            )}
          </div>
          {entry.description && <div className="shell-meta">{entry.description}</div>}
        </div>
      ))}
    </Drawer>
  );
}
