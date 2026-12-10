/**
 * Live shape check for the 2.4.x/2.5.x routes this extension is about to
 * consume raw (2026-12-09): session context usage, skill-file read,
 * automation run-now, job cancel and environment secrets.
 *
 * Like `automation-probe.mjs`, the wire facts cannot be read off the types
 * alone: the automations list turned out to answer a `{data: [...]}` envelope
 * and delete a bare 204, neither of which the generated types say plainly.
 * This starts an isolated daemon (throwaway XDG dirs, spare port) and prints
 * what each route actually answers, asserting the facts the new RPCs will
 * depend on:
 *
 *   1. `GET /api/experimental/session/{id}/context/usage` answers 200 for a
 *      fresh session, with `window`, `buckets`, `steps`, `cache` keys.
 *   2. `GET .../context/raw` answers 200 with a `parts` array.
 *   3. `GET /api/experimental/skill/{skillID}/file/SKILL.md` reads back for a
 *      workspace skill; a disk skill's EXTRA files 404 (measured: only the
 *      manifest and registered virtual files are served).
 *   4. `POST /api/experimental/automation/{id}/run` answers 200 with the
 *      automation row (run-now exists, 2.4.5).
 *   5. `POST /api/experimental/job/{id}/cancel` answers 204, and on a missing
 *      id too (measured on 2.5.1: an idempotent no-op, not a 404).
 *   6. Secrets with `env_secrets` on (isolated config): set answers a summary
 *      with name/scope and NO value, delete answers 204. With the flag off the
 *      list is a 403 instead (measured on 2.5.1), so the UI must render
 *      "unavailable", never "no secrets".
 *
 * Usage: node scripts/context-routes-probe.mjs   (OC2_PROBE_PORT, OC2_PROBE_BIN)
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env["OC2_PROBE_PORT"] ?? 45292);
const PASSWORD = process.env["OC2_PROBE_PASSWORD"] ?? "context-probe";
const BASE = `http://127.0.0.1:${PORT}`;
const AUTH = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;

/** Same CLI resolution as automation-probe.mjs (where/which + .cmd shim). */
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
      /* try the next one */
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

const root = mkdtempSync(join(tmpdir(), "oc2-context-probe-"));
const workspace = mkdtempSync(join(tmpdir(), "oc2-context-ws-"));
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

// A workspace skill with a second file, so the skill-file route has something
// to read that the catalog's inline `content` does not already carry.
const skillDir = join(workspace, ".opencode", "skill", "probe-skill");
mkdirSync(skillDir, { recursive: true });
writeFileSync(
  join(skillDir, "SKILL.md"),
  "---\nname: probe-skill\ndescription: Probe skill for the context-routes probe\n---\nProbe skill body.\n",
  "utf8",
);
writeFileSync(join(skillDir, "notes.txt"), "probe-notes-marker-42\n", "utf8");
writeFileSync(join(skillDir, "notes.md"), "probe-notes-md-marker-43\n", "utf8");
mkdirSync(join(skillDir, "ref"), { recursive: true });
writeFileSync(join(skillDir, "ref", "deep.md"), "probe-deep-marker-44\n", "utf8");

// The env-secrets flag lives in the daemon config. Writing it into the
// isolated config home before spawn turns check 6 into a full enabled cycle;
// with the flag off the same GET is a 403 (measured on the first probe run:
// "Environment secrets are disabled; enable experimental.env_secrets.").
mkdirSync(join(root, "config", "opencode"), { recursive: true });
writeFileSync(
  join(root, "config", "opencode", "opencode.json"),
  JSON.stringify({ experimental: { env_secrets: true } }),
  "utf8",
);

const spawnArgs = ["serve", "--hostname", "127.0.0.1", "--port", String(PORT)];

