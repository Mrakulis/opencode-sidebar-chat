/* Live probe: prove the FULL question-answer pipeline when the gate is forced
 * to ask, i.e. `{ "action": "question", "resource": "*", "effect": "ask" }`.
 *
 * Sequence under test:
 *   1. permission.asked(action=question) fires AND appears in the REST pending
 *      list (our auto-reply path is driven by the refetched list, not the event)
 *   2. replying "once" unblocks the gate -> form.created
 *   3. answering the form (form.reply) resolves the question tool
 *   4. the assistant continues and the run finishes
 *
 * Run: node scripts/question-perm-probe.mjs
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";

// Mirror src/directory.ts (mjs cannot import TS): uppercase win32 drive letter.
function canonicalizeDirectory(dir) {
  if (process.platform !== "win32") return dir;
  return path.normalize(dir).replace(/^[a-z](?=:)/, (c) => c.toUpperCase());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);

let client, endpoint;
if (process.env.OPENCODE_BASE_URL) {
  client = OpenCode.make({ baseUrl: process.env.OPENCODE_BASE_URL });
  console.log(`target: ${process.env.OPENCODE_BASE_URL} (env)`);
} else {
  endpoint = await Service.discover();
  if (!endpoint) {
    console.log("QUESTION-PERM-PROBE: SKIPPED (no running service discovered).");
    console.log("Start opencode2, or set OC2_ALLOW_SKIP=1 to treat a skip as success.");
    process.exit(process.env.OC2_ALLOW_SKIP === "1" ? 0 : 2);
  }
  client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  console.log(`target: ${endpoint.url} (discovered)`);
}

const health = await client.server.info();
console.log(`health: v${health.version} pid ${health.pid}`);

const models = await client.model.list();
const modelRows = Array.isArray(models) ? models : (models.data ?? []);
const zen = modelRows.filter((m) => {
  if (m.providerID !== "opencode" || m.enabled === false) return false;
  const costRows = Array.isArray(m.cost) ? m.cost : [m.cost];
  return (
    costRows.length > 0 &&
    costRows.every((c) => c && Number(c.input) === 0 && Number(c.output) === 0)
  );
});
const preferred = zen.find((m) => m.id === "big-pickle") ?? zen[0];
console.log(`model: ${preferred ? `${preferred.providerID}/${preferred.id}` : "(server default)"}`);

const dir = mkdtempSync(join(tmpdir(), "oc2-qperm-"));
process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});
writeFileSync(
  join(dir, "opencode.jsonc"),
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      permissions: [{ action: "question", resource: "*", effect: "ask" }],
    },
    null,
    1,
  ),
);
console.log(`workspace: ${dir} (config forces question -> ask)`);

const created = await client.session.create({
  location: { directory: canonicalizeDirectory(dir) },
  agent: "build",
  ...(preferred ? { model: { id: preferred.id, providerID: preferred.providerID } } : {}),
});
console.log(`session: ${created.id}`);

// Only act on events from OUR session. A shared daemon can carry real asks and
// questions from the user's own work, and this probe must never answer those.
const mySessionId = created.id;

/** Build a valid Form.Answer from the form's fields (first option each). */
function answerFor(form) {
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const answer = {};
  for (const f of fields) {
    if (!f || typeof f.key !== "string") continue;
    if (f.type === "external") continue;
    if (Array.isArray(f.options) && f.options.length > 0) {
      const values = f.options
        .map((o) => (o && typeof o.value === "string" ? o.value : undefined))
        .filter((v) => v !== undefined);
      if (values.length === 0) continue;
      answer[f.key] = f.type === "multiselect" ? [values[0]] : values[0];
      continue;
    }
    if (typeof f.default === "string") answer[f.key] = f.default;
  }
  return answer;
}

const seen = { asked: [], form: [] };
let questionAsk = null;
let pendingListHasQuestion = "n/a";
let formSeen = null;
let answered = false;
let answering = false;
let finished = false;

