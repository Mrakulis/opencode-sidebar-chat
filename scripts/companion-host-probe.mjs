/**
 * Live probe: does the DETACHED companion host survive its parent?
 *
 * This is the whole point of global mode, and the one thing unit tests cannot
 * prove — a detached child must keep the port open after the spawning process
 * exits, and must be stoppable without PID guessing.
 *
 * Runs the real `dist/companion.js` exactly as `companionHost.ts` spawns it
 * (including ELECTRON_RUN_AS_NODE + NODE_PATH), then kills the parent and
 * re-probes to prove the server outlived it.
 *
 *   node scripts/companion-host-probe.mjs
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PORT = 12494;
const USER = "opencode";
const PASS = "probe-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const root = path.resolve(import.meta.dirname ?? ".", "..");
const script = path.join(root, "dist", "companion.js");
// This probe's own path. The spawner mode below must be entered by re-running
// THIS script (not the host); `script` is what the spawner then launches.
const selfScript = import.meta.filename ?? process.argv[1];

// Spawner mode: a throwaway PARENT whose only job is to start the host and
// exit. Invoked as `... --spawner <host args...>`. The main probe uses this so
// that "the host outlives its parent" is really exercised; spawning the host
// from the long-lived probe would leave the probe as its parent and prove
// nothing about detachment.
if (process.argv[2] === "--spawner") {
  const spawned = spawn(process.execPath, [script, ...process.argv.slice(3)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      OC2_EXTENSION_ROOT: root,
      NODE_PATH: path.join(root, "node_modules"),
    },
  });
  spawned.unref();
  process.exit(0);
}

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-probe-"));
process.on("exit", () => {
  try {
    fs.rmSync(stateDir, { recursive: true, force: true });
  } catch {}
});

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/opencode2/health`, {
      headers: { Authorization: AUTH },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

async function waitForHealth(attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    const body = await health();
    if (body) return body;
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

if (!fs.existsSync(script)) {
  fail(`${script} missing — run 'npm run build' first`);
  process.exit(1);
}

console.log(`[probe] state dir: ${stateDir}`);

// Spawn exactly like companionHost.ts does: detached, hidden, ignored stdio.
const child = spawn(
  process.execPath,
  [
    script,
    "--host",
    "127.0.0.1",
    "--port",
    String(PORT),
    "--user",
    USER,
    "--pass",
    PASS,
    "--settings",
    path.join(stateDir, "settings.json"),
  ],
  {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      OC2_EXTENSION_ROOT: root,
      NODE_PATH: path.join(root, "node_modules"),
    },
  },
);
child.unref();
console.log(`[probe] spawned detached pid ${child.pid ?? "?"}`);

const first = await waitForHealth();
if (!first) {
  fail("host never became healthy");
  try {
    process.kill(child.pid);
  } catch {}
  process.exit(1);
}
console.log(
  `[probe] healthy: pid=${first.pid} bind=${first.bind} reachable=${first.dialReachable}`,
);
console.log(
  `[probe] dial urls: ${(first.dialUrls ?? []).map((d) => `${d.url} [${d.label}]`).join(", ")}`,
);

// Free the port before the parent-exit test so the second host really binds
// (otherwise it would adopt the first via EADDRINUSE and prove nothing).
const settle = path.join(stateDir, "companion.stop");
fs.writeFileSync(settle, "stop", "utf8");
let firstStopped = false;
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 250));
  if (!(await health())) {
    firstStopped = true;
    break;
  }
}
if (!firstStopped) {
  fail(`first host (pid ${first.pid}) still answers after the stop marker`);
  try {
    process.kill(first.pid, "SIGTERM");
  } catch {}
  try {
    process.kill(first.pid, "SIGKILL");
  } catch {}
  process.exit(1);
}
console.log("[probe] first host stopped; port free");

// The real assertion: the host outlives the process that spawned it. A
// detached + unref'd child with no stdio handles must keep running once its
// parent is gone — if that is wrong, global mode silently degrades into
// window-scoped mode and the whole feature is a no-op.
//
// That cannot be proven from inside the parent, so the parent re-spawns
// itself as a throwaway "spawner" whose only job is to start the host and
// exit, then verifies health from here.
console.log("[probe] starting the host via a throwaway parent that then exits...");
// Wildcard bind on purpose: the dial-address assertion below compares health's
// advertised URLs against the live non-loopback interface table, which only
// means anything for a 0.0.0.0 bind. It is password-gated and stopped within
// seconds. (The detach assertion itself would be satisfied by a loopback bind.)
const hostArgs = [
  "--host",
  "0.0.0.0",
  "--port",
  String(PORT),
  "--user",
  USER,
  "--pass",
  PASS,
  "--settings",
  path.join(stateDir, "settings.json"),
];
const spawner = spawn(process.execPath, [selfScript, "--spawner", ...hostArgs], {
  // NOT detached: this helper is short-lived and we must reliably observe its
  // exit event. The child *it* starts (the host) is the one that is detached.
  stdio: "ignore",
  windowsHide: true,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    OC2_EXTENSION_ROOT: root,
    NODE_PATH: path.join(root, "node_modules"),
  },
});
// The throwaway parent must really exit before we probe. If it lingers (the
// timer wins), the probe is still the live parent and the assertion is void,
// so treat that as a failure rather than proceeding silently.
const spawnerExit = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve("timeout"), 10_000);
  spawner.once("exit", (code) => {
    clearTimeout(timer);
    resolve(code === 0 ? "ok" : `exit ${code}`);
  });
});
spawner.unref?.();
if (spawnerExit !== "ok") {
  fail(`throwaway parent did not exit cleanly (${spawnerExit}); detach test not meaningful`);
}

const afterParentExit = await waitForHealth(20);
if (!afterParentExit) {
  fail("host did not survive its spawning parent exiting (detach ineffective)");
} else {
  console.log(
    `[probe] host SURVIVED parent exit: pid=${afterParentExit.pid} bind=${afterParentExit.bind}`,
  );
  console.log(
    `[probe] dial urls: ${(afterParentExit.dialUrls ?? []).map((d) => `${d.url} [${d.label}]`).join(", ")}`,
  );
}

// Health has to be honest about *what* is answering and *where* a phone can
// reach it. Both were wrong live on 2026-09-15: a 0.6.82 host served a shipped
// fix's absence, and its address list was a snapshot from before the mesh
// tunnel came up (so the tray told the user to copy `169.254.1.1`).
if (afterParentExit) {
  const expectedVersion = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).version;
  if (afterParentExit.version !== expectedVersion) {
    fail(`health reports version ${afterParentExit.version}, expected ${expectedVersion}`);
  } else {
    console.log(`[probe] health reports the running build (v${afterParentExit.version})`);
  }

  const expected = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const info of addrs ?? []) {
      if (info.internal) continue;
      const family = String(info.family);
      if (family !== "IPv4" && family !== "4") continue;
      const [a, b] = info.address.split(".").map(Number);
      // The same rule the server applies: no loopback, no APIPA/link-local
      // (what a disconnected mesh adapter reports), no multicast/broadcast.
      if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) continue;
      expected.add(info.address);
    }
  }
  const reported = new Set((afterParentExit.dialUrls ?? []).map((d) => d.address));
  const missing = [...expected].filter((a) => !reported.has(a));
  const extra = [...reported].filter((a) => !expected.has(a));
  const undialable = [...reported].filter((a) => a.startsWith("169.254.") || a.startsWith("127."));
  if (undialable.length > 0) {
    fail(`health advertises undialable address(es): ${undialable.join(", ")}`);
  } else if (missing.length > 0 || extra.length > 0) {
    fail(
      `health's address list is not the live interface table (missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"})`,
    );
  } else {
    console.log(`[probe] health advertises the live table: ${[...reported].join(", ")}`);
  }
}

// Now stop it the supported way: the marker file, not a PID guess.
const marker = path.join(stateDir, "companion.stop");
fs.writeFileSync(marker, "stop", "utf8");
let stopped = false;
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 250));
  if (!(await health())) {
    stopped = true;
    break;
  }
}
if (!stopped) {
  fail("host did not stop after companion.stop marker");
  const pid = afterParentExit?.pid ?? first.pid;
  try {
    process.kill(pid);
  } catch {}
} else {
  console.log("[probe] host stopped cleanly via marker file");
}

// Settings must be wiped of the "on" state so the next window does not
// silently restart what we just stopped.
const settingsPath = path.join(stateDir, "settings.json");
if (fs.existsSync(settingsPath)) {
  const body = fs.readFileSync(settingsPath, "utf8");
  if (!body.includes('"opencode2.server.listenEnabled": false')) {
    fail(`settings did not persist disabled: ${body}`);
  } else if (!/"opencode2\.companion\.disabledAt": \d+/.test(body)) {
    // The timestamp is what lets the extension adopt this disable without
    // undoing a later re-enable.
    fail(`settings disabled marker missing a timestamp: ${body}`);
  } else {
    console.log("[probe] settings persisted listenEnabled=false + disabledAt marker");
  }
} else {
  // The stop marker shuts the host down with persistOff=false (companionMain
  // `shutdown`), so this path never writes a settings file. Only the tray
  // disable passes persistOff=true, which a headless probe cannot trigger; that
  // contract is covered by test/companionPersist.test.ts. Say the check did not
  // run instead of letting it silently pass.
  console.log(
    "[probe] settings disable check not applicable: stop-marker shutdown does not persist off",
  );
}

// ---------------------------------------------------------------------------
// Phase 3: the failure the panel used to hide.
//
// A host reads its bind/auth argv ONCE, so changing the companion password
// leaves a host whose credential no longer matches the setting. `/opencode2/health`
// then answers 401, and the old code treated that exactly like "nothing is
// there": the panel said "running in another window" and Stop did nothing,
// because the stop was gated on a 200. Seen live 2026-10-14 from VSCodium on
// Linux, where the tray (the other stop control) often cannot be drawn at all.
//
// Two things must hold: a 401 must be DISTINGUISHABLE from silence (so the
// reason can be named), and the host must stop anyway (the marker is written
// unconditionally, with the recorded pid as a fallback).
// ---------------------------------------------------------------------------
console.log("[probe] phase 3: a companion this window cannot authenticate to");
const third = spawn(
  process.execPath,
  [
    script,
    "--host",
    "127.0.0.1",
    "--port",
    String(PORT),
    "--user",
    USER,
    "--pass",
    PASS,
    "--settings",
    path.join(stateDir, "settings.json"),
  ],
  {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      OC2_EXTENSION_ROOT: root,
      NODE_PATH: path.join(root, "node_modules"),
    },
  },
);
third.unref();

const thirdHealth = await waitForHealth(30);
if (!thirdHealth) {
  fail("phase 3: host never became healthy");
  try {
    process.kill(third.pid);
  } catch {}
} else {
  const wrongAuth = "Basic " + Buffer.from(`${USER}:not-the-password`).toString("base64");
  let status = 0;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/opencode2/health`, {
      headers: { Authorization: wrongAuth },
      signal: AbortSignal.timeout(2000),
    });
    status = res.status;
  } catch {
    status = 0;
  }
  if (status !== 401) {
    fail(`phase 3: wrong-password health answered ${status || "nothing"}, expected 401`);
  } else {
    console.log("[probe] a 401 is distinguishable from a dead port (the reason can be named)");
  }

  // What the extension now does the moment the companion is switched off.
  fs.writeFileSync(marker, "stop", "utf8");
  let gone = false;
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await health())) {
      gone = true;
      break;
    }
  }
  if (!gone) {
    fail("phase 3: a host that answers 401 could not be stopped by the marker");
    try {
      process.kill(third.pid);
    } catch {}
  } else {
    console.log("[probe] the 401 host stopped via the marker, which is no longer gated on a 200");
  }
}

// Phase 4) Three spawners deciding "nothing is running" in the same instant must
// still produce exactly ONE host.
//
// This is the duplicate the user sees as the companion "opening several times".
// The window between the health probe and the bind is wide enough for peers to
// race into it, and the loser used to adopt the winner's port, write its own pid
// into companion.json and create a second tray icon instead of exiting. Measured
// live 2026-11-03: 43 extra hosts across 73 launches.
{
  const burstPort = 12_493;
  const burstDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-burst-"));
  const healthAt = async (port) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/opencode2/health`, {
        headers: { Authorization: AUTH },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok ? await res.json() : undefined;
    } catch {
      return undefined;
    }
  };

  if (await healthAt(burstPort)) {
    fail(`burst: port ${burstPort} is already in use, cannot test the race`);
  } else {
    const children = [];
    for (let i = 0; i < 3; i++) {
      const child = spawn(
        process.execPath,
        [
          script,
          "--host",
          "127.0.0.1",
          "--port",
          String(burstPort),
          "--user",
          USER,
          "--pass",
          PASS,
          "--settings",
          path.join(burstDir, "settings.json"),
        ],
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1",
            OC2_EXTENSION_ROOT: root,
            NODE_PATH: path.join(root, "node_modules"),
          },
        },
      );
      child.unref();
      children.push(child);
    }
    console.log(`[probe] burst: spawned 3 hosts at once on port ${burstPort}`);

    let ready;
    for (let i = 0; i < 40; i++) {
      ready = await healthAt(burstPort);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    try {
      if (!ready) {
        fail("burst: no host became healthy");
      } else {
        // Losers must be gone within a moment of losing the bind.
        await new Promise((r) => setTimeout(r, 3_000));
        const alive = children.filter((child) => {
          try {
            process.kill(child.pid, 0);
            return true;
          } catch {
            return false;
          }
        });
        let log = "";
        try {
          log = fs.readFileSync(path.join(burstDir, "companion.log"), "utf8");
        } catch {}
        const started = log
          .split("\n")
          .filter((line) => line.includes("companion host ready")).length;
        const duplicates = log
          .split("\n")
          .filter((line) => line.includes("exiting as a duplicate")).length;
        let runtimePid;
        try {
          runtimePid = JSON.parse(
            fs.readFileSync(path.join(burstDir, "companion.json"), "utf8"),
          ).pid;
        } catch {}

        if (alive.length !== 1) {
          fail(`burst: ${alive.length} hosts still alive, expected exactly 1`);
        } else if (started !== 1) {
          fail(`burst: ${started} hosts logged "ready", expected 1`);
        } else if (duplicates !== 2) {
          fail(`burst: ${duplicates} hosts logged "exiting as a duplicate", expected 2`);
        } else if (runtimePid !== ready.pid) {
          fail(`burst: companion.json names pid ${runtimePid}, the listener is ${ready.pid}`);
        } else {
          console.log(
            `[probe] burst: exactly one host survived (pid=${ready.pid}), 2 duplicates exited, ` +
              "companion.json names the listener",
          );
        }
      }
    } finally {
      // Clean up via the marker every host watches, even after a failed burst.
      try {
        fs.writeFileSync(path.join(burstDir, "companion.stop"), "stop", "utf8");
      } catch {}
      let stopped = false;
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (!(await healthAt(burstPort))) {
          stopped = true;
          break;
        }
      }
      if (!stopped) {
        for (const child of children) {
          try {
            process.kill(child.pid, "SIGTERM");
          } catch {}
        }
      }
      fs.rmSync(burstDir, { recursive: true, force: true });
    }
  }
}

if (!process.exitCode) console.log("PASS: companion host is detachable and controllable");
