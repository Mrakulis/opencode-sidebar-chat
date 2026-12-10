/**
 * Daemon watchdog policy.
 *
 * The event pump keeps re-subscribing against the client it was built from, so
 * a daemon that dies mid-session leaves the UI looking connected while every
 * retry talks to a dead socket, and `server.autoStart` never gets a chance to
 * heal it. This module holds the timing and the decision rule; the controller
 * does the probing.
 *
 * Pure and dependency-free so the rule stays unit-testable.
 */

/** How often a connected daemon is checked. */
export const WATCHDOG_INTERVAL_MS = 15_000;

/** Per-check budget. A daemon busy compacting must not be declared dead. */
export const WATCHDOG_TIMEOUT_MS = 5_000;

/**
 * Consecutive failures before acting. One missed answer is a slow moment (a
 * long compaction, a suspended laptop); two in a row is a stopped service.
 */
export const WATCHDOG_FAILURES_BEFORE_RECOVERY = 2;

/** True when a run of probe failures means the service is gone. */
export function shouldRecoverAfterFailures(failures: number): boolean {
  return Number.isFinite(failures) && failures >= WATCHDOG_FAILURES_BEFORE_RECOVERY;
}

/** Failure counter after one probe result: reset on success, else increment. */
export function nextFailureCount(previous: number, alive: boolean): number {
  if (alive) return 0;
  const base = Number.isFinite(previous) && previous > 0 ? previous : 0;
  return base + 1;
}
