import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { CliUpdateState } from "../../src/protocol";
import { rpc } from "./rpc";

/** Mirrors CLI_INSTALL_GUIDE_URL in src/cliUpdate.ts (kept local: that module is host-only). */
const CLI_INSTALL_GUIDE_URL = "https://opencode.ai/docs/";

export interface CliUpdateActions {
  cliUpdate: CliUpdateState | undefined;
  /** Set by the event router when the host pushes fresh state. */
  setCliUpdate: Dispatch<SetStateAction<CliUpdateState | undefined>>;
  /** Run the CLI update; the host reports the outcome and pushes new state. */
  applyCliUpdate(): Promise<void>;
  /** Fresh install (the sidebar's Install button); the host pushes progress. */
  installCli(): Promise<void>;
  /** Opens the OpenCode install page when nothing on this machine can install. */
  openInstallGuide(): Promise<void>;
}

/**
 * CLI currency state and actions for the header pill.
 *
 * The pill is the whole surface: it shows the installed and available versions
 * and clicking it installs the update. There is no banner and no skip — an
 * available update stays visible until it is taken. `updating` comes from the
 * host state, so there is no separate busy flag here.
 *
 * Progress arrives through the `cliUpdate` push, so only the request path lives
 * here. The RPC is fire-and-forget: an install can outlast the webview's 30s
 * timeout, so the final outcome (and a refusal like "not npm-managed") reaches
 * the UI as a state push, not as the RPC response — which is why `result` is
 * surfaced here by watching it, not by reading the reply.
 */
export function useCliUpdate(
  notify: (message: string, tone?: "ok" | "error") => void,
): CliUpdateActions {
  const [cliUpdate, setCliUpdate] = useState<CliUpdateState | undefined>();
  /** Latest `notify`, so the result effect never re-runs on identity churn. */
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  /** Last result already surfaced, so a re-push of the same state does not repeat it. */
  const lastResultRef = useRef<string | undefined>(undefined);

  // The host explains a refusal (not npm-managed, nothing to install) and the
  // install outcome in `result`, and tags the kind in `resultTone`; a finished
  // update reads green. With no banner left, that line has to reach the notice
  // bar or a click would appear to do nothing.
  useEffect(() => {
    const result = cliUpdate?.result;
    if (result && result !== lastResultRef.current) {
      lastResultRef.current = result;
      notifyRef.current(result, cliUpdate?.resultTone);
    } else if (!result) {
      lastResultRef.current = undefined;
    }
  }, [cliUpdate]);

  const applyCliUpdate = useCallback(async (): Promise<void> => {
    try {
      const next = await rpc.call<CliUpdateState>("cli.update");
      if (next) setCliUpdate(next);
    } catch (e) {
      notifyRef.current(`Couldn't update the CLI: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const installCli = useCallback(async (): Promise<void> => {
    try {
      const next = await rpc.call<CliUpdateState>("cli.install");
      if (next) setCliUpdate(next);
    } catch (e) {
      notifyRef.current(`Couldn't install the CLI: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const openInstallGuide = useCallback(async (): Promise<void> => {
    try {
      await rpc.call("url.open", { url: CLI_INSTALL_GUIDE_URL });
    } catch (e) {
      notifyRef.current(
        `Couldn't open the OpenCode website: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }, []);

  return {
    cliUpdate,
    setCliUpdate,
    applyCliUpdate,
    installCli,
    openInstallGuide,
  };
}
