import { Icon } from "./icons";

/** The modifier users actually press, so the hints are not wrong on a Mac. */
const MOD = /Mac|iPhone|iPad/.test(
  typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent,
)
  ? "Cmd"
  : "Ctrl";

/** State of the CLI a fresh install would have to provide. */
export interface CliInstallPrompt {
  /** No CLI resolved at all. */
  missing: boolean;
  /** A CLI resolved but is older than the supported major. */
  unsupported: boolean;
  /** Version the resolved (unsupported) binary reported. */
  installed?: string;
  /** Ordered commands a fresh install would try, most likely first. */
  commands?: string[];
  /** A fresh install is running right now. */
  installing?: boolean;
}

interface ConnectionGateProps {
  /** Only rendered while not connected. */
  conn: "connecting" | "error";
  connDetail?: string;
  /** Set when no usable CLI is installed, so the gate offers to install it. */
  cliInstall?: CliInstallPrompt;
  onOpenSettings(): void;
  onStartCli(): void;
  onInstallCli(): void;
  /** Opens the OpenCode website when no install method exists on this machine. */
  onOpenInstallGuide(): void;
  onRestart(): void;
}

/** Empty state shown when no session is active and the service isn't connected. */
export function ConnectionGate({
  conn,
  connDetail,
  cliInstall,
  onOpenSettings,
  onStartCli,
  onInstallCli,
  onOpenInstallGuide,
  onRestart,
}: ConnectionGateProps) {
  const needsCli = cliInstall?.missing === true || cliInstall?.unsupported === true;
  const canInstall = (cliInstall?.commands?.length ?? 0) > 0;
  return (
    <div className="empty">
      {conn === "connecting" ? (
        <>
          <h2>Connecting…</h2>
          <p>Looking for the OpenCode V2 background service.</p>
          {connDetail && <code className="err-detail">{connDetail}</code>}
          <button type="button" className="chip" onClick={onOpenSettings}>
            Open Settings
          </button>
        </>
      ) : needsCli ? (
        <>
          <h2>{cliInstall?.missing ? "OpenCode CLI not installed" : "OpenCode CLI unsupported"}</h2>
          <p>
            {cliInstall?.missing
              ? canInstall
                ? "The OpenCode 2 CLI was not found on this machine. Install it to start the background service."
                : "The OpenCode 2 CLI was not found on this machine. Install it from the OpenCode website, then restart the background service."
              : `OpenCode CLI ${cliInstall?.installed ?? "?"} is older than the version this extension needs. Install the current release to continue.`}
          </p>
          {connDetail && <code className="err-detail">{connDetail}</code>}
          <button
            type="button"
            className="primary"
            disabled={cliInstall?.installing === true}
            title={
              canInstall
                ? `Tries, in order:\n${cliInstall?.commands?.join("\n")}`
                : "Opens the OpenCode website"
            }
            onClick={canInstall ? onInstallCli : onOpenInstallGuide}
          >
            {cliInstall?.installing === true ? "Installing…" : "Install OpenCode CLI"}
          </button>
          <button type="button" className="chip" onClick={onRestart}>
            <span className="chip-ico">
              <Icon name="refresh" size={12} />
            </span>
            Restart Background Service
          </button>
        </>
      ) : (
        <>
          <h2>Service unreachable</h2>
          {connDetail && <code className="err-detail">{connDetail}</code>}
          <button type="button" className="primary" onClick={onStartCli}>
            Start OpenCode
          </button>
          <button type="button" className="chip" onClick={onRestart}>
            <span className="chip-ico">
              <Icon name="refresh" size={12} />
            </span>
            Restart Background Service
          </button>
        </>
      )}
    </div>
  );
}

/** Empty state shown when connected but with no sessions yet. */
export function NoSessionsState({ onNewSession }: { onNewSession(): void }) {
  return (
    <div className="empty">
      <h2>No sessions yet</h2>
      <button type="button" className="primary" onClick={onNewSession}>
        New session
      </button>
      <div className="empty-hints">
        <span className="micro">
          <kbd>/</kbd> commands &amp; skills
        </span>
        <span className="micro">
          <kbd>@</kbd> attach a file
        </span>
        <span className="micro">
          <kbd>{MOD} K</kbd> switch sessions
        </span>
        <span className="micro">
          <kbd>⋯</kbd> menu: settings, mobile, more
        </span>
      </div>
    </div>
  );
}
