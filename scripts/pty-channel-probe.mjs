#!/usr/bin/env node
/**
 * Live probe: does the companion's PTY channel really let a *remote* client hold
 * a terminal, including across a dropped stream?
 *
 * The claim under test is the one the route exists for: a phone cannot hold the
 * daemon's pty WebSocket (backgrounding drops it, and the daemon keeps no replay
 * for the plain pty family), so the companion owns the socket and serves a
 * resumable byte stream. This probe stands up the real `CompanionServer` from
 * `src/companionCore.ts` against the machine's running daemon and:
 *
 *   1. creates a pty THROUGH the companion (so the proxy path is covered too),
 *   2. types with the input route before any stream exists, to prove the buffer
 *      accumulates with nobody reading,
 *   3. ABANDONS a stream while a command is still printing, the way a
 *      backgrounded phone does,
 *   4. re-attaches with the last cursor and checks the output produced in the
 *      gap is still there, which is the whole point,
 *   5. and checks an exited pty says so rather than hanging.
 *
 * Read-only with respect to the user's work: it creates one pty and deletes it
 * again. Needs the daemon's registration file (run the extension once, or
 * `opencode serve --service`). `OC2_PROBE_PORT` picks the companion port.
 *
 *   node --import tsx scripts/pty-channel-probe.mjs
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { CompanionServer } from "../src/companionCore.ts";

const PORT = Number(process.env["OC2_PROBE_PORT"] ?? 18399);
const PASSWORD = "probe-password";
const TIMEOUT_MS = 30_000;

const stateFile = join(
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
);

function readRegistration() {
  try {
    const reg = JSON.parse(readFileSync(stateFile, "utf8"));
    if (typeof reg?.url === "string" && typeof reg?.password === "string") return reg;
  } catch {
    /* reported below */
  }
  console.log(`No usable daemon registration at ${stateFile}`);
  console.log("Start the service once (`opencode serve --service`), then re-run.");
  process.exit(2);
}

const registration = readRegistration();
const daemonHeaders = {
  authorization: "Basic " + Buffer.from(`opencode:${registration.password}`).toString("base64"),
};
const companionAuth = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64");
const base = `http://127.0.0.1:${PORT}`;

/** A little ticker that works in any shell: written to a file, then run. */
const scratch = mkdtempSync(join(tmpdir(), "oc2-pty-probe-"));
const tickerFile = join(scratch, "ticker.js");
writeFileSync(
  tickerFile,
  [
    "let i = 0;",
    "const timer = setInterval(() => {",
    "  i += 1;",
    "  console.log('tick ' + i);",
    "  if (i >= 6) clearInterval(timer);",
    "}, 800);",
    "",
  ].join("\n"),
);

const companion = new CompanionServer({
  log: {
    info: (message) => console.log(`  [companion] ${message}`),
    debug: () => {},
    error: (message, error) => console.log(`  [companion:error] ${message} ${error ?? ""}`),
  },
  discoverEndpoint: async () => ({ url: registration.url }),
  endpointHeaders: () => daemonHeaders,
  hostVersion: "probe",
});

const failures = [];
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(label);
}

const post = (path, body, contentType) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: companionAuth, "content-type": contentType },
    body,
  });

/**
 * Read a chunked stream, collecting bytes until `until` matches, `abortAfterBytes`
 * is reached, or the server ends the response. `until`/`abortAfterBytes` are the
 * difference between "read the terminal" and "hold it forever".
 */
async function readStream(url, { until, abortAfterBytes, timeoutMs = TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      headers: { authorization: companionAuth },
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    return { error: error?.message ?? String(error) };
  }
  if (!res.ok) {
    clearTimeout(timer);
    controller.abort();
    return { status: res.status, headers: res.headers, text: await res.text(), bytes: 0 };
  }
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of res.body) {
      chunks.push(Buffer.from(chunk));
      bytes += chunk.length;
      const text = Buffer.concat(chunks).toString("utf8");
      if (until && text.includes(until)) break;
      if (abortAfterBytes && bytes >= abortAfterBytes) break;
    }
  } catch {
    // Abandoning a stream on purpose surfaces as an abort here; that is the
    // behaviour under test, not a failure.
  } finally {
    clearTimeout(timer);
    try {
      controller.abort();
    } catch {
      /* already done */
    }
  }
  return {
    status: res.status,
    headers: res.headers,
    text: Buffer.concat(chunks).toString("utf8"),
    bytes,
  };
}

