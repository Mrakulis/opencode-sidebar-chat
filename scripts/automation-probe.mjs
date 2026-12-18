/**
 * Live check of the automations repoint (2026-12-09).
 *
 * The defect this guards against cannot be caught by types or by a unit test:
 * 2.3.1 REMOVED the `/api/experimental/schedule` routes the 1.21.0 panel called,
 * and a bare 404 reads to the client as "this daemon has no such feature". So
 * this starts an isolated daemon (throwaway XDG dirs, spare port, no service
 * registration) and asserts the wire facts the panel now depends on:
 *
 *   1. `GET /api/experimental/automation` answers 200 with a `{data: [...]}`
 *      envelope - the list is NOT a bare array on 2.4.6.
 *   2. `GET /api/experimental/schedule` answers 404, i.e. the fallback is for
 *      older daemons only and the automations-first order is what makes a
 *      current daemon work.
 *   3. A created automation lists with `trigger` / `lastRunAt` / `runCount` and
 *      WITHOUT the schedule-era `when` / `lastFiredAt`, which is what
 *      `src/automationRows.ts` maps.
 *   4. pause and resume answer 200, and delete answers 204 with an EMPTY body -
 *      the case `daemonCall` turns into `{}` rather than `undefined`, so a
 *      successful remove is not misreported as a refusal.
 *
 * Measured on CLI 2.4.6 (2026-12-09): durations on `every` are human readable
 * ("15 minutes"; `1h`, `60m` and ISO `PT1H` are all rejected), and a shell
 * action requires a session, so this creates a session and schedules a prompt.
 *
 * Usage: node scripts/automation-probe.mjs   (OC2_PROBE_PORT, OC2_PROBE_BIN)
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env["OC2_PROBE_PORT"] ?? 45291);
/**
 * A plain `serve` still authenticates: the password comes from
 * `OPENCODE_SERVER_PASSWORD` (measured on 2.4.6 - there is no `--password` flag,
 * and a daemon started without it answers `401` to every route).
 */
const PASSWORD = process.env["OC2_PROBE_PASSWORD"] ?? "automation-probe";
const BASE = `http://127.0.0.1:${PORT}`;
const AUTH = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;

/**
 * Locate a spawnable CLI. `where`/`which` answers a shim on npm installs (a
 * `.ps1`, a `.cmd`, a shell script), so the first candidate that can report its
 * own version wins, and a Windows `.cmd` is handed to `cmd /c`.
 */
function resolveCli(name) {
  const candidates = [];
  if (process.env["OC2_PROBE_BIN"]) candidates.push(process.env["OC2_PROBE_BIN"]);
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    candidates.push(
      ...out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
  } catch {
    /* not on PATH */
  }
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", shell: false });
      return { bin: candidate, viaCmd: false };
    } catch {
      /* try the next one, and the .cmd shim beside a bare npm entry */
    }
  }
  const bare = candidates.find((c) => !/\.(exe|cmd|ps1|bat)$/i.test(c));
  if (bare) {
    try {
      execFileSync(`${bare}.cmd`, ["--version"], { stdio: "ignore", shell: true });
      return { bin: `${bare}.cmd`, viaCmd: true };
    } catch {
      /* nothing spawnable */
    }
  }
  return undefined;
}

const resolved = resolveCli("opencode") ?? resolveCli("opencode2");
if (!resolved) {
  console.error("no spawnable opencode CLI found (set OC2_PROBE_BIN)");
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), "oc2-automation-probe-"));
const workspace = mkdtempSync(join(tmpdir(), "oc2-automation-ws-"));
const env = {
  ...process.env,
  OPENCODE_SERVER_PASSWORD: PASSWORD,
  XDG_STATE_HOME: join(root, "state"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  HOME: root,
  USERPROFILE: root,
};

const spawnArgs = ["serve", "--hostname", "127.0.0.1", "--port", String(PORT)];

/**
 * A leftover daemon on this port would be answered instead of the one spawned
 * here, which silently turns the probe into a check of some other build. That is
 * exactly what happened on 2026-12-09: killing the `cmd` wrapper left the real
 * process alive, the next run bound-failed, and a 2.5.1 probe reported 2.4.6.
 */
async function assertPortFree() {
  try {
    const res = await fetch(`${BASE}/api/info`, { headers: { authorization: AUTH } });
    // ANY HTTP answer means something is listening: a daemon with a different
    // password answers 401 and an unrelated local server answers 404, but the
    // new daemon still cannot bind the port.
    const info = await res.json().catch(() => undefined);
    throw new Error(
      `port ${PORT} is already serving HTTP ${res.status} (${info?.version ?? "other process"}); set OC2_PROBE_PORT to a free port`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`port ${PORT}`)) throw error;
    /* nothing listening, which is what we want */
  }
}

/** Kill the daemon AND its children: the CLI is spawned through a `.cmd` shim. */
function stopDaemon() {
  if (daemon.exitCode !== null || daemon.signalCode !== null) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(daemon.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    } catch {
      /* fall through to the plain kill */
    }
  }
  daemon.kill();
}

