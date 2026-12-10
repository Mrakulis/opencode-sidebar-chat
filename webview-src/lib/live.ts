import { useCallback, useEffect, useRef, useState } from "react";

/** How long the region is cleared before the next message lands. */
const RELAY_MS = 60;

export interface Announcer {
  /** Current text for the live region. Rendered by `<LiveRegion>`. */
  message: string;
  /** Announce this to a screen reader. Safe to call on every render. */
  announce(text: string): void;
}

/**
 * Screen-reader announcements for state the user did not ask for.
 *
 * Two traps this handles:
 * - Saying the same thing twice must still announce, so the region is cleared
 *   first and refilled on the next tick (a live region only speaks on change).
 * - A burst of events (reconnect + busy + permission in one frame) would
 *   otherwise read as three overlapping fragments; the timer keeps only the
 *   newest, which is the one that matters.
 */
export function useAnnouncer(): Announcer {
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const announce = useCallback((text: string) => {
    if (timer.current) clearTimeout(timer.current);
    setMessage("");
    timer.current = setTimeout(() => setMessage(text), RELAY_MS);
  }, []);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return { message, announce };
}
