/* Live probe: what POST /api/session/{id}/background actually does to a
 * blocking shell tool call.
 *
 * Run: node --import tsx scripts/background-probe.mjs [seconds]
 *
 * tsx (not plain node) because the probe imports the shipped TS helpers it is
 * meant to prove: blockingWork() from webview-src/lib/backgroundWork.ts and
 * describeSynthetic() from src/backgroundNote.ts.
 *
 * Measures, against the real V2 service:
 *   1. the tool part state/result once the call is moved to the background
 *   2. the synthetic message the daemon injects (exact text, message type)
 *   3. whether /api/shell lists the command while it keeps running
 *   4. whether the session stops blocking (status idle with the tool still out)
 *   5. whether completion later posts to the conversation
 *   6. that an idle session is a no-op (204 and no new message)
 *
 * The command is a plain sleep, so nothing in the workspace changes.
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The shipped derivation, so this probe proves the client-side rule against
// live payloads rather than fixtures. Run through tsx (see the header).
const { blockingWork } = await import("../webview-src/lib/backgroundWork.ts");
const { describeSynthetic } = await import("../src/backgroundNote.ts");

const sleepSec = Number(process.argv[2] ?? 40);
const SLEEP_MS = sleepSec * 1000;

// Mirror src/directory.ts (mjs cannot import TS): uppercase win32 drive letter.
function canonicalizeDirectory(dir) {
  if (process.platform !== "win32") return dir;
  return path.normalize(dir).replace(/^[a-z](?=:)/, (c) => c.toUpperCase());
}

const endpoint = process.env.OPENCODE_BASE_URL
  ? { url: process.env.OPENCODE_BASE_URL, headers: undefined }
  : await Service.discover();
if (!endpoint) {
  console.log("background probe: SKIPPED (no running service discovered).");
  process.exit(2);
}
const client = OpenCode.make({
  baseUrl: endpoint.url,
  headers: process.env.OPENCODE_BASE_URL ? undefined : Service.headers(endpoint),
});
const health = await client.server.info();
console.log(`target: ${endpoint.url} (v${health.version})`);

const dir = canonicalizeDirectory(path.join(os.tmpdir(), "oc2-bg-probe"));
await fs.mkdir(dir, { recursive: true });

const models = await client.model.list();
// The route answers a bare array or `{data: []}` depending on depth; a bare
// array is the shape the repo's adapters normalise for exactly this reason.
const rows = Array.isArray(models) ? models : Array.isArray(models.data) ? models.data : [];
const zen = rows.filter((m) => {
  if (m.providerID !== "opencode" || m.enabled === false) return false;
  const cost = Array.isArray(m.cost) ? m.cost : [m.cost];
  return cost.length > 0 && cost.every((c) => c && Number(c.input) === 0 && Number(c.output) === 0);
});
const model = zen.find((m) => m.id === "big-pickle") ?? zen[0];

const session = await client.session.create({
  location: { directory: dir },
  ...(model ? { model: { id: model.id, providerID: model.providerID } } : {}),
});
if (!session?.id) {
  console.log("session create returned no id — aborting");
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  process.exit(1);
}
console.log(
  `session: ${session.id} (model: ${model ? `${model.providerID}/${model.id}` : "server default"})`,
);

const msgs = async () => {
  const out = await client.message.list({ sessionID: session.id });
  return Array.isArray(out) ? out : (out.data ?? []);
};
const toolParts = (list) =>
  list.flatMap((m) =>
    m.type === "assistant"
      ? (m.content ?? []).filter((p) => p.type === "tool").map((p) => ({ message: m, part: p }))
      : [],
  );
const dumpTool = (label, { part }) =>
  console.log(
    `  [${label}] tool=${part.name} status=${part.state.status}` +
      (part.state.metadata ? ` metadata=${JSON.stringify(part.state.metadata)}` : "") +
      (part.state.output
        ? ` output=${JSON.stringify(String(part.state.output).slice(0, 200))}`
        : "") +
      (part.state.status === "running" && part.state.input
        ? ` input=${JSON.stringify(part.state.input).slice(0, 160)}`
        : ""),
  );

const approve = async () => {
  for (const input of [{ sessionID: session.id }, {}]) {
    try {
      const pending = await client.permission.list(input);
      const list = Array.isArray(pending) ? pending : (pending.data ?? []);
      for (const ask of list) {
        if (ask.sessionID && ask.sessionID !== session.id) continue;
        console.log(`  permission asked (${ask.permission ?? ask.type ?? "?"}); replying once`);
        await client.permission.reply({
          sessionID: ask.sessionID ?? session.id,
          requestID: ask.id ?? ask.requestID,
          decision: "once",
        });
      }
      return;
    } catch (error) {
      // wrong input shape for this build: try the next one
      if (input.sessionID === undefined) console.log(`  permission list failed: ${error.message}`);
    }
  }
};

async function waitForRunningShell(deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    await approve();
    const parts = toolParts(await msgs());
    const running = parts.find((p) => p.part.name === "shell" && p.part.state.status === "running");
    if (running) return running;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return undefined;
}

try {
  const command = `node -e "setTimeout(()=>{}, ${SLEEP_MS})"`;
  console.log(`prompt: run \`${command}\` in the foreground (no background option)`);
  await client.session
    .prompt({
      sessionID: session.id,
      text: `Use the shell tool exactly once, in the foreground (do NOT set background), to run: ${command}\nWait for it to finish, then reply with the single word DONE.`,
    })
    .catch(async (error) => {
      console.log(`prompt failed: ${error.message}`);
    });

  console.log("\n== waiting for a running shell tool call ==");
  const blocking = await waitForRunningShell(90_000);
  if (!blocking) {
    console.log("no running shell call appeared; tool parts seen:");
    for (const p of toolParts(await msgs())) dumpTool("seen", p);
    throw new Error("probe could not reach the blocking state");
  }
  dumpTool("before", blocking);
  console.log(`  blockingWork() sees ${blockingWork(await msgs()).length} item(s) (expected 1)`);

  const before = await msgs();
  console.log(`messages before move: ${before.length}`);

  console.log("\n== POST /api/session/{id}/background ==");
  const t0 = Date.now();
  await client.session.background({ sessionID: session.id });
  console.log(`  -> returned in ${Date.now() - t0}ms`);

  await new Promise((r) => setTimeout(r, 1500));
  const after = await msgs();
  console.log(`messages after move: ${after.length} (delta ${after.length - before.length})`);

  // Every message added by the move, whatever type it arrives as: the daemon
  // injects a synthetic note through a different path than a normal reply.
  const added = after.slice(before.length);
  console.log(`  added ${added.length} message(s); raw view:`);
  for (const m of added) {
    console.log(`  --- ${m.type} ${m.id} keys=${Object.keys(m).join(",")}`);
    console.log(
      `      ${JSON.stringify({ synthetic: m.synthetic, role: m.role, content: m.content }).slice(0, 1200)}`,
    );
  }

  const moved = toolParts(after).find((p) => p.part.id === blocking.part.id);
  if (moved) dumpTool("after", moved);
  else console.log("  (the tool part disappeared from the message list)");
  console.log(
    `  blockingWork() sees ${blockingWork(after).length} item(s) after the move (expected 0), ` +
      `note=${JSON.stringify(describeSynthetic(after.find((m) => m.type === "synthetic")) ?? null)}`,
  );

  const shellID = moved?.part.state.metadata?.shellID;
  if (shellID) {
    console.log(`\n== addressing the background shell by id (${shellID}) ==`);
    try {
      const one = await client.shell.get({ id: shellID });
      console.log(
        `  shell.get -> status=${one.status} command=${JSON.stringify(String(one.command ?? "").slice(0, 60))}`,
      );
    } catch (error) {
      console.log(`  shell.get failed: ${error.message}`);
    }
    for (const input of [{ id: shellID }, { id: shellID, directory: dir }]) {
      try {
        const out = await client.shell.output(input);
        console.log(
          `  shell.output(${JSON.stringify(Object.keys(input))}) -> cursor=${out.cursor} size=${out.size}`,
        );
        break;
      } catch (error) {
        console.log(
          `  shell.output(${JSON.stringify(Object.keys(input))}) failed: ${error.message}`,
        );
      }
    }
  } else {
    console.log("  (no shellID in the tool result metadata: cannot address the shell)");
  }

  console.log("\n== /api/shell while the command keeps running ==");
  for (const input of [{ directory: dir }, {}]) {
    try {
      const res = await client.shell.list(input);
      const list = Array.isArray(res) ? res : (res.data ?? []);
      console.log(`  shell.list(${JSON.stringify(input)}) -> ${list.length} row(s)`);
      for (const row of list) {
        console.log(
          `    ${row.id} status=${row.status} command=${JSON.stringify(String(row.command ?? "").slice(0, 60))}` +
            ` sessionID=${row.metadata?.sessionID ?? "?"}` +
            (row.time?.completed ? ` completed=${row.time.completed}` : ""),
        );
      }
      break;
    } catch (error) {
      console.log(`  shell.list(${JSON.stringify(input)}) failed: ${error.message}`);
    }
  }

  console.log("\n== session status while moved work keeps running ==");
  const info = await client.session.get({ sessionID: session.id }).catch(() => undefined);
  console.log(`  session.status=${info?.status ?? "?"} (idle while the shell runs is the point)`);

  console.log("\n== watching the conversation after the move (full raw) ==");
  const deadline = Date.now() + SLEEP_MS + 45_000;
  let notified = false;
  const seenIDs = new Set(after.map((m) => m.id));
  while (Date.now() < deadline) {
    await approve();
    const list = await msgs();
    const fresh = list.filter((m) => !seenIDs.has(m.id));
    if (fresh.length) {
      for (const m of fresh) {
        seenIDs.add(m.id);
        console.log(`  + ${m.type} ${m.id} keys=${Object.keys(m).join(",")}`);
        console.log(`      ${JSON.stringify(m).slice(0, 1600)}`);
      }
      notified = true;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`\n== final message inventory (${seenIDs.size}) ==`);
  for (const m of await msgs()) {
    const text =
      JSON.stringify(m)
        .match(/"text":"((?:[^"\\]|\\.)*)"/g)
        ?.join(" ") ?? "";
    console.log(`  ${m.type} ${m.id} ${text.slice(0, 220).replace(/\\n/g, " ")}`);
  }
  const noteKinds = (await msgs())
    .map((m) => describeSynthetic(m)?.kind)
    .filter((kind) => kind !== undefined);
  console.log(
    `  describeSynthetic() classified: ${JSON.stringify(noteKinds)} (expected [background-move, background-done])`,
  );
  console.log(`  blockingWork() at rest: ${blockingWork(await msgs()).length} (expected 0)`);
  if (!notified) console.log("  (no message arrived before the deadline)");

  console.log("\n== idle no-op check ==");
  const idleBefore = (await msgs()).length;
  await client.session.background({ sessionID: session.id });
  await new Promise((r) => setTimeout(r, 1500));
  const idleAfter = (await msgs()).length;
  console.log(`  messages ${idleBefore} -> ${idleAfter} (expected equal: idle is a no-op)`);
} catch (error) {
  console.log(`PROBE ERROR: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.session
    .remove({ sessionID: session.id })
    .catch((e) => console.log(`session remove failed: ${e.message}`));
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  console.log("\ncleanup: session removed, scratch directory deleted");
}
