#!/usr/bin/env node
/**
 * Live probe for the companion's file workspace routes (`fs/stat`, `fs/write`,
 * `fs/rename`, `fs/delete`).
 *
 * Stands up the REAL `CompanionServer` against the machine's running daemon and
 * works entirely inside one temp directory, so nothing of the user's is touched.
 * It proves the claims the Android app depends on:
 *
 *   1. `stat` on a missing path is `200 exists:false`, not 404,
 *   2. `stat` on a real file returns the documented traits,
 *   3. a write creates and then atomically replaces (no temp residue),
 *   4. a byte-identical round trip keeps the hash, with and without a trailing
 *      newline,
 *   5. a stale `expectedHash` is `409 conflict` and leaves the file alone,
 *   6. a directory target is `409 is-directory`, a rename refuses a taken name,
 *      and delete requires `confirm:true`,
 *   7. without credentials the routes answer 401,
 *   8. pointing at the daemon directly (no companion) answers 404 for both.
 *
 * Informational extras: whether the daemon's experimental write route is live,
 * whether `fs.read` exposes any hash/mtime, and (Windows) what a locked file
 * produces.
 *
 * Needs the daemon's registration file (run the extension once, or
 * `opencode serve --service`). `OC2_PROBE_PORT` picks the companion port.
 *
 *   node --import tsx scripts/fs-write-probe.mjs
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionServer } from "../src/companionCore.ts";

const PORT = Number(process.env["OC2_PROBE_PORT"] ?? 18402);
const USER = "opencode";
const PASSWORD = "probe-password";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASSWORD}`).toString("base64");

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

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${label}${detail ? ` -> ${detail}` : ""}`);
}

const scratch = mkdtempSync(join(tmpdir(), "oc2-fs-probe-"));
const base = `http://127.0.0.1:${PORT}`;

function api(pathname, init = {}) {
  return fetch(base + pathname, {
    ...init,
    headers: { Authorization: AUTH, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}
const statUrl = (p) => `/opencode2/fs/stat?path=${encodeURIComponent(p)}`;
const writeBody = (body) => ({ method: "POST", body: JSON.stringify(body) });
const sha = (buf) => "sha256:" + createHash("sha256").update(buf).digest("hex");

const server = new CompanionServer({
  log: { info() {}, debug() {}, error() {} },
  discoverEndpoint: async () => ({ url: registration.url }),
  endpointHeaders: () => daemonHeaders,
  hostVersion: "1.4.0-probe",
});

console.log(`daemon   ${registration.url}`);
console.log(`companion ${base} (in-process, probe-owned)\n`);

await server.start({
  enabled: true,
  hostname: "127.0.0.1",
  port: PORT,
  username: USER,
  password: PASSWORD,
  cors: [],
});

try {
  // 1 + 2. stat on missing and on a real file.
  console.log("stat");
  const missing = await api(statUrl(join(scratch, "missing.txt")));
  const missingBody = await missing.json();
  check(
    "missing path is 200 exists:false",
    missing.status === 200 && missingBody.exists === false,
    `got ${missing.status}`,
  );

  const realPath = join(scratch, "real.txt");
  writeFileSync(realPath, "hello\nworld\n");
  const real = await api(statUrl(realPath));
  const realBody = await real.json();
  check("real file reports utf8", realBody.encoding === "utf8", JSON.stringify(realBody));
  check(
    "real file hash matches local sha256",
    realBody.hash === sha(Buffer.from("hello\nworld\n")),
    String(realBody.hash),
  );
  check(
    "real file is not binary/bom/crlf",
    realBody.binary === false && realBody.bom === false && realBody.crlf === false,
  );

  const dirPath = join(scratch, "adir");
  mkdirSync(dirPath, { recursive: true });
  const dirStat = await (await api(statUrl(dirPath))).json();
  check("directory is marked isDirectory", dirStat.isDirectory === true);

  // 3 + 4. create, then byte-identical round trips.
  console.log("\nwrite");
  const created = join(scratch, "created.txt");
  const createRes = await api(
    "/opencode2/fs/write",
    writeBody({ path: created, content: "first", allowCreate: true }),
  );
  check("create with allowCreate is 200", createRes.status === 200, `got ${createRes.status}`);

  // Refuse to create without allowCreate.
  const noCreate = await api(
    "/opencode2/fs/write",
    writeBody({ path: join(scratch, "nope.txt"), content: "x" }),
  );
  const noCreateBody = await noCreate.json();
  check(
    "missing file without allowCreate is 404",
    noCreate.status === 404 && noCreateBody.error === "not-found",
    `got ${noCreate.status}`,
  );

  for (const [label, text] of [
    ["with trailing newline", "line one\n"],
    ["without trailing newline", "line one"],
  ]) {
    const target = join(scratch, `round-${label.replace(/\s+/g, "-")}.txt`);
    writeFileSync(target, text);
    const before = await (await api(statUrl(target))).json();
    const res = await api(
      "/opencode2/fs/write",
      writeBody({ path: target, content: text, expectedHash: before.hash }),
    );
    const body = await res.json();
    check(
      `round trip ${label} keeps the hash`,
      res.status === 200 && body.hash === before.hash,
      JSON.stringify(body),
    );
    check(`round trip ${label} is byte-identical`, readFileSync(target).equals(Buffer.from(text)));
  }

  // Atomic replace: a second write swaps the bytes and leaves no temp residue.
  const replace = await api("/opencode2/fs/write", writeBody({ path: created, content: "second" }));
  check("replace is 200", replace.status === 200);
  check("replace wrote the new bytes", readFileSync(created, "utf8") === "second");
  const residue = readdirSync(scratch).filter((n) => n.includes(".oc2-"));
  check("no temp file residue after a write", residue.length === 0, residue.join(", "));

  // 5. conflict.
  console.log("\nconflict");
  const conflicted = join(scratch, "conflict.txt");
  writeFileSync(conflicted, "one");
  const staleHash = (await (await api(statUrl(conflicted))).json()).hash;
  writeFileSync(conflicted, "changed externally");
  const conflictRes = await api(
    "/opencode2/fs/write",
    writeBody({ path: conflicted, content: "two", expectedHash: staleHash }),
  );
  const conflictBody = await conflictRes.json();
  check(
    "stale expectedHash is 409 conflict",
    conflictRes.status === 409 && conflictBody.error === "conflict",
    `got ${conflictRes.status}`,
  );
  check("conflict returned the current hash", typeof conflictBody.hash === "string");
  check(
    "conflict left the file untouched",
    readFileSync(conflicted, "utf8") === "changed externally",
  );

  // 6. directory, rename, delete.
  console.log("\nrename / delete");
  const dirWrite = await api("/opencode2/fs/write", writeBody({ path: dirPath, content: "x" }));
  check(
    "write to a directory is 409 is-directory",
    dirWrite.status === 409 && (await dirWrite.json()).error === "is-directory",
  );

  const from = join(scratch, "from.txt");
  const to = join(scratch, "to.md");
  writeFileSync(from, "x");
  const renamed = await api("/opencode2/fs/rename", writeBody({ from, to }));
  check(
    "rename is 200 and moves the file",
    renamed.status === 200 && existsSync(to) && !existsSync(from),
  );
  const clash = await api("/opencode2/fs/rename", writeBody({ from: to, to }));
  check("rename onto itself is a no-op 200", clash.status === 200);

  writeFileSync(from, "y");
  const taken = await api("/opencode2/fs/rename", writeBody({ from, to }));
  check(
    "rename onto a taken name is 409 destination-exists",
    taken.status === 409 && (await taken.json()).error === "destination-exists",
  );

  const noConfirm = await api("/opencode2/fs/delete", writeBody({ path: from }));
  check(
    "delete without confirm is 400 confirmation-required",
    noConfirm.status === 400 && (await noConfirm.json()).error === "confirmation-required",
  );
  const deleted = await api("/opencode2/fs/delete", writeBody({ path: from, confirm: true }));
  check("delete with confirm is 200", deleted.status === 200 && !existsSync(from));

  // 7. auth.
  console.log("\nauth");
  const unauth = await fetch(base + statUrl(realPath));
  check("stat without credentials is 401", unauth.status === 401, `got ${unauth.status}`);

  // 8. No companion: the DAEMON has no such route. It does not answer 404 —
  // it serves its own web UI at any unknown path (200 text/html for GET, 405
  // for POST). So a direct-daemon call cannot be mistaken for the companion's
  // JSON contract; the companion is the only gateway that speaks it, and an
  // OLD companion answers its own local 404 for unknown /opencode2 routes.
  console.log("\nno companion (daemon direct)");
  for (const [method, pathname, init] of [
    ["GET", statUrl(realPath), {}],
    ["POST", "/opencode2/fs/write", writeBody({ path: realPath, content: "x" })],
  ]) {
    const res = await fetch(registration.url + pathname, {
      ...init,
      method,
      headers: { ...daemonHeaders, "Content-Type": "application/json" },
    });
    const type = res.headers.get("content-type") ?? "";
    check(
      `daemon ${method} ${pathname.split("?")[0]} is NOT a companion JSON response`,
      !type.includes("application/json"),
      `got ${res.status} ${type}`,
    );
  }
  const unknownRoute = await api("/opencode2/fs/does-not-exist");
  check(
    "present companion answers its own 404 for an unknown /opencode2 route",
    unknownRoute.status === 404,
    `got ${unknownRoute.status}`,
  );

  // Informational: experimental write route live? (probe 2)
  console.log("\ninformational");
  const experimental = await fetch(registration.url + "/api/experimental/fs/write", {
    method: "POST",
    headers: { ...daemonHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const experimentalText = (await experimental.text()).slice(0, 120).replace(/\s+/g, " ");
  console.log(`  daemon experimental fs/write -> ${experimental.status} ${experimentalText}`);

  // Informational: does fs.read expose version/hash/mtime? (probe 3). The
  // location query is the bracket form; the response is the file's text only.
  try {
    const read = await fetch(
      registration.url +
        "/api/fs/read/" +
        encodeURIComponent("real.txt") +
        "?location[directory]=" +
        encodeURIComponent(scratch),
      { headers: daemonHeaders },
    );
    const readText = (await read.text()).slice(0, 120).replace(/\s+/g, " ");
    console.log(`  daemon fs.read -> ${read.status} ${readText}`);
    console.log("  (fs.read is text only: no hash, mtime or encoding fields)");
  } catch (error) {
    console.log(
      `  daemon fs.read -> error ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Informational: locked file on Windows. (probe 5)
  if (process.platform === "win32") {
    const locked = join(scratch, "locked.txt");
    writeFileSync(locked, "original");
    const escaped = locked.replace(/'/g, "''");
    const holder = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `$f=[System.IO.File]::Open('${escaped}','Open','Read','None'); Start-Sleep -Seconds 20; $f.Close()`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const res = await api("/opencode2/fs/write", writeBody({ path: locked, content: "new" }));
      console.log(`  locked-file write -> ${res.status} ${JSON.stringify(await res.json())}`);
    } finally {
      holder.kill();
      // Windows releases the handle a beat after the holder exits.
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
} finally {
  await server.stop().catch(() => undefined);
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    console.log(
      `  (scratch cleanup left ${scratch}: ${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
