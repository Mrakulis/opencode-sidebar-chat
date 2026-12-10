import { useCallback, useEffect, useState } from "react";
import type { MobileRemindState } from "../../src/protocol";
import type { DrawerId } from "./drawers";
import { MOBILE_APP } from "./mobileApp";
import { rpc } from "./rpc";

/**
 * Once-off flag, written the first time the bar is actually shown, so the bar
 * cannot come back on the next window or reload even if it was never dismissed.
 */
const SEEN_KEY = "oc2.mobile.betaBar";

function readSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    /* Storage unavailable: stay quiet rather than repeat on every load. */
    return true;
  }
}

function writeSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    /* Storage unavailable: the in-memory flag still keeps this window quiet. */
  }
}

/**
 * The closed-beta banner, and the once-off rule that governs it.
 *
 * Two gates, both deliberate: it only appears for people who opted into
 * "Remind me" (`mobile.remind`, owned by the companion drawer), and it is
 * shown exactly once. The flag is written when the bar first renders, not when
 * it is dismissed, so ignoring it does not bring it back. Everything is
 * config-driven off `MOBILE_APP.learnMoreUrl`: with no beta URL the bar can
 * never appear.
 */
export function useMobileBetaBar(activeDrawer: DrawerId | null): {
  showBetaBar: boolean;
  openBeta: () => void;
  dismissBetaBar: () => void;
} {
  const [remind, setRemind] = useState(false);
  const [dismissed, setDismissed] = useState(readSeen);
  /** Keeps the bar on screen for the session that showed it. */
  const [shown, setShown] = useState(false);

  // The companion drawer owns the opt-in. Re-read whenever a drawer opens or
  // closes so toggling "Remind me" there is reflected here without a second
  // source of truth.
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await rpc.call<MobileRemindState>("mobile.remind.get");
        if (live) setRemind(res.remind);
      } catch {
        /* Older host without the RPC: no opt-in, so no bar. */
      }
    })();
    return () => {
      live = false;
    };
  }, [activeDrawer]);

  const eligible = Boolean(MOBILE_APP.learnMoreUrl) && remind;
  const showBetaBar = eligible && !dismissed;

  // Burn the once-off flag the moment it is displayed, but keep it visible for
  // this session (the render below keys off `dismissed`, not `shown`).
  useEffect(() => {
    if (!showBetaBar || shown) return;
    setShown(true);
    writeSeen();
  }, [showBetaBar, shown]);

  const dismissBetaBar = useCallback(() => {
    setDismissed(true);
    writeSeen();
  }, []);

  const openBeta = useCallback(() => {
    if (!MOBILE_APP.learnMoreUrl) return;
    void rpc.call("url.open", { url: MOBILE_APP.learnMoreUrl }).catch(() => undefined);
  }, []);

  return { showBetaBar, openBeta, dismissBetaBar };
}
