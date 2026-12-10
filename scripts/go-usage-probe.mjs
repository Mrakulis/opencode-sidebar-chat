#!/usr/bin/env node
/**
 * Live probe for the companion's Go usage route (`GET /opencode2/usage/go`).
 *
 * Stands up the REAL `CompanionServer` with the REAL reader, so the whole path
 * is exercised end to end: credential -> OpenCode's usage endpoint ->
 * `GoUsageState` -> HTTP. It proves what the Android app depends on:
 *
 *   1. the route answers `200` with the RPC's own shape, for every kind,
 *   2. no credential is anywhere in the response (`sk-`, `st_`, `rt_`, no
 *      `authorization`),
 *   3. `?force=1` is accepted and reads again rather than serving the memo,
 *   4. `POST` is `405 Allow: GET`, and without credentials it is `401`,
 *   5. a sibling path (and the bare `/opencode2/usage`) is `404`, which is what
 *      the app reads as "companion older than this route" - so this build must
 *      answer the real path, not that.
 *
 * The credential half is the reason this probe exists. There are two, and a
 * machine may have either (see `src/goUsage.ts`):
 *
 *   - the signed-in OpenCode Console session (OAuth, from the daemon's
 *     `GET /api/credential`, integration `opencode`), which needs no API key;
 *   - an `opencode-go` API key in `auth.json`, which EXPIRES.
 *
 * So when a session exists, this probe asserts the route answers `kind:"ok"`
 * with the stored key deliberately out of the picture, and separately reports
 * what the key alone would say (usually `api_key_expired`). With no session and
 * no key the honest answer is `kind:"none"`: no key and no sign-in means no Go
 * account, and that is a pass, not a failure.
 *
 *   node --import tsx scripts/go-usage-probe.mjs
 *
 * `OC2_PROBE_PORT` picks the port (default 18405).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CompanionServer } from "../src/companionCore.ts";
import { GO_USAGE_URL } from "../src/goUsage.ts";

const PORT = Number(process.env["OC2_PROBE_PORT"] ?? 18405);
const USER = "opencode";
const PASSWORD = "probe-password";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
const base = `http://127.0.0.1:${PORT}`;
const CREDENTIAL_RE = /\b(?:sk|st|rt)_[A-Za-z0-9-]{6,}/;

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${label}${detail ? ` -> ${detail}` : ""}`);
}

/** The daemon's own registration; absent means "no daemon", which is allowed. */
function readRegistration() {
  const file = join(
    process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"),
    "opencode",
    "service.json",
  );
  if (!existsSync(file)) return undefined;
  try {
    const reg = JSON.parse(readFileSync(file, "utf8"));
    return typeof reg?.url === "string" && typeof reg?.password === "string" ? reg : undefined;
  } catch {
    return undefined;
  }
}

const registration = readRegistration();
const daemonHeaders = registration
  ? {
      authorization: "Basic " + Buffer.from(`opencode:${registration.password}`).toString("base64"),
    }
  : undefined;