let ptyID;
try {
  await companion.start({
    enabled: true,
    hostname: "127.0.0.1",
    port: PORT,
    username: "opencode",
    password: PASSWORD,
    cors: [],
  });
  console.log(`\n== companion on ${base}\n`);

  const daemonInfo = await fetch(`${base}/api/info`, {
    headers: { authorization: companionAuth },
  })
    .then((r) => (r.ok ? r.json() : undefined))
    .catch(() => undefined);
  const daemonStatus =
    daemonInfo ??
    (await fetch(`${base}/api/status`, { headers: { authorization: companionAuth } })
      .then((r) => (r.ok ? r.json() : undefined))
      .catch(() => undefined));
  console.log(`daemon ${daemonStatus?.version ?? "?"} at ${registration.url}\n`);

  // 1. Create a pty THROUGH the companion proxy, exactly as the app does.
  const created = await post(
    "/api/pty",
    JSON.stringify({ cwd: process.cwd() }),
    "application/json",
  );
  const createdBody = await created.json().catch(() => undefined);
  const pty = createdBody?.id ? createdBody : createdBody?.data;
  ptyID = pty?.id;
  console.log(
    `create pty -> ${created.status} ${ptyID ?? String(JSON.stringify(createdBody)).slice(0, 120)}`,
  );
  check(
    "the companion proxies pty creation",
    created.status === 200 && !!ptyID,
    `status ${created.status}`,
  );
  if (!ptyID) throw new Error("no pty id, cannot continue");

  // 2. Type before any stream exists: the channel attaches on demand and the
  //    output it produces has to be waiting for the first reader.
  const marker = `probe-${Date.now().toString(36)}`;
  const typed = await post(
    `/opencode2/pty/${ptyID}/input`,
    `echo ${marker}\r`,
    "application/octet-stream",
  );
  const typedBody = await typed.json().catch(() => undefined);
  check(
    "the input route accepts keystrokes",
    typed.status === 200 && typedBody?.written > 0,
    `status ${typed.status}`,
  );

  // 3. A first reader sees output produced while nobody was attached.
  const first = await readStream(`${base}/opencode2/pty/${ptyID}/stream`, { until: marker });
  const startCursor = Number(first.headers?.get("x-opencode2-cursor") ?? -1);
  check(
    "output produced before the first reader is still there",
    first.status === 200 && first.text.includes(marker),
    `${first.bytes} bytes from cursor ${startCursor}`,
  );
  check("the stream reports its start cursor", startCursor >= 0, `cursor=${startCursor}`);

  // 4. Start a long command, then ABANDON the stream mid-flight.
  await post(`/opencode2/pty/${ptyID}/input`, `node "${tickerFile}"\r`, "application/octet-stream");
  const abandoned = await readStream(`${base}/opencode2/pty/${ptyID}/stream`, { until: "tick 2" });
  const cursor = Number(abandoned.headers?.get("x-opencode2-cursor") ?? 0) + abandoned.bytes;
  check(
    "output streams while the command runs",
    abandoned.text.includes("tick 2"),
    `saw ${abandoned.text.match(/tick \d/g)?.join(",") ?? "none"}`,
  );
  console.log(
    `  abandoned the stream at cursor ${cursor}; ticks keep printing with nobody attached`,
  );

  // The remaining ticks (3 to 6, ~4s) print while no client is reading.
  await new Promise((resolve) => setTimeout(resolve, 5_000));

  // 5. Re-attach with the last cursor: the missed output must still be there.
  const resumed = await readStream(`${base}/opencode2/pty/${ptyID}/stream?cursor=${cursor}`, {
    until: "tick 6",
  });
  const missed = ["tick 3", "tick 4", "tick 5"].filter((tick) => resumed.text.includes(tick));
  const dropped = Number(resumed.headers?.get("x-opencode2-dropped") ?? -1);
  check(
    "re-attaching replays the output produced while nobody was attached",
    missed.length === 3,
    `replayed ${missed.join(", ") || "nothing"}`,
  );
  check("nothing was dropped for a cursor this recent", dropped === 0, `dropped=${dropped}`);
  check(
    "the resumed stream starts where we asked",
    Number(resumed.headers?.get("x-opencode2-cursor") ?? -1) === cursor,
    `cursor=${resumed.headers?.get("x-opencode2-cursor")}`,
  );

  // 6. End the shell, then confirm a reader is told rather than left waiting.
  //    The daemon closes the socket when the shell exits (measured), and the
  //    open-time status read covers the case where the channel is long gone.
  await post(`/opencode2/pty/${ptyID}/input`, "exit\r", "application/octet-stream");
  // Let the shell actually exit: a reader that arrives in that window gets EOF
  // (the socket closing) rather than the header, which is also correct.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const exitStarted = Date.now();
  const after = await readStream(`${base}/opencode2/pty/${ptyID}/stream`, { timeoutMs: 15_000 });
  const tookMs = Date.now() - exitStarted;
  check(
    "an exited shell is reported, not waited on",
    after.headers?.get("x-opencode2-closed") === "1" && tookMs < 10_000,
    `status ${after.status} closed=${after.headers?.get("x-opencode2-closed") ?? "unset"} after ${Math.round(tookMs / 1000)}s`,
  );

  // 7. Tidy up happens in finally, so a failed step still deletes the pty.
} catch (error) {
  console.log(`\nprobe failed: ${error?.message ?? error}`);
  failures.push("probe threw");
} finally {
  if (ptyID) {
    try {
      const removed = await fetch(`${base}/api/pty/${ptyID}`, {
        method: "DELETE",
        headers: { authorization: companionAuth },
      });
      check("the companion proxies pty deletion", removed.status < 400, `status ${removed.status}`);
    } catch (error) {
      check("the companion proxies pty deletion", false, error?.message ?? String(error));
    }
  }
  await companion.stop().catch(() => undefined);
  rmSync(scratch, { recursive: true, force: true });
}

console.log(
  failures.length === 0
    ? "\nAll checks passed: a remote client can hold a terminal through the companion, and a dropped stream resumes with nothing lost.\n"
    : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}\n`,
);
process.exit(failures.length === 0 ? 0 : 1);
