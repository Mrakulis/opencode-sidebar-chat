import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { rpc } from "./rpc";

/**
 * Companion server status, polled every 10s and on window focus. Drives the
 * green header phone icon. The setter is returned too, so a manual action in
 * the companion drawer updates the icon immediately instead of waiting a tick.
 */
export function useCompanionRunning(): {
  companionRunning: boolean;
  setCompanionRunning: Dispatch<SetStateAction<boolean>>;
} {
  const [companionRunning, setCompanionRunning] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await rpc.call<{ running?: boolean }>("companion.status");
      setCompanionRunning(res?.running === true);
    } catch {
      /* transient, keep the previous status */
    }
  }, []);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 10_000);
    const onFocus = (): void => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  return { companionRunning, setCompanionRunning };
}
