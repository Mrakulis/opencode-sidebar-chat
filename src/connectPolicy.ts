/**
 * Connection-attempt policy: when to start a daemon, when to poll the one
 * already starting, and when a quiet discovery check is allowed.
 *
 * vscode-free and pure so every branch is unit-testable in plain node (the
 * controller itself imports `vscode`), the same pattern as `daemonWatchdog.ts`
 * and `flatpak.ts`.
 */

/** Whether an attempt may spawn `<cli> serve --service`, and why. */
export interface StartDecision {
  /** True when this attempt should spawn a daemon. */
  spawn: boolean;
  /** One clause for the debug log ("a service started 4s ago is still registering"). */
  reason: string;
}

/**
 * One start per registration window.
 *
 * A retry (or a second attempt from the gate) that runs inside the window must
 * poll the daemon the first attempt already started instead of adding another.
 * The CLI rewrites its registration file on start, so overlapping spawns make
 * the file flap under the poller and leave several daemons behind. An explicit
 * action (`forced`) always starts a fresh service, because that is what the
 * user asked for.
 */
export function decideStart(input: {
  now: number;
  startedAt?: number;
  windowMs: number;
  forced: boolean;
}): StartDecision {
  if (input.forced) return { spawn: true, reason: "an explicit start was requested" };
  if (input.startedAt === undefined) {
    return { spawn: true, reason: "no service has been started yet" };
  }
  const age = input.now - input.startedAt;
  if (age >= input.windowMs) {
    return {
      spawn: true,
      reason: `the service started ${Math.round(age / 1000)}s ago never registered`,
    };
  }
  return {
    spawn: false,
    reason: `a service started ${Math.round(age / 1000)}s ago is still registering`,
  };
}

/** True while a start made earlier is still inside its registration window. */
export function startPending(
  startedAt: number | undefined,
  now: number,
  windowMs: number,
): boolean {
  return startedAt !== undefined && now - startedAt < windowMs;
}

/** Whether the disconnected discovery observer may check right now, and why not. */
export interface ObserverGate {
  allowed: boolean;
  /** True when the reason is temporary, so the observer should keep waiting. */
  transient: boolean;
  reason: string;
}

/**
 * The observer only runs when nothing else owns the connection: a connect
 * attempt in flight, a scheduled retry, a daemon still registering or a fixed
 * `server.baseUrl` all mean discovery is not the source of truth at that
 * moment. It never spawns, so it must also never overlap a spawn.
 *
 * `transient` tells the caller whether re-arming makes sense. A fixed baseUrl or
 * an established connection is permanent, and waiting on it forever would be a
 * no-op timer loop.
 */
export function observerAllowed(input: {
  connected: boolean;
  connecting: boolean;
  retryScheduled: boolean;
  startPending: boolean;
  explicitUrl: boolean;
}): ObserverGate {
  if (input.connected) return { allowed: false, transient: false, reason: "already connected" };
  if (input.connecting) {
    return { allowed: false, transient: true, reason: "a connect attempt is in progress" };
  }
  if (input.retryScheduled) {
    return { allowed: false, transient: true, reason: "a retry is already scheduled" };
  }
  if (input.startPending) {
    return { allowed: false, transient: true, reason: "a started service is still registering" };
  }
  if (input.explicitUrl) {
    return { allowed: false, transient: false, reason: "a fixed server URL is configured" };
  }
  return { allowed: true, transient: false, reason: "no service is attached" };
}

/** Delay before the next discovery check: `baseMs`, doubling up to `maxMs`. */
export function nextObserveDelay(attempt: number, baseMs: number, maxMs: number): number {
  const step = attempt > 0 ? attempt : 0;
  return Math.min(baseMs * 2 ** step, maxMs);
}