(async () => {
  for await (const ev of client.event.subscribe()) {
    if (ev.type === "permission.asked") {
      const d = ev.data;
      if (d?.sessionID !== mySessionId) continue;
      seen.asked.push(d.action);
      console.log(
        `${stamp()} permission.asked action=${JSON.stringify(d.action)} resources=${JSON.stringify(d.resources)}`,
      );
      if (d.action !== "question") continue;

      // (1) The REST pending list must carry the question ask — our webview's
      // auto-reply effect reads `permission.request.list()`, which is
      // LOCATION-scoped, so the session directory must be passed explicitly.
      try {
        const res = await client.permission.request.list({
          location: { directory: canonicalizeDirectory(dir) },
        });
        const rows = Array.isArray(res) ? res : (res?.data ?? []);
        const hit = rows.find((r) => r && (r.id === d.id || r.id === d.requestID));
        pendingListHasQuestion = hit ? "YES" : "NO";
        console.log(
          `${stamp()}   scoped pending list (${rows.length}): question ask present = ${pendingListHasQuestion}` +
            (hit ? ` action=${JSON.stringify(hit.action)}` : ""),
        );
      } catch (e) {
        pendingListHasQuestion = `ERROR: ${e.message}`;
        console.log(`${stamp()}   scoped pending list failed: ${e.message}`);
      }

      // (2) The reply our client sends.
      questionAsk = d;
      await client.permission
        .reply({ sessionID: d.sessionID, requestID: d.id ?? d.requestID, decision: "once" })
        .then(() => console.log(`${stamp()}   -> replied "once" to the question gate`))
        .catch((e) => console.log(`${stamp()}   -> reply failed: ${e.message}`));
    }

    if (ev.type === "form.created") {
      // The event nests the form under `data.form` (verified live).
      const d = ev.data?.form ?? ev.data;
      if (d?.sessionID !== mySessionId) continue;
      const fields = Array.isArray(d?.fields) ? d.fields : [];
      seen.form.push(d);
      console.log(
        `${stamp()} form.created id=${JSON.stringify(d?.id)} title=${JSON.stringify(d?.title)} fields=${fields.length}`,
      );
      if (!answered && !answering && d?.id && d?.sessionID) {
        answering = true;
        const answer = answerFor(d);
        console.log(`${stamp()}   -> answering form with ${JSON.stringify(answer)}`);
        // (3) The real answer path our FormCard uses.
        await client.session.form
          .reply({ sessionID: d.sessionID, formID: d.id, answer })
          .then(() => {
            answered = true;
            console.log(`${stamp()}   -> form.reply OK`);
          })
          .catch((e) => console.log(`${stamp()}   -> form.reply FAILED: ${e.message}`));
      }
    }

    if (ev.data?.sessionID !== mySessionId) continue;
    if (ev.type === "session.idle") {
      finished = true;
      break;
    }
  }
})();

await client.session.prompt({
  sessionID: created.id,
  text:
    "Use the question tool to ask me exactly one question: which database backend should we use? " +
    "Offer exactly these options: Postgres, SQLite, MySQL. Then stop.",
});

const deadline = Date.now() + 150_000;
while (Date.now() < deadline && !finished) await sleep(1500);

// (4) Did the question tool actually resolve with our answer?
let toolStatus = "not found";
let toolOutput = "";
try {
  const msgs = await client.message.list({ sessionID: created.id });
  const rows = Array.isArray(msgs) ? msgs : (msgs.data ?? []);
  outer: for (const m of rows) {
    if (m.type !== "assistant") continue;
    for (const p of m.content ?? []) {
      if (p && p.type === "tool" && p.name === "question") {
        toolStatus = p.state?.status ?? "?";
        toolOutput = JSON.stringify(p.state?.output ?? p.state?.metadata ?? null).slice(0, 300);
        if (toolStatus === "completed") break outer;
      }
    }
  }
} catch (e) {
  toolStatus = `error: ${e.message}`;
}

console.log("");
console.log("================ VERDICT ================");
const gateFired = !!questionAsk;
const pendingListCarries = pendingListHasQuestion === "YES";
const formCreated = seen.form.length > 0;
const toolResolved = toolStatus === "completed";
console.log(`1. question gate ask fired: ${gateFired ? "PASS" : "FAIL"}`);
console.log(
  `2. REST pending list carries it: ${pendingListCarries ? "PASS" : `FAIL (${pendingListHasQuestion})`}`,
);
console.log(`3. form created after grant: ${formCreated ? "PASS" : "FAIL"}`);
console.log(`4. form.reply accepted: ${answered ? "PASS" : "FAIL"}`);
console.log(`5. question tool resolved: ${toolResolved ? "PASS" : `FAIL (status=${toolStatus})`}`);
if (toolOutput) console.log(`   tool output: ${toolOutput}`);
const ok = gateFired && pendingListCarries && formCreated && answered && toolResolved;
console.log("QUESTION-PERM-PROBE DONE");

await client.session.remove({ sessionID: created.id }).catch(() => {});
process.exit(ok ? 0 : 1);
