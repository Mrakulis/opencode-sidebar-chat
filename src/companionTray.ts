/**
 * System-tray icon for the detached companion host.
 *
 * Runs INSIDE the host process (`./companionMain`) rather than as a separate
 * child, so the icon can never outlive the server it represents — when the
 * host stops, the tray stops. That matters because a stray tray icon with no
 * listener behind it is worse than no icon at all.
 *
 * Backed by `systray`, which talks to a small precompiled Go binary over
 * stdin/stdout (no native compilation, no node-gyp). The binary is copied out
 * of the read-only extension directory into writable global storage on first
 * use via `copyDir`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import SysTray from "systray";
import type { MenuItem } from "systray/lib/index";

/** What the tray needs to know about the start-at-login item. */
export interface TrayAutostart {
  /** False when there is nothing installed to toggle (setup happens in VS Code). */
  available: boolean;
  enabled: boolean;
  tooltip: string;
}

/** What the tray needs to know; keeps this module independent of the server. */
export interface TrayOptions {
  /** Raw configured bind — the source of truth (shown when it is unreachable). */
  bind: string;
  port: number;
  /** Writable directory to copy the tray binary into. */
  copyDir: string;
  /** Absolute path to an icon file (.ico on Windows, .png elsewhere). */
  iconPath?: string;
  /**
   * Resolve the address to hand to the phone **at the moment it is asked for**.
   * A displayed address goes stale as interfaces come and go — which is how
   * users ended up copying a dead one — so nothing here caches it.
   */
  resolvePhoneUrl: () => string | undefined;
  /** Called with the resolved URL when the user picks "Copy phone URL". */
  onCopyPhoneUrl: (url: string) => void;
  /** Start-at-login row: state is read from the payload, never guessed. */
  autostart: TrayAutostart;
  /** Invoked when the user picks "Disable companion" or "Quit". */
  onDisable: (reason: "disable" | "quit") => void;
  /** Invoked when the user toggles "Start at login". */
  onToggleAutostart?: () => void;
  /** Invoked when the user picks "Open log". */
  onOpenLog?: () => void;
  log: { info(m: string): void; error(m: string, e?: unknown): void };
}

export interface TrayHandle {
  kill(): void;
  /** Update the start-at-login checkbox after a toggle. */
  setAutostart(enabled: boolean, tooltip: string): void;
  /** True while the icon is alive. */
  readonly active: boolean;
}

/**
 * Menu action rows, in order. The count never changes, so the click mapping
 * (`seq_id` is positional) is fixed and a single `update-item` can refresh the
 * one row that changes without disturbing anything else.
 */
type TrayAction = "copy" | "autostart" | "log" | "disable" | "quit";

const ACTION_ORDER: TrayAction[] = ["copy", "autostart", "log", "disable", "quit"];

function actionIds(): Record<number, TrayAction> {
  const ids: Record<number, TrayAction> = {};
  ACTION_ORDER.forEach((action, index) => {
    ids[index + 1] = action;
  });
  return ids;
}

/**
 * Inline 16x16 PNG fallback. The packaged icon lives in `resources/tray/`, but
 * a missing file must never leave the tray blank — `systray` needs *some*
 * base64 icon to start at all.
 */
const FALLBACK_ICON_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOklEQVR42mNgYGD4z0AswKqB" +
  "YdRA4gFqIPGANZB4wBpIPGANJB6wBhIPWAOJB6yBxAPWQOIBayDxAAAtPQP9e5nC3wAAAABJ" +
  "RU5ErkJggg==";

/** Icon as base64: a real file when available, else the inline fallback. */
function loadIcon(iconPath: string | undefined): string {
  if (iconPath) {
    try {
      if (fs.existsSync(iconPath)) return fs.readFileSync(iconPath).toString("base64");
    } catch {
      /* fall through to the inline icon */
    }
  }
  return FALLBACK_ICON_PNG;
}

/** The start-at-login row. */
function autostartItem(autostart: TrayAutostart): MenuItem {
  return {
    title: "Start at login",
    tooltip: autostart.tooltip,
    checked: autostart.enabled,
    enabled: autostart.available,
  };
}

/**
 * The whole menu. Fixed shape on purpose: one status row and five actions.
 *
 * The address list is gone: an address *displayed* here goes stale whenever an
 * interface comes or goes (and the first row is what users copy into the phone),
 * while "Copy phone URL" resolves it at click time and therefore cannot be
 * wrong. The full list, labelled per interface, lives in the VS Code panel.
 */
