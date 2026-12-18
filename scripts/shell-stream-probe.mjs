/* Shell streaming probe: what does the server actually send while an agent-run
 * shell command is still producing output?
 *
 * Run: node scripts/shell-stream-probe.mjs
 *
 * It asks the agent to run a command that prints for ~6 seconds, then reports
 * two things side by side:
 *   1. every `session.tool.*` event that arrives, with the raw `metadata` shape
 *      (tool progress chunks live in `data.metadata`, not at the top level);
 *   2. whether the REST snapshot (`GET /api/session/{id}/message`) carries the
 *      partial output while the tool is still running.
 *
 * That pair decides whether a chat shell card can stream at all, and which
 * mechanism has to do it. Creates a session on the daemon it discovers, like
 * scripts/smoke.mjs does.
 */
import { OpenCode } from "@opencode/client";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Read the registration directly instead of `Service.discover()`: a pre-GA
 * daemon (2.0.1 and earlier) answers `/api/health`, and a 2.0.0 to 2.0.5 daemon
 * answers `/api/status`, so a client built against another generation calls the
 * daemon incompatible and discovery returns nothing. Same approach
 * as scripts/ga-api-probe.mjs.
 */
const stateFile = join(
  process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"),
  "opencode",
  "service.json",
);
const info = JSON.parse(await readFile(stateFile, "utf8"));
const client = OpenCode.make({
  baseUrl: info.url,
  headers: {
    authorization: "Basic " + Buffer.from(`opencode:${info.password}`).toString("base64"),
  },
});
console.log(`daemon ${info.url} version=${info.version}\n`);

const models = await client.model.list();
const rows = Array.isArray(models.data) ? models.data : [];
const zen = rows.find((m) => m.providerID === "opencode" && m.enabled !== false);
const created = await client.session.create({
  location: { directory: process.cwd() },
  ...(zen ? { model: { id: zen.id, providerID: zen.providerID } } : {}),
});
console.log(`session ${created.id} (model ${zen ? zen.id : "server default"})`);

// Print for ~6 seconds so a streaming read has something to see.
const command =
  "node -e \"let i=0;const t=setInterval(()=>{console.log('tick '+(++i));if(i>=6){clearInterval(t)}},800)\"";
const prompt = `Run this shell command and wait for it to finish, then report its output:\n\n${command}`;

const events = [];
/** Shell ids already being followed, so each one gets a single reader. */
const followed = new Set();
const pump = (async () => {
  for await (const event of client.event.subscribe()) {
    const type = event?.type ?? "";
    if (!type.startsWith("session.tool.")) continue;
    const data = event.data ?? {};
    const meta = data.metadata ?? {};
    events.push({
      at: Date.now(),
      type,
      tool: data.id ?? data.toolID,
      metaKeys: Object.keys(meta),
      meta: JSON.stringify(meta).slice(0, 160),
    });
    console.log(
      `  EVENT ${type.padEnd(26)} tool=${String(data.id ?? "?").slice(0, 12)} metaKeys=[${Object.keys(meta).join(",")}] ${JSON.stringify(meta).slice(0, 120)}`,
    );

    // This is what the chat card now does: follow the shell the event names.
    const shellID = meta.shellID;
    if (type === "session.tool.progress" && typeof shellID === "string" && !followed.has(shellID)) {
      followed.add(shellID);
      void (async () => {
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 800));
          try {
            const res = await client.shell.output({
              id: shellID,
              location: { directory: process.cwd() },
            });
            const out = res?.data?.output ?? "";
            console.log(
              `  SHELL ${shellID.slice(0, 14)} read#${i + 1} chars=${out.length} ${JSON.stringify(out.slice(-30))}`,
            );
            if (out.includes("tick 6")) break; // command finished writing
          } catch (error) {
            const message = error?.message ?? String(error);
            console.log(`  SHELL ${shellID.slice(0, 14)} read#${i + 1} FAILED: ${message}`);
            if (i === 0) {
              // Prove it is the location scope, not a missing shell: same id,
              // no location.
              const blind = await client.shell
                .output({ id: shellID })
                .then(() => "worked without a location")
                .catch((e) => `also failed: ${e?.message ?? e}`);
              console.log(`  SHELL without location: ${blind}`);
            }
            break;
          }
        }
      })();
    }
  }
})();

await client.session.prompt({ sessionID: created.id, text: prompt });

// While it runs, watch whether the REST snapshot carries partial output.
for (let i = 0; i < 8; i++) {
  await new Promise((r) => setTimeout(r, 1500));
  const res = await client.message.list({ sessionID: created.id });
  const list = Array.isArray(res) ? res : (res.data ?? []);
  const assistant = list.filter((m) => m.type === "assistant").pop();
  const tool = (assistant?.content ?? []).find((p) => p.type === "tool");
  const content = tool?.state?.content ?? [];
  const text = Array.isArray(content)
    ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
    : "";
  console.log(
    `  t=${((i + 1) * 1.5).toFixed(1)}s snapshot status=${tool?.state?.status ?? "(no tool yet)"} outputChars=${text.length} ${JSON.stringify(text.slice(-40))}`,
  );
  if (tool?.state?.status && tool.state.status !== "running" && tool.state.status !== "streaming") {
    break;
  }
}

console.log(`\ntool events seen: ${events.length}`);
const progress = events.filter((e) => e.type === "session.tool.progress");
console.log(`progress events: ${progress.length}`);
if (progress.length > 0) console.log(`a progress metadata sample: ${progress[0].meta}`);

// ---- phase 2: does a SESSION shell's message carry partial output? ----------
// No model involved: POST /api/session/{id}/shell runs the command in the
// session, and its `shell` message is supposed to be the record. If that
// message's output grows while the command runs, a client can stream it from a
// refetch; if it stays empty until the command exits, the shell route is the
// only source there too.
console.log("\n== session shell message ==");
// A fresh session, so no other shell message can be mistaken for this one.
const shellSession = await client.session.create({ location: { directory: process.cwd() } });
const startedAt = Date.now();
console.log(
  `  phase-1 session ${created.id}\n  phase-2 session ${shellSession.id} (same: ${created.id === shellSession.id})`,
);
try {
  const t0 = Date.now();
  await client.session.shell({ sessionID: shellSession.id, command });
  console.log(
    `  session.shell returned after ${Date.now() - t0}ms (void, and the command prints for ~4.8s)`,
  );
} catch (error) {
  console.log(`  session.shell FAILED: ${error?.message ?? error}`);
}
for (let i = 0; i < 12; i++) {
  await new Promise((r) => setTimeout(r, 700));
  const res = await client.message.list({ sessionID: shellSession.id });
  const list = Array.isArray(res) ? res : (res.data ?? []);
  const shell = list.filter((m) => m.type === "shell").pop();
  const output = shell?.output?.output ?? "";
  console.log(
    `  t=${((Date.now() - startedAt) / 1000).toFixed(1)}s messages=${list.length} types=[${list.map((m) => m.type).join(",")}] shell status=${shell?.status ?? "none"} shellID=${shell?.shellID ?? "-"} created=${shell?.time?.created ?? "-"} outputChars=${output.length} ${JSON.stringify(output.slice(-24))}`,
  );
  if (shell?.status && shell.status !== "running") break;
}
await client.session.remove({ sessionID: created.id }).catch(() => {});
await client.session.remove({ sessionID: shellSession.id }).catch(() => {});
process.exit(0);