await assertPortFree();
const daemon = spawn(
  resolved.viaCmd ? (process.env.ComSpec ?? "cmd.exe") : resolved.bin,
  resolved.viaCmd ? ["/c", resolved.bin, ...spawnArgs] : spawnArgs,
  { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
);
let daemonErr = "";
daemon.stderr?.on("data", (chunk) => {
  daemonErr = `${daemonErr}${String(chunk)}`.slice(-4000);
});

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed += 1;
};

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: AUTH,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

/** The envelope the list route answers (`{data: [...]}`), or a bare array. */
const rowsOf = (answer) => (Array.isArray(answer.json) ? answer.json : (answer.json?.data ?? []));

async function waitForUp() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/info`, { headers: { authorization: AUTH } });
      if (res.ok) return (await res.json()) ?? {};
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("daemon never answered");
}

try {
  const info = await waitForUp();
  console.log(`binary: ${resolved.bin}`);
  console.log(`daemon: ${info.version ?? "?"} on ${PORT}`);

  const automation = await call("GET", "/api/experimental/automation");
  check("automation list route exists", automation.status === 200, `status ${automation.status}`);
  check(
    "automation list answers a data envelope",
    automation.status === 200 && Array.isArray(automation.json?.data),
    JSON.stringify(automation.json)?.slice(0, 60),
  );

  const schedule = await call("GET", "/api/experimental/schedule");
  check(
    "schedule route is gone, so the fallback is legacy-only",
    schedule.status === 404,
    `status ${schedule.status}`,
  );

  const session = await call("POST", "/api/session", { location: { directory: workspace } });
  const sessionID = session.json?.data?.id ?? session.json?.id;
  check(
    "session created for a prompt automation",
    typeof sessionID === "string",
    `status ${session.status}`,
  );

  const created = await call("POST", "/api/experimental/automation", {
    directory: workspace,
    name: "probe automation",
    trigger: { type: "every", every: "15 minutes", tz: "UTC" },
    action: { type: "prompt", prompt: "probe", to: { session: sessionID } },
  });
  const id = created.json?.data?.id ?? created.json?.id;
  check(
    "create answers 200 with an id",
    created.status === 200 && typeof id === "string",
    String(id),
  );

  if (typeof id === "string") {
    const list = await call(
      "GET",
      `/api/experimental/automation?directory=${encodeURIComponent(workspace)}`,
    );
    const row = rowsOf(list).find((r) => r?.id === id);
    check("created automation is listed", Boolean(row));
    if (row) {
      check(
        "row carries the trigger shape we map",
        row.trigger?.type === "every",
        JSON.stringify(row.trigger),
      );
      check(
        "row carries name and status",
        typeof row.name === "string" && typeof row.status === "string",
        `${row.name}/${row.status}`,
      );
      check(
        "row carries runCount (not surfaced)",
        typeof row.runCount === "number",
        String(row.runCount),
      );
      check(
        "row has no schedule-era keys",
        row.when === undefined && row.lastFiredAt === undefined,
        `when=${String(row.when)} lastFiredAt=${String(row.lastFiredAt)}`,
      );
    }

    if (String(info.version ?? "").localeCompare("2.6.0", undefined, { numeric: true }) >= 0) {
      const renamed = await call(
        "PATCH",
        `/api/experimental/automation/${encodeURIComponent(id)}`,
        {
          name: "probe automation renamed",
        },
      );
      check("PATCH name answers 200", renamed.status === 200, `status ${renamed.status}`);
      const afterRename = await call(
        "GET",
        `/api/experimental/automation?directory=${encodeURIComponent(workspace)}`,
      );
      const renamedRow = rowsOf(afterRename).find((r) => r?.id === id);
      check(
        "renamed automation is listed with the new name",
        renamedRow?.name === "probe automation renamed",
        String(renamedRow?.name),
      );
      const promptTimeout = await call(
        "PATCH",
        `/api/experimental/automation/${encodeURIComponent(id)}`,
        { timeout: "1 minute" },
      );
      check(
        "PATCH timeout on a prompt action is refused",
        promptTimeout.status === 400,
        `status ${promptTimeout.status}`,
      );
    }

    const paused = await call(
      "POST",
      `/api/experimental/automation/${encodeURIComponent(id)}/pause`,
    );
    check("pause answers 200", paused.status === 200, `status ${paused.status}`);
    const resumed = await call(
      "POST",
      `/api/experimental/automation/${encodeURIComponent(id)}/resume`,
    );
    check("resume answers 200", resumed.status === 200, `status ${resumed.status}`);

    const removed = await call("DELETE", `/api/experimental/automation/${encodeURIComponent(id)}`);
    // 204 with an empty body: the case that must not read as a refusal.
    check("delete answers 204", removed.status === 204, `status ${removed.status}`);
    const after = await call("GET", "/api/experimental/automation");
    check(
      "deleted automation is gone",
      rowsOf(after).every((r) => r?.id !== id),
    );
  }
} catch (error) {
  console.error(`probe error: ${error instanceof Error ? error.message : String(error)}`);
  if (daemonErr.trim()) console.error(`daemon stderr:\n${daemonErr.trim()}`);
  failed += 1;
} finally {
  stopDaemon();
  await new Promise((r) => setTimeout(r, 800));
  for (const dir of [root, workspace]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* windows can hold a handle briefly */
    }
  }
}

console.log(failed === 0 ? "CLEAN" : `${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