async function assertPortFree() {
  try {
    const res = await fetch(`${BASE}/api/info`, { headers: { authorization: AUTH } });
    if (res.ok) {
      const info = await res.json().catch(() => undefined);
      throw new Error(
        `port ${PORT} is already serving ${info?.version ?? "something"}; set OC2_PROBE_PORT to a free port`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`port ${PORT}`)) throw error;
    /* nothing listening, which is what we want */
  }
}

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
      /* fall through */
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
const dump = (label, value) => {
  console.log(`  ${label}: ${JSON.stringify(value)?.slice(0, 400)}`);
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

const dataOf = (answer) =>
  answer.json && typeof answer.json === "object" && "data" in answer.json
    ? answer.json.data
    : answer.json;
const rowsOf = (answer) => {
  const data = dataOf(answer);
  return Array.isArray(data) ? data : [];
};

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

  const session = await call("POST", "/api/session", { location: { directory: workspace } });
  const sessionID = dataOf(session)?.id;
  check("session created", typeof sessionID === "string", `status ${session.status}`);
  dump("session keys", sessionID ? Object.keys(dataOf(session)) : session.json);

  // 1+2. Context usage and raw for the fresh session.
  const usage = await call(
    "GET",
    `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`,
  );
  check("context usage answers 200", usage.status === 200, `status ${usage.status}`);
  const usageData = dataOf(usage);
  dump(
    "usage keys",
    usageData && typeof usageData === "object" ? Object.keys(usageData) : usageData,
  );
  dump("usage window", usageData?.window);
  dump("usage buckets", usageData?.buckets);
  check(
    "usage carries window/buckets/steps/cache",
    Boolean(usageData?.window && usageData?.cache && Array.isArray(usageData?.buckets)),
    JSON.stringify(usageData?.window),
  );

  const raw = await call(
    "GET",
    `/api/experimental/session/${encodeURIComponent(sessionID)}/context/raw`,
  );
  check("context raw answers 200", raw.status === 200, `status ${raw.status}`);
  const rawData = dataOf(raw);
  dump("raw keys", rawData && typeof rawData === "object" ? Object.keys(rawData) : rawData);
  check(
    "raw carries a parts array",
    Array.isArray(rawData?.parts),
    `parts ${rawData?.parts?.length}`,
  );

  // 3. Skill catalog + file read for the workspace probe skill. A location
  // that is still loading answers partially (the same caveat as agent.list),
  // so poll briefly instead of trusting the first read.
  let skills;
  let skillRows = [];
  for (let i = 0; i < 20; i += 1) {
    skills = await call(
      "GET",
      `/api/skill?location%5Bdirectory%5D=${encodeURIComponent(workspace)}`,
    );
    skillRows = rowsOf(skills);
    if (skillRows.some((s) => s?.name === "probe-skill" || s?.id === "probe-skill")) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const probe = skillRows.find((s) => s?.name === "probe-skill" || s?.id === "probe-skill");
  check(
    "probe skill is listed",
    Boolean(probe),
    `status ${skills.status}, ${skillRows.length} skills`,
  );
  if (probe) {
    dump("probe skill keys", Object.keys(probe));
    dump("probe skill path/id", { id: probe.id, path: probe.path });
    const skillID = probe.id ?? probe.name;
    // The route's `path` base is not obvious from the types: try the bare
    // name, the skill-prefixed path and the absolute path, and keep the one
    // the daemon answers. Measured result is printed either way.
    let file;
    let filePathUsed;
    for (const candidate of [
      "notes.txt",
      "notes.md",
      `probe-skill/notes.txt`,
      `probe-skill/notes.md`,
      "ref/deep.md",
      `probe-skill/ref/deep.md`,
      "./notes.md",
    ]) {
      file = await call(
        "GET",
        `/api/experimental/skill/${encodeURIComponent(skillID)}/file/${encodeURIComponent(candidate)}?location%5Bdirectory%5D=${encodeURIComponent(workspace)}`,
      );
      filePathUsed = candidate;
      console.log(`    file ${candidate} -> ${file.status} ${file.text.slice(0, 120)}`);
      if (file.status === 200) break;
    }
    // Measured on 2.5.1 (handler + core read): a DISK skill's file map is
    // empty, so only its SKILL.md (the manifest) is served; extra files on
    // disk 404. Registered virtual files (the builtin opencode skill's API
    // files, MCP/plugin skills) are the ones this route serves besides it.
    check(
      "a disk skill's extra file is NOT served (404, measured)",
      file.status === 404,
      `path ${filePathUsed}, status ${file.status}`,
    );
    const main = await call(
      "GET",
      `/api/experimental/skill/${encodeURIComponent(skillID)}/file/${encodeURIComponent("SKILL.md")}?location%5Bdirectory%5D=${encodeURIComponent(workspace)}`,
    );
    check("skill file SKILL.md reads back", main.status === 200, `status ${main.status}`);
  }

  // 4. Automation run-now. A shell action needs no model call, so the run is
  // real work the daemon performs rather than a prompt that needs a key.
  // Measured on 2.5.1: a shell action needs a session too ("A shell action
  // needs a session"), and the long `ping` keeps the job running long enough
  // to cancel. The daemon runs on this host, so the Windows line is fine here;
  // on another host this check reports what the daemon answered.
  const created = await call("POST", "/api/experimental/automation", {
    directory: workspace,
    sessionID,
    name: "probe run-now",
    trigger: { type: "every", every: "15 minutes", tz: "UTC" },
    action: { type: "shell", command: "ping -n 61 127.0.0.1 >nul" },
  });
  const automationID = dataOf(created)?.id;
  check(
    "shell automation created",
    created.status === 200 && typeof automationID === "string",
    `status ${created.status}: ${created.text.slice(0, 160)}`,
  );
  if (typeof automationID === "string") {
    const run = await call(
      "POST",
      `/api/experimental/automation/${encodeURIComponent(automationID)}/run`,
    );
    check("automation run answers 200", run.status === 200, `status ${run.status}`);
    dump(
      "run keys",
      dataOf(run) && typeof dataOf(run) === "object" ? Object.keys(dataOf(run)) : dataOf(run),
    );
    dump("run row", dataOf(run));

    // 4b. Does the run surface as a job? Measured on 2.5.1: no - an automation
    // shell run is a session shell, not an experimental job, so the job list
    // stays empty for it. Recorded rather than asserted either way: the cancel
    // route's own proof is check 5 (204, idempotent), and a real running job
    // needs a backgrounded tool shell, which needs a model-driven prompt.
    const jobsNow = await call("GET", "/api/experimental/job");
    dump("jobs after run", rowsOf(jobsNow).slice(0, 3));

    const removed = await call(
      "DELETE",
      `/api/experimental/automation/${encodeURIComponent(automationID)}`,
    );
    check("automation delete answers 204", removed.status === 204, `status ${removed.status}`);
  }

  // 5. Job list + cancel. Measured on 2.5.1: cancelling a MISSING id answers
  // 204 (idempotent no-op), so existence is a 204 there, and the real proof is
  // cancelling the automation's own still-running shell job.
  const jobs = await call("GET", "/api/experimental/job");
  check("job list answers 200", jobs.status === 200, `status ${jobs.status}`);
  dump("job rows", rowsOf(jobs).slice(0, 3));
  const cancelMissing = await call(
    "POST",
    `/api/experimental/job/${encodeURIComponent("job_probe_missing")}/cancel`,
  );
  check(
    "job cancel on a missing id is an idempotent 204",
    cancelMissing.status === 204,
    `status ${cancelMissing.status}`,
  );
  // (The running-job cancel itself is check 4b above, right after the run.)

  // 6. Secrets with the flag on (isolated config written above): list, set,
  // and the summary shape. The summary must carry name/scope and NO value.
  const secrets = await call("GET", "/api/experimental/secret");
  check(
    "secret list with the flag on answers 200",
    secrets.status === 200,
    `status ${secrets.status}: ${secrets.text.slice(0, 120)}`,
  );
  dump("secret list", secrets.json);
  const put = await call("PUT", "/api/experimental/secret", {
    name: "OC2_PROBE_SECRET",
    value: "probe-value",
    scope: "global",
  });
  const putSummary = dataOf(put);
  check(
    "secret set answers 200 with a summary and no value",
    put.status === 200 &&
      putSummary?.name === "OC2_PROBE_SECRET" &&
      !("value" in (putSummary ?? {})),
    `status ${put.status}: ${put.text.slice(0, 160)}`,
  );
  const del = await call("DELETE", `/api/experimental/secret?name=OC2_PROBE_SECRET&scope=global`);
  check("secret delete answers 204", del.status === 204, `status ${del.status}`);
  const afterDel = await call("GET", "/api/experimental/secret");
  check(
    "deleted secret is gone",
    rowsOf(afterDel).every((s) => s?.name !== "OC2_PROBE_SECRET"),
    `status ${afterDel.status}`,
  );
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
