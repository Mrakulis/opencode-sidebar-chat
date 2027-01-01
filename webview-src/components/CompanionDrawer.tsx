import { useCallback, useEffect, useState } from "react";
import qrcode from "qrcode-generator";
import { rpc } from "../lib/rpc";
import { MOBILE_APP } from "../lib/mobileApp";
import type { CompanionAutostartInfo, MobileRemindState } from "../../src/protocol";
import { pairUrl } from "../../src/pairingUrl";
import { MIN_COMPANION_PASSWORD_LENGTH } from "../../src/companionSecurity";
import { Drawer } from "./Drawer";
import { Icon } from "./icons";

interface CompanionConfig {
  enabled: boolean;
  hostname: string;
  port: number;
  username: string;
  cors: string[];
}

/** One-time pairing code returned by `companion.pair`. */
interface PairMint {
  code: string;
  expires_in: number;
  urls: string[];
}

interface PairedDevice {
  id: string;
  createdAt: number;
  expiresAt: number;
  label?: string;
}

interface CompanionStatus {
  config: CompanionConfig;
  /** Whether a password is stored on the host (the password itself is never sent). */
  passwordSet?: boolean;
  /** True when the stored password is shorter than the recommended minimum. */
  passwordWeak?: boolean;
  /** True when no user password is set and loopback uses an auto-generated local token. */
  loopbackTokenActive?: boolean;
  url?: string;
  running: boolean;
  /** True when a detached host serves the port (background mode working). */
  detached?: boolean;
  /** True when an in-process listener serves the port — no tray icon. */
  inProcess?: boolean;
  /** True when that in-process listener belongs to this window. */
  selfInProcess?: boolean;
  /** HTTP status of the health probe (`undefined` when nothing answered). */
  healthStatus?: number;
  /** True when the port is held by a companion this window cannot name. */
  ownerUnidentified?: boolean;
  /** Pid this profile's runtime file records for the port, when it is alive. */
  recordedPid?: number;
  /** Whether the background host has a tray icon (`false`: no tray here). */
  tray?: boolean;
  /** Why a stop or a spawn could not happen. */
  blockedBy?: string;
  /** Outcome of the most recent stop attempt. */
  lastStop?: { stopped: boolean; detail: string };
  /** Build answering on the port (undefined while starting). */
  hostVersion?: string;
  /** Configured bind address that is not on this machine yet (mesh/VPN down). */
  waitingFor?: string;
  /** True when a detached host should outlive VS Code (opt-in, default off). */
  global?: boolean;
  /** True when THIS window owns the detached background process. */
  owned?: boolean;
  /** True when another window/process serves the port. */
  external?: boolean;
  pid?: number;
  startedAt?: number;
  /** Raw configured bind — the source of truth. */
  bind?: string;
  port?: number;
  /** Phone-dialable URLs; a `0.0.0.0` bind is expanded here for display only. */
  dialUrls?: Array<{ url: string; address: string; label: string; kind?: "local" | "tunnel" }>;
  dialReachable?: boolean;
  /** Public tunnel enabled (mirror of `server.listenTunnel`). */
  tunnel?: boolean;
  /** Additive: what the host actually did with the tunnel setting. */
  tunnelState?: { state: string; url?: string; error?: string };
  /** Start-at-login setting (mirror) and the effective item state. */
  startAtLogin?: boolean;
  autostart?: CompanionAutostartInfo;
}

interface Props {
  onClose(): void;
  /** Notifies the host when the gateway starts/stops (drives the header icon). */
  onStatusChange?: (running: boolean) => void;
}

const REMIND_KEY = "oc2.mobile.remind";

/** Client-side loopback check for the plain-HTTP warning (mirrors isLoopback). */
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const mapped = h.startsWith("::ffff:") ? h.slice("::ffff:".length) : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped);
}

function readRemindLocal(): boolean {
  try {
    return localStorage.getItem(REMIND_KEY) === "1";
  } catch {
    return false;
  }
}

function writeRemindLocal(value: boolean): void {
  try {
    localStorage.setItem(REMIND_KEY, value ? "1" : "0");
  } catch {
    /* storage unavailable — non-fatal */
  }
}

function clearRemindLocal(): void {
  try {
    localStorage.removeItem(REMIND_KEY);
  } catch {
    /* storage unavailable — non-fatal */
  }
}

