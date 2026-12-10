import { MOBILE_APP_RELEASE } from "../../src/protocol";

/**
 * Marketing + status content for the Android companion app.
 *
 * Release state comes from `MOBILE_APP_RELEASE` (src/protocol.ts) — flip it
 * to `status: "live"` + `storeUrl` on release, and drop its `betaUrl` to
 * retire the closed-beta pill and header badge. No component changes needed.
 */
export interface MobileAppPromo {
  /** `soon` shows the in-development pill; `live` shows the store CTA. */
  status: "soon" | "live";
  name: string;
  tagline: string;
  bullets: string[];
  /** Short action label for the header icon pill (it opens the pairing panel). */
  pairLabel: string;
  /** One-line "what this is" for tooltips, aria-labels and the notice bar. */
  deviceBlurb: string;
  /** Price disclosure for tooltips and the drawer (the app is not free). */
  pricing: string;
  /** Google Play listing URL — only used when `status === "live"`. */
  storeUrl?: string;
  /** Optional "learn more" URL shown alongside the coming-soon pill. */
  learnMoreUrl?: string;
}

export const MOBILE_APP: MobileAppPromo = {
  status: MOBILE_APP_RELEASE.status,
  ...(MOBILE_APP_RELEASE.storeUrl ? { storeUrl: MOBILE_APP_RELEASE.storeUrl } : {}),
  ...(MOBILE_APP_RELEASE.betaUrl ? { learnMoreUrl: MOBILE_APP_RELEASE.betaUrl } : {}),
  name: "OC2 Companion",
  tagline: "Approve and steer your OpenCode runs from your phone or tablet.",
  pairLabel: "Pair phone",
  deviceBlurb: "OC2 Companion for Android phones and tablets",
  pricing: "Paid app, $2 on Google Play",
  bullets: [
    "Approve file changes and shell commands from your phone or tablet, without coming back to your desk",
    "Steer or queue prompts while an agent run is in progress",
    "Follow long runs to completion, and run a terminal that survives backgrounding",
    "Tablet workspace: file tree, editor and chat side by side (one-time $2 unlock)",
  ],
};