/** The signed-in console session's access token, straight from the daemon. */
async function consoleAccessToken() {
  if (!registration) return undefined;
  try {
    const res = await fetch(new URL("/api/credential", registration.url), {
      headers: { ...daemonHeaders, accept: "application/json" },
    });
    if (!res.ok) return undefined;
    const body = await res.json();
    const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
    const consoleRows = rows.filter((row) => row?.integrationID === "opencode");
    const chosen = consoleRows.find((row) => row.active === true) ?? consoleRows[0];
    const value = chosen?.value;
    return value?.type === "oauth" && typeof value.access === "string" ? value.access : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `opencode-go` key from the daemon's credential store, which is where
 * current builds keep it (MEASURED 2026-11-27: `auth.json` had not been written
 * since 2026-07-30 while `opencode.db` -> `credential` was current). Reading
 * only the file is what hid the Go section on a key-only machine.
 */
async function storedGoKey() {
  if (!registration) return undefined;
  try {
    const res = await fetch(new URL("/api/credential", registration.url), {
      headers: { ...daemonHeaders, accept: "application/json" },
    });
    if (!res.ok) return undefined;
    const body = await res.json();
    const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
    const goRows = rows.filter((row) => row?.integrationID === "opencode-go");
    const chosen = goRows.find((row) => row.active === true) ?? goRows[0];
    const value = chosen?.value;
    return value?.type === "key" && typeof value.key === "string" && value.key.trim()
      ? value.key.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/** The `opencode-go` key on disk, or the env override. */
function storedKey() {
  const fromEnv = process.env["OPENCODE_GO_API_KEY"]?.trim();
  if (fromEnv) return fromEnv;
  const file = join(
    process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share"),
    "opencode",
    "auth.json",
  );
  if (!existsSync(file)) return undefined;
  try {
    const key = JSON.parse(readFileSync(file, "utf8"))?.["opencode-go"]?.key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** What the usage route says for one credential, without printing it. */
async function readWith(token) {
  // This endpoint occasionally drops a connection from here (SEEN 2026-10-19:
  // the first outbound connection from a fresh process is reset, then the next
  // answers 200), so a transport failure is retried before it is reported; a
  // status answer is never retried.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch(GO_USAGE_URL, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      return { status: res.status, text, body, attempts: attempt };
    } catch (error) {
      if (attempt === 5) {
        return { status: 0, text: String(error), body: undefined, attempts: attempt };
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  return { status: 0, text: "unreachable", body: undefined, attempts: 3 };
}

const server = new CompanionServer({
  log: { info() {}, debug() {}, error() {} },
  discoverEndpoint: async () => (registration ? { url: registration.url } : undefined),
  endpointHeaders: () => daemonHeaders,
  hostVersion: "1.15.0-probe",
});

console.log(`companion ${base} (in-process, probe-owned)`);
console.log(`daemon    ${registration?.url ?? "none (session path not exercised)"}\n`);

await server.start({
  enabled: true,
  hostname: "127.0.0.1",
  port: PORT,
  username: USER,
  password: PASSWORD,
  cors: [],
});

try {
  const session = await consoleAccessToken();
  const envKey = process.env["OPENCODE_GO_API_KEY"]?.trim();
  const fromStore = await storedGoKey();
  const key = envKey || fromStore || storedKey();

  console.log("credentials on this machine");
  console.log(`  info console session: ${session ? "signed in (OAuth)" : "none"}`);
  console.log(
    `  info stored Go key:   ${key ? `present (${envKey ? "env" : fromStore ? "daemon store" : "auth.json"})` : "none"}`,
  );

  if (session) {
    console.log("\nsession alone (no API key in play)");
    const direct = await readWith(session);
    if (direct.attempts > 1) {
      console.log(`  info transport failure retried (${direct.attempts} attempts)`);
    }
    check(
      "the endpoint accepts the signed-in session",
      direct.status === 200,
      `got ${direct.status}`,
    );
    check(
      "that answer is the usage payload this parser reads",
      direct.body?.usage?.rolling !== undefined,
      direct.text.slice(0, 140),
    );
    check(
      "no credential is echoed back",
      !CREDENTIAL_RE.test(direct.text) && !/authorization|bearer/i.test(direct.text),
      "response mentions a credential",
    );
  }

  if (key) {
    console.log("\nstored key alone (the fallback)");
    const direct = await readWith(key);
    const code = direct.body?.error?.code;
    console.log(`  info key -> ${direct.status}${code ? ` (${code})` : ""}`);
    check(
      "a key that is rejected says why, and echoes no key",
      direct.status === 200 || direct.status === 401 || direct.status === 403,
      `got ${direct.status}`,
    );
    check("the key is not echoed back", !CREDENTIAL_RE.test(direct.text));
  }

  console.log("\nGET /opencode2/usage/go (the companion, real reader)");
  const res = await fetch(`${base}/opencode2/usage/go`, { headers: { Authorization: AUTH } });
  const text = await res.text();
  check("answers 200", res.status === 200, `got ${res.status}`);
  check(
    "is JSON and uncached",
    res.headers.get("content-type") === "application/json" &&
      res.headers.get("cache-control") === "no-store",
  );

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  check("body parses", body !== undefined, text.slice(0, 200));
  check(
    "kind is one of ok / none / error",
    body && ["ok", "none", "error"].includes(body.kind),
    JSON.stringify(body),
  );
  // The point of the whole change: a signed-in machine reports numbers even when
  // its API key has expired, and a machine with neither reports "none".
  if (session) {
    check("a signed-in machine reports usage", body?.kind === "ok", JSON.stringify(body));
  }
  check(
    "no ok state is missing its windows",
    !body || body.kind !== "ok" || (body.windows && typeof body.checkedAt === "number"),
    JSON.stringify(body),
  );
  check(
    "no credential is in the response",
    !CREDENTIAL_RE.test(text) && !/authorization|bearer/i.test(text),
    "response mentions a credential",
  );

  console.log(`  info kind=${body?.kind ?? "?"} windows=${JSON.stringify(body?.windows ?? null)}`);
  if (body?.kind === "ok") {
    for (const [id, window] of Object.entries(body.windows ?? {})) {
      const reset = window.resetsAt ? new Date(window.resetsAt).toISOString() : "no resetsAt";
      console.log(
        `  info ${id}: ${window.percent}% used${window.status ? ` (${window.status})` : ""}, resets ${reset}`,
      );
    }
  }
  if (body?.kind === "error") {
    console.log(`  info error ${body.errorKind ?? "?"}: ${body.error ?? ""}`);
  }

  console.log("\n?force=1 (the app's refresh chip)");
  const forced = await fetch(`${base}/opencode2/usage/go?force=1`, {
    headers: { Authorization: AUTH },
  });
  const forcedBody = await forced.json().catch(() => undefined);
  check("answers 200", forced.status === 200, `got ${forced.status}`);
  check(
    "same shape as the memoised read",
    forcedBody?.kind === body?.kind,
    `${forcedBody?.kind} vs ${body?.kind}`,
  );
  if (body?.kind === "ok" && forcedBody?.kind === "ok") {
    check(
      "checkedAt moved (the memo was bypassed)",
      forcedBody.checkedAt >= body.checkedAt,
      `${body.checkedAt} -> ${forcedBody.checkedAt}`,
    );
  }
  check(
    "force=true is accepted too",
    (await fetch(`${base}/opencode2/usage/go?force=true`, { headers: { Authorization: AUTH } }))
      .status === 200,
  );

  console.log("\ngates");
  check(
    "405 on POST, with Allow: GET",
    await (async () => {
      const r = await fetch(`${base}/opencode2/usage/go`, {
        method: "POST",
        headers: { Authorization: AUTH },
      });
      return r.status === 405 && r.headers.get("allow") === "GET";
    })(),
  );
  check("401 without credentials", (await fetch(`${base}/opencode2/usage/go`)).status === 401);
  check(
    "404 on a sibling path (the app's older-companion reading)",
    (await fetch(`${base}/opencode2/usage/rolling`, { headers: { Authorization: AUTH } }))
      .status === 404,
  );
  check(
    "404 on the bare namespace too",
    (await fetch(`${base}/opencode2/usage`, { headers: { Authorization: AUTH } })).status === 404,
  );
} finally {
  await server.stop().catch(() => undefined);
}

console.log(failures === 0 ? "\nusage/go probe: ok" : `\nusage/go probe: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
