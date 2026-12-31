import { useCallback, useState } from "react";

/**
 * The independent refresh areas the event router can invalidate. Each keeps its
 * own counter so bumping one re-runs only the effects keyed to that area, never
 * every picker at once.
 */
export type RefreshArea =
  | "mcp"
  | "providers"
  | "worktree"
  | "instructions"
  | "slash"
  | "shell"
  | "terminal"
  | "inbox"
  | "assets"
  | "artifacts"
  | "sessionAllow"
  | "questionGrace";

const INITIAL: Record<RefreshArea, number> = {
  mcp: 0,
  providers: 0,
  worktree: 0,
  instructions: 0,
  slash: 0,
  shell: 0,
  terminal: 0,
  inbox: 0,
  assets: 0,
  artifacts: 0,
  sessionAllow: 0,
  questionGrace: 0,
};

export interface RefreshTicks {
  /** Read `ticks[area]` in an effect's dependency list. */
  ticks: Record<RefreshArea, number>;
  /** Bump one area; only effects keyed to that area re-run. */
  bump(area: RefreshArea): void;
}

/**
 * The webview's refresh counters, gathered into one hook instead of ten
 * separate `useState` cells. Behaviour is unchanged: areas still invalidate
 * independently, so a `mcp.*` event does not refetch the providers list.
 */
export function useRefreshTicks(): RefreshTicks {
  const [ticks, setTicks] = useState<Record<RefreshArea, number>>(INITIAL);
  const bump = useCallback((area: RefreshArea) => {
    setTicks((t) => ({ ...t, [area]: t[area] + 1 }));
  }, []);
  return { ticks, bump };
}
