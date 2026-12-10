#!/usr/bin/env node
/**
 * Live probe: does the daemon emit `filesystem.changed` for edits IT did not
 * make?
 *
 * The Android app wants to auto-refresh an open file preview, and to notice the
 * agent (or the user in VS Code) writing the same file. That only works if the
 * daemon watches the filesystem rather than only its own tool writes.
 *
 * Method: subscribe to `/api/event`, then write a file through plain `node:fs`
 * (which is EXACTLY how the companion's own `fs/write` writes — the daemon
 * cannot tell the two apart), and wait to see whether an event arrives. A
 * missing event is the honest answer, not a probe failure.
 *
 * Needs the daemon's registration file. The marker file is created inside the
 * current project directory (that is what the daemon is likely to watch) and is
 * removed again.
 *
 *   node scripts/fs-events-probe.mjs
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WAIT_MS = Number(process.env["OC2_PROBE_WAIT_MS"] ?? 6000);

const stateFile = join(
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
);
let registration;
try {
  registration = JSON.parse(readFileSync(stateFile, "utf8"));
} catch {
  console.log(`No usable daemon registration at ${stateFile}`);
  process.exit(2);
}
const headers = {
  authorization: "Basic " + Buffer.from(`opencode:${registration.password}`).toString("base64"),
};

const marker = join(process.cwd(), ".oc2-probe-fs-event.tmp");
const events = [];
let filesystemEvents = 0;

console.log(`daemon  ${registration.url}`);
console.log(`marker  ${marker}`);

const controller = new AbortController();
const res = await fetch(registration.url + "/api/event", {
  headers: { ...headers, accept: "text/event-stream" },
  signal: controller.signal,
});
if (!res.ok || !res.body) {
  console.log(`SSE subscribe failed: ${res.status}`);
  process.exit(2);
}
console.log(`subscribed to /api/event (${res.status})\n`);

const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffer = "";

const readLoop = (async () => {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
      if (!data) continue;
      try {
        const parsed = JSON.parse(data);
        const type = parsed?.type ?? parsed?.event ?? "?";
        if (String(type).includes("filesystem")) {
          filesystemEvents += 1;
          console.log(`  [event] ${type} ${JSON.stringify(parsed).slice(0, 300)}`);
        } else if (events.length < 12) {
          events.push(type);
        }
      } catch {
        /* non-JSON heartbeat */
      }
    }
  }
})().catch(() => undefined);

await new Promise((r) => setTimeout(r, 1200));

console.log("external write 1 (plain node:fs)...");
writeFileSync(marker, "probe one\n");
await new Promise((r) => setTimeout(r, 1500));
console.log("external write 2 (same path, changed bytes)...");
writeFileSync(marker, "probe two\n");
await new Promise((r) => setTimeout(r, 1500));
console.log("external delete...");
rmSync(marker, { force: true });
await new Promise((r) => setTimeout(r, 1500));

controller.abort();
await readLoop;
try {
  rmSync(marker, { force: true });
} catch {
  /* already gone */
}

console.log(`\nother event types seen first: ${[...new Set(events)].join(", ") || "(none)"}`);
console.log(
  filesystemEvents > 0
    ? `RESULT: filesystem.changed FIRED ${filesystemEvents} time(s) for external writes`
    : "RESULT: filesystem.changed did NOT fire for external writes",
);
