/**
 * Login-time launcher for the detached companion host — `dist/companionBoot.js`.
 *
 * This bundle is copied into the autostart payload directory
 * (`~/.opencode2/autostart/companion-boot.js`) and executed there by the
 * per-user login entry. It is deliberately tiny and stdlib-only:
 *
 *  - The OS entry only has to name a *stable* file. The extension's own install
 *    directory is version-stamped and changes on every update, so pointing the
 *    login entry straight at `dist/companion.js` would break after an update
 *    that happened while VS Code was closed.
 *  - Keeping the decision logic here (instead of in a generated .vbs/.sh shim)
 *    means it is the same on every platform, is unit-testable, and fails safe:
 *    a missing payload, `enabled:false`, a deleted bundle or a changed schema
 *    are all no-ops that record a plain-language reason for the UI.
 *  - It never starts a duplicate: when a companion already answers the payload's
 *    port (a VS Code window started one, or a peer login entry won the race),
 *    that counts as success and no host is spawned (see `./companionBootProbe`).
 *
 * It never throws and always exits 0 — a login item that shows an error dialog
 * is worse than one that quietly does nothing and reports why in
 * `last-attempt.json`.
 */

import { spawn } from "node:child_process";
import {
  createLaunchProbe,
  readPayload,
  resolveBootCandidates,
  writeAutostartAttempt,
  type ResolvedLaunch,
} from "./companionAutostart";
import { existingCompanionProbe } from "./companionBootProbe";

/**
 * How long a spawned host must stay up to count as started.
 *
 * A detached spawn "succeeds" even when the host dies a moment later at module
 * load (a broken package, an unavailable bind address). Counting that as success
 * is what made a dead companion invisible: `last-attempt.json` said `ok: true`
 * while nothing was running. So we watch the child for this long and treat any
 * exit in that window as a failure.
 */
const SURVIVAL_MS = 2_500;

type Outcome = { ok: true } | { ok: false; detail: string };

/** Spawn one candidate install and watch it long enough to call it started. */
function tryCandidate(
  program: string,
  args: string[],
  candidate: ResolvedLaunch,
  extraEnv: Record<string, string> | undefined,
): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: Outcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    try {
      const child = spawn(program, [candidate.script, ...args], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          // The host's credential: the payload file is written owner-only, while
          // argv would expose it to every local user.
          ...(extraEnv ?? {}),
          // VS Code's binary is electron; this is what makes it behave as node
          // (the same contract as the extension's own spawn).
          ELECTRON_RUN_AS_NODE: "1",
          NODE_PATH: candidate.nodePath,
          OC2_EXTENSION_ROOT: candidate.extensionRoot,
        },
      });
      child.once("error", (error) => settle({ ok: false, detail: error.message }));
      child.once("exit", (code, signal) =>
        settle({ ok: false, detail: `exited immediately (${code ?? signal ?? "unknown"})` }),
      );
      child.once("spawn", () => {
        child.unref();
        // Intentionally NOT unref'd: this timer is the only handle keeping the
        // loop alive long enough to observe whether the host survives.
        setTimeout(() => settle({ ok: true }), SURVIVAL_MS);
      });
    } catch (error) {
      settle({ ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  });
}

/** Injected by tests; production uses the real probe and spawn. */
export interface BootDeps {
  /** True when a companion already answers. */
  serving?: (args: string[]) => Promise<boolean>;
  /** Start one candidate install. */
  start?: typeof tryCandidate;
}

export async function launch(dir: string, deps: BootDeps = {}): Promise<void> {
  const payload = readPayload(dir);
  if (!payload) {
    writeAutostartAttempt(dir, { ok: false, reason: "no-payload" });
    return;
  }
  if (!payload.enabled) {
    // Expected state: the login entry exists but was switched off.
    writeAutostartAttempt(dir, { ok: false, reason: "disabled" });
    return;
  }

  const candidates = resolveBootCandidates(payload, createLaunchProbe());
  if (candidates.length === 0) {
    writeAutostartAttempt(dir, { ok: false, reason: "bundle-missing" });
    return;
  }

  // A companion started by a VS Code window, or by a peer login entry that beat
  // us to the port, may already be serving. Spawning anyway is what produced
  // duplicate hosts and duplicate tray icons (measured 2026-11-03: 43 extras
  // over 73 launches). "Already running" is a success: the phone has its URL.
  const serving = deps.serving ?? existingCompanionProbe;
  if (await serving(payload.args)) {
    writeAutostartAttempt(dir, { ok: true, detail: "already running; no duplicate started" });
    return;
  }

  const start = deps.start ?? tryCandidate;
  let detail = "the companion did not start";
  let tried = 0;
  for (const candidate of candidates) {
    const outcome = await start(payload.program, payload.args, candidate, payload.env);
    if (outcome.ok) {
      // Record *which* install ended up running: "recovered" means a different
      // (newer) install than the payload named, "fell back" means the preferred
      // one died and the recorded one took over. Both used to be invisible.
      writeAutostartAttempt(dir, {
        ok: true,
        detail: candidate.recovered
          ? "recovered new install"
          : tried > 0
            ? `fell back to the recorded install after ${tried} failed start(s)`
            : undefined,
      });
      return;
    }
    detail = outcome.detail;
    tried++;
  }
  writeAutostartAttempt(dir, { ok: false, reason: "spawn-failed", detail });
}

launch(__dirname)
  .catch((error: unknown) => {
    try {
      writeAutostartAttempt(__dirname, {
        ok: false,
        reason: "spawn-failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    } catch {
      /* nothing left to report to */
    }
  })
  .finally(() => process.exit(0));
