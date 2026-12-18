/**
 * Per-method RPC timeouts for the webview -> extension-host bridge.
 *
 * The bridge used one hardcoded 30s limit for every call. Several calls are
 * legitimately slow - a `/btw` question is a full model generation, and
 * `prompt.interrupt` waits for the run to settle - so the UI reported a failure
 * while the host was still working, and the result was discarded. Measured live
 * on this machine: 31 of 483 sampled turns (6.4%) ran past 30s, the longest at
 * 249.5s, so this is a real bug rather than a theoretical one.
 *
 * Bounded work gets a generous ceiling; everything else keeps the tight default
 * so a genuinely stuck call still surfaces instead of hanging forever.
 */

/** Default for every method not listed below. */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/** Upper bound any entry may use, so nothing is effectively unbounded. */
export const MAX_RPC_TIMEOUT_MS = 600_000;

/**
 * Methods whose work is bounded but routinely exceeds the default. Keep this
 * list short and justified: an entry is a promise that the call does finish.
 */
const LONG_RUNNING_MS: Record<string, number> = {
  // A full model generation over the session context, not a request/ack.
  "btw.ask": MAX_RPC_TIMEOUT_MS,
  // Waits for the interrupted run to settle (`session.wait`) before answering.
  "prompt.interrupt": MAX_RPC_TIMEOUT_MS,
  // File dialog plus serialization of a whole session.
  "session.export": 300_000,
  "session.import": 300_000,
  // Git worktree operations on large repositories.
  "worktree.create": 300_000,
  "worktree.remove": 300_000,
  "worktree.refresh": 300_000,
  // The replacement transaction can include several durable REST mutations and
  // reconciliation reads. It is bounded, but 30s is too tight on a slow service.
  "inbox.replace": 120_000,
  // Remote MCP handshakes can stall on the far side.
  "mcp.add": 120_000,
  "mcp.connect": 120_000,
  // Reading a large or network-mounted file for the viewer.
  "attachment.preview": 120_000,
};

/** The timeout for one RPC method, in milliseconds. */
export function timeoutForMethod(method: string): number {
  return Object.hasOwn(LONG_RUNNING_MS, method)
    ? (LONG_RUNNING_MS[method] ?? DEFAULT_RPC_TIMEOUT_MS)
    : DEFAULT_RPC_TIMEOUT_MS;
}
