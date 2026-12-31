/**
 * Drawer registry.
 *
 * One `activeDrawer` value backs every drawer, so only one can ever be open at
 * a time. Extracted from `App.tsx`, which held the union and the setter factory
 * inline, as the first slice of that component's decomposition: the ids and the
 * single-drawer invariant are now defined once and unit-tested here.
 */
import type { Dispatch, SetStateAction } from "react";

export const DRAWER_IDS = [
  "sessions",
  "models",
  "timeline",
  "themes",
  "providers",
  "mcp",
  "savedPerms",
  "instructions",
  "worktrees",
  "inbox",
  "subagents",
  "plans",
  "usage",
  "schedules",
  "artifacts",
  "shell",
  "terminal",
  "environment",
  "companion",
  "skills",
  "assets",
  "speech",
  "sideThreads",
  "help",
] as const;

export type DrawerId = (typeof DRAWER_IDS)[number];

/** Narrow an arbitrary string (an inbound command message) to a drawer id. */
export function isDrawerId(value: string): value is DrawerId {
  return (DRAWER_IDS as readonly string[]).includes(value);
}

/**
 * Boolean-style setter for one drawer id, backed by a single `activeDrawer`
 * value. Opening any drawer closes whichever one is open; closing a drawer that
 * is not the active one leaves the active one alone.
 */
export function drawerSetter(
  id: DrawerId,
  setActive: Dispatch<SetStateAction<DrawerId | null>>,
): (value: SetStateAction<boolean>) => void {
  return (value) => {
    setActive((prev) => {
      const current = prev === id;
      const next = typeof value === "function" ? value(current) : value;
      if (next) return id;
      return prev === id ? null : prev;
    });
  };
}
