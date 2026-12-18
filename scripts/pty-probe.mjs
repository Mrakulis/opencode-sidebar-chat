/* PTY + shell probe: verifies the host-side primitives behind the terminal and
 * shell panels before any UI is built on them.
 *
 * Run: node scripts/pty-probe.mjs
 *
 * The shared service registers itself at <state>/opencode/service.json with its
 * own password, and /api/info is basic-auth protected, so this probe reads
 * that file directly instead of going through discovery. Every step prints what
 * came back; nothing is asserted except the WebSocket upgrade, which is the one
 * thing the design depends on.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const stateFile = join(
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
);

const info = JSON.parse(await readFile(stateFile, "utf8"));
const auth = "Basic " + Buffer.from(`opencode:${info.password}`).toString("base64");
const headers = { authorization: auth, "content-type": "application/json" };
const base = info.url;
console.log(`service ${base} v${info.version} pid ${info.pid}`);

async function call(method, path, body) {
  const res = await fetch(new URL(path, base), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

const clip = (v, n = 220) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s === undefined ? "(none)" : s.slice(0, n);
};

// ---- shells -----------------------------------------------------------------
console.log("\n== shell.* ==");
const created = await call("POST", "/api/shell", {
  command: process.platform === "win32" ? "cmd /c echo probe-ok" : "echo probe-ok",
  // `timeout` is REQUIRED by the server even though the generated type marks it
  // optional (verified live: omitting it answers 400 "Missing key at [timeout]").
  timeout: 30_000,
});
console.log(`POST /api/shell -> ${created.status} ${clip(created.body)}`);
const shellID = created.body?.id ?? created.body?.data?.id;
if (shellID) {
  await new Promise((r) => setTimeout(r, 900));
  const one = await call("GET", `/api/shell/${shellID}`);
  console.log(`GET  /api/shell/{id} -> ${one.status} ${clip(one.body)}`);
  const out = await call("GET", `/api/shell/${shellID}/output?cursor=0`);
  console.log(`GET  .../output -> ${out.status} ${clip(out.body)}`);
  const out2 = await call("GET", `/api/shell/${shellID}/output?cursor=999`);
  console.log(`GET  .../output (past end) -> ${out2.status} ${clip(out2.body)}`);
  const list = await call("GET", "/api/shell");
  console.log(`GET  /api/shell -> ${list.status} ${clip(list.body)}`);
  const del = await call("DELETE", `/api/shell/${shellID}`);
  console.log(`DEL  /api/shell/{id} -> ${del.status} ${clip(del.body)}`);
} else {
  console.log("no shell id returned; stopping");
}

// ---- does shell output grow while the command is still running? ------------
console.log("\n== shell output streaming ==");
const ticker = await call("POST", "/api/shell", {
  // Prints every ~800ms for ~4s, so a progressive read has something to see.
  command:
    "node -e \"let i=0;const t=setInterval(()=>{console.log('tick '+(++i));if(i>=5){clearInterval(t)}},800)\"",
  timeout: 30_000,
});
const tickID = ticker.body?.id ?? ticker.body?.data?.id;
if (!tickID) {
  console.log(`no id from the ticker command (${ticker.status}) ${clip(ticker.body)}`);
} else {
  for (let i = 0; i < 9; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const one = await call("GET", `/api/shell/${tickID}`);
    const out = await call("GET", `/api/shell/${tickID}/output`);
    const status = one.body?.data?.status ?? one.body?.status ?? "?";
    const text = out.body?.data?.output ?? "";
    console.log(
      `  t=${((i + 1) * 0.7).toFixed(1)}s status=${status} size=${out.body?.data?.size ?? "?"} bytes=${text.length} ${JSON.stringify(text.slice(-40))}`,
    );
    if (status !== "running") {
      // The invariant the shell panel depends on: once a command exits it is
      // gone from the LIST but still readable by ID. If that ever flips, the
      // panel would silently lose the output the user is waiting for.
      const list = await call("GET", "/api/shell");
      const ids = (list.body?.data ?? []).map((r) => r.id);
      console.log(
        `  after exit: in list=${ids.includes(tickID)} still readable by id=${one.status === 200}`,
      );
      break;
    }
  }
  await call("DELETE", `/api/shell/${tickID}`);
}

console.log("\n== pty.* ==");
const ptyCreated = await call("POST", "/api/pty", {
  command: process.platform === "win32" ? "cmd.exe" : "bash",
  args: [],
  title: "oc2 probe",
});
console.log(`POST /api/pty -> ${ptyCreated.status} ${clip(ptyCreated.body)}`);
const ptyID = ptyCreated.body?.id ?? ptyCreated.body?.data?.id;
if (!ptyID) {
  console.log("no pty id returned; stopping");
  process.exit(0);
}
const token = await call("POST", `/api/pty/${ptyID}/connect-token`);
console.log(`POST .../connect-token -> ${token.status} ${clip(token.body)}`);
const ticket = token.body?.data?.ticket ?? token.body?.ticket;

const wsBase = base.replace(/^http/, "ws");
let upgraded = false;
for (const url of [
  `${wsBase}/api/pty/${ptyID}/connect?ticket=${ticket}`,
  `${wsBase}/api/pty/${ptyID}/connect`,
]) {
  const label = url.includes("ticket=") ? "?ticket=" : "(header auth)";
  const opened = await new Promise((resolve) => {
    const ws = new WebSocket(url, {
      // Node's WebSocket accepts headers through the options bag.
      headers: { authorization: auth },
    });
    const done = (result) => {
      try {
        ws.close();
      } catch {
        /* already closing */
      }
      resolve(result);
    };
    const timer = setTimeout(() => done("timeout"), 6000);
    ws.onopen = () => {
      ws.send(process.platform === "win32" ? "echo ws-probe\r\n" : "echo ws-probe\n");
    };
    ws.onmessage = (event) => {
      const text = typeof event.data === "string" ? event.data : "<binary>";
      clearTimeout(timer);
      done(`open, got ${JSON.stringify(text.slice(0, 80))}`);
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      done(`error ${err?.message ?? "unknown"}`);
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      done(`closed ${event?.code ?? "?"}`);
    };
  });
  console.log(`WS ${label} -> ${opened}`);
  if (String(opened).startsWith("open")) upgraded = true;
}
if (!upgraded) {
  console.error("FAIL: neither WebSocket upgrade attempt opened");
  process.exitCode = 1;
}

const snapshot = await call("GET", `/api/experimental/persistent-pty/${ptyID}/snapshot`);
console.log(`GET  persistent-pty/{id}/snapshot -> ${snapshot.status} ${clip(snapshot.body)}`);
const removed = await call("DELETE", `/api/pty/${ptyID}`);
console.log(`DEL  /api/pty/{id} -> ${removed.status} ${clip(removed.body)}`);