/** One-line explanation of the public tunnel's live state for the drawer. */
function tunnelStateText(
  state: { state: string; url?: string; error?: string } | undefined,
): string {
  switch (state?.state) {
    case "on":
      return state.url ? `Live at ${state.url}` : "The public tunnel is live.";
    case "starting":
      return "Starting the public tunnel…";
    case "error":
      return `Tunnel error: ${state.error ?? "unknown"}. It keeps retrying.`;
    default:
      return "The running companion has not attached the tunnel yet. If this persists, restart the companion.";
  }
}

/**
 * The one warning the status card may carry, chosen host-side wording first.
 *
 * A companion this window cannot identify used to be labelled "another window",
 * which claimed knowledge the health probe never had and left the user with a
 * Stop button that silently did nothing. Naming the real reason (and how to end
 * it) is the whole point of this block.
 */
function statusWarning(
  status: CompanionStatus | undefined,
): { title: string; body: string } | undefined {
  if (!status) return undefined;
  if (status.blockedBy)
    return { title: "Background mode is not available here", body: status.blockedBy };
  if (status.running && status.ownerUnidentified) {
    const why =
      status.healthStatus === 401
        ? "It answered but rejected this window's password, so it belongs to another profile or app, or to a host started with an older password."
        : status.healthStatus === 404
          ? "It answered 404, so it is an older companion build without the health route."
          : status.healthStatus
            ? `It answered HTTP ${status.healthStatus}, which this companion build does not serve.`
            : "Something holds the port but did not answer the companion health route.";
    const how = status.recordedPid
      ? ` To end it from a terminal: kill ${status.recordedPid}`
      : " End it from the window or app that started it.";
    return {
      title: `This window cannot identify the companion on port ${status.port}`,
      body: `${why}${how}`,
    };
  }
  if (status.lastStop && !status.lastStop.stopped) {
    return { title: "The companion did not stop", body: status.lastStop.detail };
  }
  if (status.running && status.detached && status.tray === false) {
    return {
      title: "No tray icon on this desktop",
      body: "This system has no tray for the background companion, so use Stop here to end it.",
    };
  }
  return undefined;
}

