import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SessionSummary } from "./rpc";

export interface SessionsState {
  sessions: SessionSummary[];
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  activeRunning: ReadonlySet<string>;
  setActiveRunning: Dispatch<SetStateAction<ReadonlySet<string>>>;
  busySessions: Record<string, boolean>;
  setBusySessions: Dispatch<SetStateAction<Record<string, boolean>>>;
  /** Mirror of `busySessions` for handlers that must not close over stale state. */
  busySessionsRef: RefObject<Record<string, boolean>>;
  /** The session currently open, if any. */
  active: SessionSummary | undefined;
  /** True when the active session is currently executing. */
  busy: boolean;
}

/**
 * Session-list state shared across the app: the list itself, the cross-window
 * running set, and the per-session busy flags (with a ref mirror so push
 * handlers never read a stale value), plus the derived active/busy values.
 *
 * The refresh functions stay in `App`: `refreshSessions` also rebuilds the
 * location set the pending-list RPCs are scoped to.
 */
export function useSessions(activeId: string | undefined): SessionsState {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeRunning, setActiveRunning] = useState<ReadonlySet<string>>(new Set<string>());
  const [busySessions, setBusySessions] = useState<Record<string, boolean>>({});
  const busySessionsRef = useRef<Record<string, boolean>>({});

  useEffect(() => {
    busySessionsRef.current = busySessions;
  }, [busySessions]);

  const active = useMemo(() => sessions.find((s) => s.id === activeId), [sessions, activeId]);
  const busy = activeId ? busySessions[activeId] === true : false;

  return {
    sessions,
    setSessions,
    activeRunning,
    setActiveRunning,
    busySessions,
    setBusySessions,
    busySessionsRef,
    active,
    busy,
  };
}