function buildItems(opts: TrayOptions, reachable: boolean): MenuItem[] {
  return [
    {
      title: reachable
        ? "OpenCode companion is running"
        : `Running, but only reachable on this machine (bind ${opts.bind})`,
      tooltip: reachable
        ? "Your phone can reach it — use Copy phone URL"
        : `Bound to ${opts.bind}, so another device cannot connect`,
      checked: true,
      enabled: false,
    },
    {
      title: "Copy phone URL",
      tooltip: reachable
        ? "Copy the address to use in the companion app"
        : `Nothing another device can reach is bound — set 0.0.0.0 (plus a password) in the VS Code panel`,
      checked: false,
      enabled: reachable,
    },
    autostartItem(opts.autostart),
    { title: "Open log", tooltip: "Open companion.log", checked: false, enabled: true },
    {
      title: "Disable companion",
      tooltip: "Stop the background companion and turn the setting off",
      checked: false,
      enabled: true,
    },
    {
      title: "Quit (disable companion)",
      tooltip: "Stop the background companion",
      checked: false,
      enabled: true,
    },
  ];
}

/**
 * Create the tray icon. Returns a handle whose `active` flag reports whether
 * the icon was created — a missing icon on a headless Linux box is expected
 * rather than an error worth failing the server over.
 */
export function createTray(opts: TrayOptions): TrayHandle {
  let tray: SysTray | undefined;
  let killed = false;
  // Reachability is re-checked while the tray lives: at login the host often
  // starts before the network address exists, so a value frozen at creation
  // left "Copy phone URL" disabled forever.
  let reachable = opts.resolvePhoneUrl() !== undefined;
  const menu = (): { icon: string; title: string; tooltip: string; items: MenuItem[] } => ({
    icon: loadIcon(opts.iconPath),
    title: "OpenCode Companion",
    tooltip: "OpenCode companion — running in the background",
    items: buildItems(opts, reachable),
  });
  const ids = actionIds();
  // Index of the one row that can change while the process runs.
  const autostartSeqId = ACTION_ORDER.indexOf("autostart") + 1;
  let autostartState: TrayAutostart = opts.autostart;

  try {
    tray = new SysTray({
      menu: menu(),
      debug: false,
      // Copy the precompiled tray binary out of the (read-only) extension
      // directory into writable global storage on first run.
      copyDir: opts.copyDir,
    });
  } catch (error) {
    opts.log.error("systray init failed", error);
    return { kill: () => undefined, setAutostart: () => undefined, active: false };
  }

  const refreshTimer = setInterval(() => {
    if (killed) return;
    const next = opts.resolvePhoneUrl() !== undefined;
    if (next === reachable) return;
    reachable = next;
    try {
      tray?.sendAction({ type: "update-menu", menu: menu(), seq_id: 0 });
    } catch (error) {
      opts.log.error("tray: could not update reachability", error);
    }
  }, 15_000);
  refreshTimer.unref?.();

  const kill = (): void => {
    if (killed) return;
    killed = true;
    clearInterval(refreshTimer);
    try {
      // `false` = do not exit this process; the host owns shutdown ordering.
      tray?.kill(false);
    } catch {
      /* already gone */
    }
  };

  tray.onError((err) => {
    opts.log.error("systray error", err);
    kill();
  });

  tray.onClick((action) => {
    const which = ids[action.seq_id];
    opts.log.info(`tray: click seq=${action.seq_id} -> ${which ?? "ignored"}`);
    switch (which) {
      case "copy": {
        // Resolved at click time, so it reflects the interfaces as they are now.
        const url = opts.resolvePhoneUrl();
        if (!url) {
          opts.log.error("tray: no phone-reachable URL to copy");
          break;
        }
        opts.onCopyPhoneUrl(url);
        break;
      }
      case "autostart":
        opts.onToggleAutostart?.();
        break;
      case "log":
        opts.onOpenLog?.();
        break;
      case "disable":
      case "quit":
        opts.onDisable(which);
        break;
      default:
        break;
    }
  });

  opts.log.info(`tray: icon created (${ACTION_ORDER.length} actions, reachable=${reachable})`);
  return {
    kill,
    setAutostart(enabled: boolean, tooltip: string) {
      // One row, one item: the menu shape never changes, so the positional
      // mapping cannot drift behind a refresh.
      autostartState = { ...autostartState, enabled, tooltip };
      if (killed || !tray) return;
      try {
        tray.sendAction({
          type: "update-item",
          item: autostartItem(autostartState),
          seq_id: autostartSeqId,
        });
      } catch (error) {
        opts.log.error("tray: could not update the autostart item", error);
      }
    },
    get active() {
      return !killed;
    },
  };
}

/** Absolute path to the packaged tray icon for this platform, if present. */
export function resolveTrayIcon(extensionRoot: string): string | undefined {
  const file = process.platform === "win32" ? "tray.ico" : "tray.png";
  const candidate = path.join(extensionRoot, "resources", "tray", file);
  try {
    return fs.existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}
