import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "./rpc";

export interface VcsActions {
  vcsBranch: string | undefined;
  vcsDiff: { files: number; added: number; removed: number } | undefined;
  /** Refetch the branch name (called on connection and on vcs events). */
  refreshVcs(): void;
  /** Trailing-debounced working-tree counts; call on filesystem-change bursts. */
  scheduleVcsCounts(): void;
}

/**
 * Branch-chip state for the composer directory: the branch name and the
 * working-tree +/- counts.
 *
 * Counts are trailing-debounced on a timer and never called directly from
 * filesystem.changed, because bursts during agent runs must coalesce into one
 * git scan rather than one per event.
 */
export function useVcs(connected: boolean, composerDirectory: string | undefined): VcsActions {
  const [vcsBranch, setVcsBranch] = useState<string | undefined>(undefined);
  const [vcsDiff, setVcsDiff] = useState<
    { files: number; added: number; removed: number } | undefined
  >(undefined);

  const refreshVcs = useCallback(async () => {
    try {
      const info = await rpc.call<{ branch?: string } | undefined>("vcs.info", {
        directory: composerDirectory,
      });
      setVcsBranch(info?.branch || undefined);
    } catch {
      setVcsBranch(undefined);
    }
  }, [composerDirectory]);

  const refreshVcsCounts = useCallback(async () => {
    try {
      setVcsDiff(
        await rpc.call<{ files: number; added: number; removed: number } | undefined>(
          "vcs.status",
          { directory: composerDirectory },
        ),
      );
    } catch {
      setVcsDiff(undefined);
    }
  }, [composerDirectory]);

  const countTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleVcsCounts = useCallback(() => {
    if (countTimer.current) clearTimeout(countTimer.current);
    countTimer.current = setTimeout(() => void refreshVcsCounts(), 1200);
  }, [refreshVcsCounts]);

  useEffect(() => {
    const onFocus = () => scheduleVcsCounts();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [scheduleVcsCounts]);

  // Branch chip: fetch once per connection (vcs events call refreshVcs directly).
  useEffect(() => {
    if (connected) {
      void refreshVcs();
      void refreshVcsCounts();
    }
  }, [connected, refreshVcs, refreshVcsCounts]);

  return { vcsBranch, vcsDiff, refreshVcs, scheduleVcsCounts };
}
