import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { rpc } from "../lib/rpc";

interface PtyRow {
  id?: string;
  title?: string;
  command?: string;
  status?: string;
}

interface Props {
  onClose(): void;
  /** Working directory for a new terminal (active session folder or workspace). */
  cwd?: string;
  /** Router tick: pty.created / .exited / .deleted. */
  refreshTick?: number;
}

/**
 * Interactive terminal.
 *
 * The bytes live in the extension host: it owns the authenticated WebSocket to
 * the daemon (the webview must never hold service credentials) and forwards
 * output as `ptyData` messages while input goes back as `ptyInput`. xterm only
 * renders and collects keystrokes.
 */
export function TerminalPanel({ onClose, cwd, refreshTick = 0 }: Props) {
  const [tabs, setTabs] = useState<PtyRow[]>([]);
  const [activeID, setActiveID] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [exited, setExited] = useState<string | undefined>(undefined);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activeRef = useRef<string | undefined>(undefined);
  activeRef.current = activeID;
  /**
   * Output per pty. Every attached terminal keeps its socket open, so a tab
   * that is not on screen would otherwise lose whatever arrived while it was
   * hidden; buffering and replaying on switch keeps tabs honest.
   */
  const buffersRef = useRef<Map<string, string[]>>(new Map());
  const MAX_BUFFER = 200_000;

  /** Decode a host frame: plain text, or `\0b64:...` for raw bytes. */
  const decode = (data: string): string | Uint8Array => {
    if (data.startsWith("\u0000b64:")) {
      const raw = atob(data.slice(5));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
    return data;
  };

  /** Create the emulator once and keep it attached to the host element. */
  const ensureTerm = useCallback((): Terminal | undefined => {
    if (termRef.current) return termRef.current;
    const host = hostRef.current;
    if (!host) return undefined;
    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 12,
      scrollback: 5000,
      theme: { background: "#00000000" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try {
      fit.fit();
    } catch {
      /* the panel can be measured as zero-height on the first paint */
    }
    term.onData((data) => {
      const id = activeRef.current;
      if (id) rpc.postPtyInput(id, data);
    });
    term.onResize(({ cols, rows }) => {
      const id = activeRef.current;
      if (id) void rpc.call("pty.resize", { ptyID: id, cols, rows }).catch(() => undefined);
    });
    termRef.current = term;
    fitRef.current = fit;
    return term;
  }, []);

  /** Attach to one terminal, opening a session if none is running. */
  const open = useCallback(
    async (ptyID: string | undefined): Promise<void> => {
      const term = ensureTerm();
      if (!term) return;
      if (!ptyID) return;
      const switched = activeRef.current !== ptyID;
      if (switched) {
        term.clear();
        setExited(undefined);
      }
      setActiveID(ptyID);
      activeRef.current = ptyID;
      const res = await rpc.call<{ ok: boolean; error?: string }>("pty.connect", { ptyID });
      if (!res?.ok) setError(res?.error ?? "could not attach to the terminal");
      else setError(undefined);
      const buffered = buffersRef.current.get(ptyID);
      // Replay only after clear(); clicking the active tab or refreshing the
      // list would otherwise print the whole buffer a second time. Decode each
      // original frame separately: the buffer mixes plain text and `\0b64:`
      // binary frames, and one bad frame must not blank the rest.
      if (switched && buffered && buffered.length > 0) {
        for (const frame of buffered) {
          try {
            term.write(decode(frame));
          } catch {
            /* skip a corrupted frame rather than losing the whole history */
          }
        }
      }
      fitRef.current?.fit();
    },
    [ensureTerm],
  );

  /** List terminals, creating one the first time the panel is opened. */
  const refresh = useCallback(async (): Promise<void> => {
    try {
      const rows = await rpc.call<PtyRow[]>("pty.list");
      const list = (Array.isArray(rows) ? rows : []).filter((r) => typeof r.id === "string");
      setTabs(list);
      const wanted = activeRef.current ?? list[list.length - 1]?.id;
      if (wanted) {
        await open(wanted);
        return;
      }
      const created = await rpc.call<PtyRow>("pty.create", {
        ...(cwd ? { cwd } : {}),
        title: "OpenCode terminal",
      });
      if (created?.id) {
        setTabs([created]);
        await open(created.id);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [cwd, open]);

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshTick]);

  // Terminal output and socket closure arrive on the push channel.
  useEffect(() => {
    return rpc.onPush((msg) => {
      if (msg.type === "ptyData") {
        const frames = buffersRef.current.get(msg.ptyID) ?? [];
        frames.push(msg.data);
        let total = frames.reduce((n, f) => n + f.length, 0);
        while (total > MAX_BUFFER && frames.length > 1) {
          total -= frames.shift()?.length ?? 0;
        }
        if (total > MAX_BUFFER && frames.length === 1) {
          frames[0] = (frames[0] ?? "").slice(-MAX_BUFFER);
        }
        buffersRef.current.set(msg.ptyID, frames);
        if (msg.ptyID !== activeRef.current) return;
        try {
          termRef.current?.write(decode(msg.data));
        } catch {
          /* ignore a malformed binary frame */
        }
        return;
      }
      if (msg.type === "ptyExit") {
        if (msg.ptyID !== activeRef.current) return;
        setExited(`terminal closed${typeof msg.code === "number" ? ` (${msg.code})` : ""}`);
        void rpc.call<PtyRow[]>("pty.list").then((rows) => {
          if (Array.isArray(rows)) setTabs(rows);
        });
      }
    });
  }, []);

  // Keep the emulator sized to the panel.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = new ResizeObserver(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* transient zero-size during a layout change */
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // Dispose the emulator when the panel closes, and drop every socket: they
  // belong to this panel, and leaving them open would leak one connection per
  // closed panel while the daemon-side terminals keep running.
  useEffect(() => {
    return () => {
      for (const id of buffersRef.current.keys()) {
        void rpc.call("pty.disconnect", { ptyID: id }).catch(() => undefined);
      }
      buffersRef.current.clear();
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  const newTerminal = async (): Promise<void> => {
    try {
      const created = await rpc.call<PtyRow>("pty.create", {
        ...(cwd ? { cwd } : {}),
        title: "OpenCode terminal",
      });
      if (!created?.id) return;
      await refresh();
      await open(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const closeTerminal = async (ptyID: string): Promise<void> => {
    try {
      await rpc.call("pty.remove", { ptyID });
      if (activeRef.current === ptyID) {
        activeRef.current = undefined;
        setActiveID(undefined);
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="terminal-panel" aria-label="Terminal">
      <header className="terminal-head">
        <span className="drawer-title">terminal</span>
        <div className="terminal-tabs">
          {tabs.map((tab) => {
            const id = tab.id ?? "";
            return (
              <span key={id} className={`terminal-tab${id === activeID ? " on" : ""}`}>
                <button
                  type="button"
                  className="terminal-tab-label"
                  title={tab.command ?? id}
                  onClick={() => void open(id)}
                >
                  {tab.title ?? tab.command ?? "terminal"}
                </button>
                <button
                  type="button"
                  className="terminal-tab-close"
                  title="Close this terminal"
                  onClick={() => void closeTerminal(id)}
                >
                  ×
                </button>
              </span>
            );
          })}
          <button
            type="button"
            className="chip"
            title="Open another terminal"
            onClick={() => void newTerminal()}
          >
            + terminal
          </button>
        </div>
        <button
          type="button"
          className="iconbtn"
          title="Close the terminal panel"
          aria-label="Close terminal"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      {error && <div className="shell-error">{error}</div>}
      {exited && <div className="usage-hint">{exited} · press “+ terminal” for a new one.</div>}
      <div className="terminal-host" ref={hostRef} />
    </section>
  );
}