/** Phone companion app promo + the HTTP gateway that pairs the real app. */
export function CompanionDrawer({ onClose, onStatusChange }: Props) {
  const [status, setStatus] = useState<CompanionStatus | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [remind, setRemind] = useState(readRemindLocal);

  // form drafts
  const [hostname, setHostname] = useState("127.0.0.1");
  const [port, setPort] = useState(12421);
  const [username, setUsername] = useState("opencode");
  // Write-only draft: empty means "keep the stored password"; the host returns
  // only `passwordSet`, never the secret.
  const [password, setPassword] = useState("");
  const [passwordDirty, setPasswordDirty] = useState(false);
  const [cors, setCors] = useState("");
  const [globalMode, setGlobalMode] = useState(false);
  const [startAtLogin, setStartAtLogin] = useState(false);
  const [tunnelMode, setTunnelMode] = useState(false);
  const [pair, setPair] = useState<PairMint | undefined>();
  /** Which minted URL the QR/link should use (the user picks). */
  const [pairBaseUrl, setPairBaseUrl] = useState<string | undefined>();
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | undefined>();
  const [devices, setDevices] = useState<PairedDevice[]>([]);

  const refresh = useCallback(async () => {
    try {
      const res = await rpc.call<CompanionStatus>("companion.status");
      setStatus(res);
      setHostname(res.config.hostname);
      setPort(res.config.port);
      setUsername(res.config.username);
      setPassword("");
      setPasswordDirty(false);
      setCors(res.config.cors.join(", "));
      setGlobalMode(res.global ?? false);
      setStartAtLogin(res.startAtLogin ?? false);
      setTunnelMode(res.tunnel ?? false);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** Status-only refresh: never touches the form drafts the user may be editing. */
  const refreshStatus = useCallback(async () => {
    try {
      const res = await rpc.call<CompanionStatus>("companion.status");
      setStatus(res);
    } catch {
      /* keep the last known state */
    }
  }, []);

  const refreshDevices = useCallback(async () => {
    try {
      const res = await rpc.call<{ devices?: PairedDevice[] }>("companion.devices");
      setDevices(Array.isArray(res?.devices) ? res.devices : []);
    } catch {
      /* older host without the device registry */
    }
  }, []);

  const revokeDevice = async (id: string): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      const res = await rpc.call<{ devices?: PairedDevice[] }>("companion.revokeDevice", {
        id,
      });
      setDevices(Array.isArray(res?.devices) ? res.devices : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    void refresh();
    void refreshDevices();
    // Host is the source of truth; migrate any legacy localStorage opt-in once.
    void (async () => {
      try {
        const res = await rpc.call<MobileRemindState>("mobile.remind.get");
        const legacy = readRemindLocal();
        if (legacy && !res.remind) {
          try {
            const migrated = await rpc.call<MobileRemindState>("mobile.remind.set", {
              remind: true,
            });
            setRemind(migrated.remind);
          } catch {
            setRemind(true);
          }
          clearRemindLocal();
        } else {
          setRemind(res.remind);
          if (!legacy) clearRemindLocal();
        }
      } catch {
        /* older host — keep localStorage fallback */
      }
    })();
  }, [refresh, refreshDevices]);

  // Keep the host's header icon in sync with the live gateway state.
  useEffect(() => {
    onStatusChange?.(status?.running === true);
  }, [status, onStatusChange]);

  // The tunnel attaches asynchronously (and retries after a failure), and the
  // host pushes no status updates, so a one-shot fetch leaves the drawer stuck
  // on "starting" even once the URL is live. Poll while it is in flight.
  const tunnelState = status?.tunnelState?.state;
  const warning = statusWarning(status);
  useEffect(() => {
    if (!tunnelMode || tunnelState === "on") return;
    let attempts = 0;
    const id = setInterval(() => {
      attempts += 1;
      void refreshStatus();
      if (attempts >= 40) clearInterval(id);
    }, 1500);
    return () => clearInterval(id);
  }, [tunnelMode, tunnelState, refreshStatus]);

  const serverPayload = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const corsArr = cors
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      hostname: hostname.trim() || "127.0.0.1",
      port,
      username: username.trim() || "opencode",
      cors: corsArr,
      // Only send the password when the user typed or cleared it. Leaving the
      // field blank must keep the stored password instead of overwriting it.
      ...(passwordDirty ? { password } : {}),
      ...extra,
    };
  };

  const applySaved = (res: CompanionStatus): void => {
    setStatus(res);
    setPassword("");
    setPasswordDirty(false);
  };

  const generatePassword = (): void => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const value = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    setPassword(value);
    setPasswordDirty(true);
  };

  const clearPassword = (): void => {
    setPassword("");
    setPasswordDirty(true);
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      const res = await rpc.call<CompanionStatus>("companion.update", serverPayload());
      applySaved(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const start = async (): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      const res = await rpc.call<CompanionStatus>(
        "companion.update",
        serverPayload({ enabled: true }),
      );
      applySaved(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const stop = async (): Promise<void> => {
    setSaving(true);
    try {
      const res = await rpc.call<CompanionStatus>("companion.update", {
        enabled: false,
      });
      setStatus(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const restart = async (): Promise<void> => {
    setSaving(true);
    try {
      const res = await rpc.call<CompanionStatus>("companion.restart");
      setStatus(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const toggleGlobal = (): void => {
    const next = !globalMode;
    setGlobalMode(next);
    setSaving(true);
    setError(undefined);
    void (async () => {
      try {
        // Host is the source of truth: this setting decides whether the
        // companion keeps running (detached + tray) after VS Code closes.
        const res = await rpc.call<CompanionStatus>("companion.update", { global: next });
        setStatus(res);
        setGlobalMode(res.global ?? next);
      } catch (e) {
        setGlobalMode(!next);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    })();
  };

  const toggleTunnel = (): void => {
    const next = !tunnelMode;
    setTunnelMode(next);
    setSaving(true);
    setError(undefined);
    void (async () => {
      try {
        // Publish via the public tunnel. Host is the source of truth: enabling
        // it attaches a detached host or the in-process listener to a
        // `<id>.opentunnel.xyz` URL (the phone can then reach it from anywhere).
        const res = await rpc.call<CompanionStatus>("companion.update", { tunnel: next });
        setStatus(res);
        setTunnelMode(res.tunnel ?? next);
      } catch (e) {
        setTunnelMode(!next);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    })();
  };

  const mintPair = (): void => {
    setPairBusy(true);
    setPairError(undefined);
    void (async () => {
      try {
        const res = await rpc.call<PairMint>("companion.pair");
        setPair(res);
        // Default to the companion's own first address (the tunnel when it is
        // on): it needs nothing installed on the phone, so it is the safe
        // default. The user can pick a Tailscale or local address instead.
        setPairBaseUrl(res.urls[0]);
      } catch (e) {
        setPairError(e instanceof Error ? e.message : String(e));
      } finally {
        setPairBusy(false);
      }
    })();
  };

  // The QR encodes the dial address the user chose (or the first minted one).
  const pairBase =
    pair && pairBaseUrl && pair.urls.includes(pairBaseUrl) ? pairBaseUrl : pair?.urls[0];
  const pairLink = pair && pairBase ? pairUrl(pairBase, pair.code) : undefined;
  const hasTunnelAddress = !!status?.dialUrls?.some((d) => d.kind === "tunnel");
  const pairQr = (() => {
    if (!pairLink) return undefined;
    try {
      const qr = qrcode(0, "M");
      qr.addData(pairLink);
      qr.make();
      return qr.createDataURL(4, 8);
    } catch {
      return undefined;
    }
  })();

  const toggleStartAtLogin = (): void => {
    const next = !startAtLogin;
    setStartAtLogin(next);
    setSaving(true);
    setError(undefined);
    void (async () => {
      try {
        // One click cascades: the login item runs the *detached* companion, so
        // the host also enables the server + background mode (visible above).
        const res = await rpc.call<CompanionStatus>("companion.update", { startAtLogin: next });
        setStatus(res);
        setStartAtLogin(res.startAtLogin ?? next);
        setGlobalMode(res.global ?? next);
      } catch (e) {
        setStartAtLogin(!next);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    })();
  };

  /** One click out of a stuck waiting state: bind every interface, so the
   *  companion starts even when the mesh/VPN address is slow to appear. */
  const bindAllInterfaces = async (): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      const res = await rpc.call<CompanionStatus>("companion.update", { hostname: "0.0.0.0" });
      setStatus(res);
      setHostname(res.config.hostname);
      setGlobalMode(res.global ?? false);
      setStartAtLogin(res.startAtLogin ?? false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const autostartAction = (action: "retry" | "remove"): void => {
    setSaving(true);
    setError(undefined);
    void (async () => {
      try {
        const res = await rpc.call<CompanionStatus>("companion.autostart", { action });
        setStatus(res);
        setStartAtLogin(res.startAtLogin ?? false);
        setGlobalMode(res.global ?? false);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    })();
  };

  const copyUrl = async (value?: string): Promise<void> => {
    const target = value ?? status?.url;
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target);
    } catch {
      setError("Could not copy. Select the URL manually.");
    }
  };

  const toggleRemind = (): void => {
    const next = !remind;
    setRemind(next);
    void (async () => {
      try {
        const res = await rpc.call<MobileRemindState>("mobile.remind.set", { remind: next });
        setRemind(res.remind);
        clearRemindLocal();
      } catch {
        // Older host without the RPC — persist locally only.
        writeRemindLocal(next);
      }
    })();
  };

  const openStore = (): void => {
    if (!MOBILE_APP.storeUrl) return;
    void rpc.call("url.open", { url: MOBILE_APP.storeUrl }).catch(() => undefined);
  };

  const openBeta = (): void => {
    if (!MOBILE_APP.learnMoreUrl) return;
    void rpc.call("url.open", { url: MOBILE_APP.learnMoreUrl }).catch(() => undefined);
  };

  const passwordConfigured = status?.passwordSet === true;
  const passwordWeak = passwordDirty
    ? password.length > 0 && password.length < MIN_COMPANION_PASSWORD_LENGTH
    : status?.passwordWeak === true;
  const plainHttpRemote = !isLoopbackHost(hostname) && !tunnelMode;

  return (
    <Drawer
      title="Mobile & Companion"
      onClose={onClose}
      actions={
        <span
          className={`companion-state-pill${status?.running ? " on" : ""}`}
          title="Extension-owned stable HTTP gateway for the phone app"
        >
          <span className={`dot ${status?.running ? "ok" : "off"}`} />
          {status ? (status.running ? "running" : "stopped") : "checking"}
        </span>
      }
    >
      <div className="companion-layout">
        <section className="companion-promo">
          <div className="mobile-hero">
            <span className="mobile-hero-icon" aria-hidden>
              <Icon name="mobile" size={24} />
            </span>
            <div className="mobile-hero-text">
              <span className="mobile-hero-name">{MOBILE_APP.name}</span>
              <span className="mobile-hero-tag">{MOBILE_APP.tagline}</span>
            </div>
          </div>
          <div
            className="mobile-shots"
            role="img"
            aria-label={`${MOBILE_APP.name} on a phone and on a tablet`}
          >
            <span className="mobile-shot mobile-shot-phone" aria-hidden />
            <span className="mobile-shot mobile-shot-tablet" aria-hidden />
          </div>
          <ul className="mobile-bullets">
            {MOBILE_APP.bullets.map((b) => (
              <li key={b}>
                <Icon name="check" size={13} />
                <span>{b}</span>
              </li>
            ))}
          </ul>
          <div className="mobile-cta">
            {MOBILE_APP.status === "live" && MOBILE_APP.storeUrl ? (
              <button type="button" className="primary" onClick={openStore}>
                Get it on Google Play
              </button>
            ) : MOBILE_APP.learnMoreUrl ? (
              <button type="button" className="primary" onClick={openBeta}>
                Join the closed test
              </button>
            ) : undefined}
            {MOBILE_APP.status !== "live" && (
              <button
                type="button"
                className={`chip${remind ? " on" : ""}`}
                title="Show a reminder in the extension when the app is released"
                onClick={toggleRemind}
              >
                {remind ? "Reminder on" : "Remind me"}
              </button>
            )}
            <span className="mobile-price">{MOBILE_APP.pricing}</span>
          </div>
        </section>

        <section className="companion-overview">
          <div className="companion-status-card">
            <div className="companion-status-copy">
              <span className={`dot ${status?.running ? "ok" : "off"}`} />
              <div>
                <strong>
                  {!status
                    ? "Checking companion status"
                    : !status.running
                      ? "Companion is stopped"
                      : status.detached
                        ? "Running in the background"
                        : status.ownerUnidentified
                          ? "Running — this window cannot identify the owner"
                          : status.inProcess
                            ? status.selfInProcess
                              ? "Running in this window"
                              : "Running in another window"
                            : "Running"}
                </strong>
                <span>
                  {!status
                    ? "Reading the companion host."
                    : status.running
                      ? "Your phone can use the connection details below."
                      : "Start the gateway when you want to connect your phone."}
                </span>
              </div>
            </div>
            <div className="companion-actions">
              {!status?.running ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => void start()}
                  disabled={saving}
                  title="Save settings and start the gateway"
                >
                  Start
                </button>
              ) : (
                <button
                  type="button"
                  className="danger"
                  onClick={() => void stop()}
                  disabled={saving}
                  title="Stop the gateway"
                >
                  Stop
                </button>
              )}
              <button
                type="button"
                className="chip"
                onClick={() => void restart()}
                disabled={saving || !status?.running}
                title="Restart gateway"
              >
                Restart
              </button>
            </div>
          </div>
          {error && <div className="composer-error companion-error">{error}</div>}
          {warning && (
            <div className="companion-inline-warning">
              <div>
                <strong>{warning.title}</strong>
                <span>{warning.body}</span>
              </div>
            </div>
          )}
          {status?.waitingFor && !status.running && (
            <div className="companion-inline-warning">
              <div>
                <strong>Waiting for {status.waitingFor}</strong>
                <span>
                  The mesh/VPN address is not up yet. The companion will start automatically.
                </span>
              </div>
              <button
                type="button"
                className="chip"
                disabled={saving || (!password && !passwordConfigured)}
                onClick={() => void bindAllInterfaces()}
                title={
                  password || passwordConfigured
                    ? "Bind every interface instead, so the companion starts even before the mesh is up"
                    : "Set a password first — binding every interface without one is refused"
                }
              >
                Bind all interfaces
              </button>
            </div>
          )}
        </section>

        <details className="companion-section" open>
          <summary>
            <span>Pair your phone or tablet</span>
            <span className="companion-section-meta">
              {status?.dialUrls?.length
                ? `${status.dialUrls.length} address${status.dialUrls.length > 1 ? "es" : ""}`
                : "URL and sign-in"}
            </span>
          </summary>
          <div className="companion-section-body">
            {status?.dialUrls && status.dialUrls.length > 0 ? (
              <div className="companion-dial">
                {status.dialUrls.length > 1 && (
                  <div className="companion-section-note">
                    Bound to {status.bind}. Copy the address your phone can reach.
                  </div>
                )}
                {status.dialUrls.map((d) => (
                  <div key={d.url} className="companion-dial-row">
                    <div className="companion-dial-copy">
                      <code className="companion-url" title={d.url}>
                        {d.url}
                      </code>
                      <span className="micro">{d.label}</span>
                    </div>
                    <button
                      type="button"
                      className="chip"
                      onClick={() => void copyUrl(d.url)}
                      title={`Copy ${d.url}`}
                    >
                      Copy
                    </button>
                  </div>
                ))}
                {hasTunnelAddress && (
                  <div className="companion-section-note">
                    Tailscale is recommended when the phone has it installed: it is fast and works
                    from any network. A local Wi-Fi address is fastest when the phone is on the same
                    network. The public tunnel needs nothing installed and works anywhere, but its
                    latency depends on your distance from OpenCode's relay.
                  </div>
                )}
                {status.dialReachable === false && (
                  <div className="companion-section-note warning">
                    This address is only reachable on this machine. Bind to 0.0.0.0 with a password
                    for phone access.
                  </div>
                )}
              </div>
            ) : status?.running && status.dialReachable === false ? (
              <div className="companion-section-note warning">
                This address is only reachable on this machine. Bind to 0.0.0.0 with a password for
                phone access.
              </div>
            ) : (
              <div className="companion-section-note">
                Start the companion to reveal a phone URL.
              </div>
            )}
            <div className="companion-credentials">
              <div>
                <span>Username</span>
                <code>{username || "opencode"}</code>
              </div>
              <div>
                <span>Password</span>
                <code>{passwordConfigured ? "••••••••" : "Not set"}</code>
              </div>
            </div>
            <div className="companion-section-note">
              Use these details in the companion app. The gateway uses HTTP + SSE on the fixed port.
            </div>
            {plainHttpRemote && (
              <div className="companion-section-note warning">
                This bind uses plain HTTP on your local network: credentials, file contents and
                terminal input are not encrypted. Use the public tunnel, Tailscale, or bind
                127.0.0.1 when you do not need LAN access.
              </div>
            )}
          </div>
        </details>

        <details className="companion-section" open>
          <summary>
            <span>Scan to pair</span>
            <span className="companion-section-meta">{pair ? "Ready" : "Optional"}</span>
          </summary>
          <div className="companion-section-body">
            {!pair ? (
              <>
                <div className="companion-section-note">
                  Show a one-time QR the companion app scans, so the phone needs no typed password.
                  You can choose which address the QR uses once it is generated. Tailscale is
                  recommended when the phone has it (fast, works from any network); a local address
                  is fastest on the same network, and the tunnel works anywhere with nothing
                  installed.
                </div>
                <button
                  type="button"
                  className="chip"
                  disabled={pairBusy || !status?.running}
                  onClick={mintPair}
                >
                  {pairBusy ? "Preparing…" : "Show pairing QR"}
                </button>
                {!status?.running && (
                  <div className="companion-section-note warning">Start the companion to pair.</div>
                )}
              </>
            ) : (
              <>
                <div className="companion-section-note">
                  Scan with the companion app. The code works once and expires in{" "}
                  {Math.round(pair.expires_in / 60)} minutes.
                </div>
                {pair.urls.length > 1 && (
                  <div className="companion-form">
                    <label>
                      Address the QR uses
                      <select
                        className="companion-select"
                        value={pairBase ?? ""}
                        onChange={(e) => setPairBaseUrl(e.target.value)}
                      >
                        {pair.urls.map((u) => {
                          const label =
                            status?.dialUrls?.find((d) => d.url === u)?.label ?? "Address";
                          return (
                            <option key={u} value={u}>
                              {label}
                            </option>
                          );
                        })}
                      </select>
                      <small>{pairBase ?? ""}</small>
                    </label>
                  </div>
                )}
                {pair.urls.length > 1 && (
                  <div className="companion-section-note">
                    Tailscale is recommended if the phone has it: fast, and it works from any
                    network. A local Wi-Fi address is fastest on the same network. The tunnel needs
                    nothing installed but depends on your distance from OpenCode's relay.
                  </div>
                )}
                {pairQr ? (
                  <img className="companion-qr" src={pairQr} alt="Pairing QR code" />
                ) : null}
                <div className="companion-dial-row">
                  <div className="companion-dial-copy">
                    <code className="companion-url" title={pairLink}>
                      {pairLink}
                    </code>
                    <span className="micro">One-time link</span>
                  </div>
                  <button
                    type="button"
                    className="chip"
                    onClick={() => pairLink && void copyUrl(pairLink)}
                  >
                    Copy
                  </button>
                </div>
                <button type="button" className="chip" disabled={pairBusy} onClick={mintPair}>
                  {pairBusy ? "Preparing…" : "New code"}
                </button>
              </>
            )}
            {pairError && <div className="companion-section-note warning">{pairError}</div>}
          </div>
        </details>

        <details className="companion-section">
          <summary>
            <span>Paired devices</span>
            <span className="companion-section-meta">
              {devices.length > 0 ? `${devices.length}` : "None tracked"}
            </span>
          </summary>
          <div className="companion-section-body">
            <div className="companion-section-note">
              Paired devices can be revoked individually. Devices paired before this update used the
              older token format and are not listed; change the companion password to sign every
              device out.
            </div>
            {devices.length === 0 ? (
              <div className="companion-section-note">
                No devices paired with a revocable token.
              </div>
            ) : (
              devices.map((device) => (
                <div key={device.id} className="companion-dial-row">
                  <div className="companion-dial-copy">
                    <code className="companion-url" title={device.id}>
                      {device.label || `Device ${device.id.slice(0, 8)}`}
                    </code>
                    <span className="micro">
                      Expires {new Date(device.expiresAt).toLocaleDateString()}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="chip"
                    disabled={saving}
                    onClick={() => void revokeDevice(device.id)}
                    title="Sign this device out immediately"
                  >
                    Revoke
                  </button>
                </div>
              ))
            )}
            <button type="button" className="chip" onClick={() => void refreshDevices()}>
              Refresh
            </button>
          </div>
        </details>

        <details className="companion-section" open>
          <summary>
            <span>Background and startup</span>
            <span className="companion-section-meta">
              {globalMode || startAtLogin || tunnelMode ? "Configured" : "Optional"}
            </span>
          </summary>
          <div className="companion-section-body">
            <label className="companion-toggle">
              <input
                type="checkbox"
                checked={globalMode}
                disabled={saving}
                onChange={toggleGlobal}
              />
              <span>
                <strong>Keep running after VS Code closes</strong>
                <small>Uses a detached process and system-tray icon.</small>
              </span>
            </label>
            {globalMode && status?.running && (
              <div className="companion-section-note">
                {status.detached
                  ? status.owned
                    ? "Started by this window and stays up after VS Code closes."
                    : "Running as a background process; closing a window leaves it up."
                  : status.inProcess
                    ? "This window is serving the companion in-process, so there is no tray icon yet."
                    : "Background process starting…"}
                {status.pid ? ` PID ${status.pid}.` : ""}
                {status.hostVersion ? ` Version ${status.hostVersion}.` : ""}
              </div>
            )}
            <label className="companion-toggle">
              <input
                type="checkbox"
                checked={tunnelMode}
                disabled={saving}
                onChange={toggleTunnel}
              />
              <span>
                <strong>Reach it from anywhere (public tunnel)</strong>
                <small>
                  Publishes an https://&lt;id&gt;.opentunnel.xyz URL so the phone needs no VPN. TLS
                  terminates here, but anyone with the URL can reach the companion, so keep a
                  password set. It needs nothing installed on the phone, but its latency depends on
                  your distance from OpenCode's relay, so Tailscale (when installed) or a local
                  address is usually faster.
                </small>
              </span>
            </label>
            {tunnelMode && (
              <div
                className={`companion-section-note${
                  status?.tunnelState?.state === "error" ? " warning" : ""
                }`}
              >
                {tunnelStateText(status?.tunnelState)}
              </div>
            )}
            <label className="companion-toggle">
              <input
                type="checkbox"
                checked={startAtLogin}
                disabled={saving || status?.autostart?.state === "unavailable"}
                onChange={toggleStartAtLogin}
              />
              <span>
                <strong>Start automatically when you log in</strong>
                <small>Runs the companion after a reboot without opening VS Code.</small>
              </span>
            </label>
            {status?.autostart && (
              <div
                className={`companion-section-note${status.autostart.state === "broken" ? " warning" : ""}`}
              >
                {status.autostart.label}
                {(status.autostart.actions.includes("retry") ||
                  status.autostart.actions.includes("remove")) && (
                  <div className="companion-inline-actions">
                    {status.autostart.actions.includes("retry") && (
                      <button
                        type="button"
                        className="chip"
                        disabled={saving}
                        onClick={() => autostartAction("retry")}
                        title="Rewrite the startup files and re-register the login item"
                      >
                        Try again
                      </button>
                    )}
                    {status.autostart.actions.includes("remove") && (
                      <button
                        type="button"
                        className="chip danger"
                        disabled={saving}
                        onClick={() => autostartAction("remove")}
                        title="Delete the startup files and the login item"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </details>

        <details className="companion-section">
          <summary>
            <span>Server settings</span>
            <span className="companion-section-meta">
              {hostname || "127.0.0.1"}:{port}
            </span>
          </summary>
          <div className="companion-section-body">
            <div className="companion-form">
              <div className="companion-form-grid">
                <label>
                  Hostname
                  <input
                    value={hostname}
                    onChange={(e) => setHostname(e.target.value)}
                    placeholder="127.0.0.1 or 0.0.0.0"
                  />
                  <small>0.0.0.0 = LAN, requires a password.</small>
                </label>
                <label>
                  Port
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value) || 12421)}
                    min={1}
                    max={65535}
                  />
                </label>
                <label>
                  Username
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="opencode"
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setPasswordDirty(true);
                    }}
                    placeholder={
                      passwordConfigured
                        ? "Leave blank to keep the current password"
                        : "long random value"
                    }
                  />
                  <small>
                    {passwordConfigured
                      ? "Stored securely on this machine; leave blank to keep it."
                      : "Leave empty for loopback-only access with a private local token."}
                  </small>
                  <div className="companion-password-actions">
                    <button type="button" className="chip" onClick={generatePassword}>
                      Generate strong password
                    </button>
                    {passwordConfigured && (
                      <button type="button" className="chip" onClick={clearPassword}>
                        Clear password
                      </button>
                    )}
                  </div>
                  {!passwordConfigured &&
                    !status?.loopbackTokenActive &&
                    !(passwordDirty && password.length > 0) && (
                      <small className="companion-inline-warning">
                        No password: any local process or user account can call the companion API.
                      </small>
                    )}
                  {!passwordConfigured && status?.loopbackTokenActive && (
                    <small className="companion-inline-warning">
                      Loopback access uses a private local token. Set a password to allow phone or
                      LAN access.
                    </small>
                  )}
                  {passwordWeak && (
                    <small className="companion-inline-warning">
                      Use at least {MIN_COMPANION_PASSWORD_LENGTH} characters for a password exposed
                      to your network.
                    </small>
                  )}
                </label>
              </div>
              <button
                type="button"
                className="primary"
                onClick={() => void save()}
                disabled={saving}
                title="Save hostname, port, and credentials without starting or stopping"
              >
                {saving ? "Saving…" : "Save server settings"}
              </button>
              <details className="companion-subdetails">
                <summary>Advanced CORS</summary>
                <label>
                  Allowed origins, comma separated
                  <input
                    value={cors}
                    onChange={(e) => setCors(e.target.value)}
                    placeholder="http://localhost:5173"
                  />
                  <small>
                    Browser-only; native apps ignore CORS. List exact origins (no wildcards or
                    paths).
                  </small>
                </label>
              </details>
            </div>
          </div>
        </details>
      </div>
    </Drawer>
  );
}
