/* Verify the EXTENSION's list path against the live service, using the same
 * session directory the extension scopes by (`session.location.directory`).
 *
 * Both global pending-list endpoints are location-scoped. This proves that for
 * a session in the workspace:
 *   A. form.list({location}) returns the question form  -> FormCard loads
 *   B. permission.request.list({location}) returns a real ask    -> card loads
 *
 * Run: node scripts/extension-path-probe.mjs
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";

function canonicalizeDirectory(dir) {
  if (process.platform !== "win32") return dir;
  return path.normalize(dir).replace(/^[a-z](?=:)/, (c) => c.toUpperCase());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);

const endpoint = await Service.discover();
if (!endpoint) {
  console.log("EXTENSION-PATH-PROBE: SKIPPED (no running service discovered).");
  console.log("Start opencode2, or set OC2_ALLOW_SKIP=1 to treat a skip as success.");
  process.exit(process.env.OC2_ALLOW_SKIP === "1" ? 0 : 2);
}
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
console.log(`target: ${endpoint.url}`);

// The directory the extension would scope by for a session opened in this repo.
const workspace = canonicalizeDirectory(process.cwd());
console.log(`workspace (location under test): ${workspace}`);

async function counts(label) {
  const perms = await client.permission.request
    .list({ location: { directory: workspace } })
    .catch((e) => ({ data: [], error: e.message }));
  const forms = await client.form
    .list({ location: { directory: workspace } })
    .catch((e) => ({ data: [], error: e.message }));
  const pRows = Array.isArray(perms) ? perms : (perms?.data ?? []);
  const fRows = Array.isArray(forms) ? forms : (forms?.data ?? []);
  console.log(
    `${stamp()} ${label}: permissions=${pRows.length}${perms?.error ? ` (err ${perms.error})` : ""} forms=${fRows.length}`,
  );
  return { pRows, fRows };
}

// ---- A. form path (default config: question -> allow, so no gate ask) -------
const sA = await client.session.create({
  location: { directory: workspace },
  agent: "build",
  model: { providerID: "opencode", id: "big-pickle" },
});
console.log(`\n[A] form path — session ${sA.id}`);
let formSeen = null;
const watcherA = (async () => {
  for await (const ev of client.event.subscribe()) {
    if (ev.type === "form.created" && ev.data?.form?.sessionID === sA.id) {
      formSeen = ev.data.form;
      return;
    }
    if (ev.type === "session.idle" && formSeen) return;
  }
})();
await client.session.prompt({
  sessionID: sA.id,
  text:
    "Use the question tool to ask me exactly one question: which database backend should we use? " +
    "Offer exactly these options: Postgres, SQLite, MySQL. Then stop.",
});
await Promise.race([watcherA, sleep(90_000)]);
const afterA = await counts("[A] scoped lists");
const formVisible = afterA.fRows.some((f) => f?.sessionID === sA.id);
console.log(`[A] form for this session visible to forms.pending: ${formVisible ? "PASS" : "FAIL"}`);
if (formSeen?.id) {
  await client.session.form.cancel({ sessionID: sA.id, formID: formSeen.id }).catch(() => {});
}
await client.session.remove({ sessionID: sA.id }).catch(() => {});

// ---- B. permission ask path (force an ask via a temp workspace config) ------
const outside = mkdtempSync(join(tmpdir(), "oc2-askscope-"));
process.on("exit", () => {
  try {
    rmSync(outside, { recursive: true, force: true });
  } catch {}
});
writeFileSync(
  join(outside, "opencode.jsonc"),
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      permissions: [{ action: "edit", resource: "*", effect: "ask" }],
    },
    null,
    1,
  ),
);
const outsideDir = canonicalizeDirectory(outside);

const sB = await client.session.create({
  location: { directory: outsideDir },
  agent: "build",
  model: { providerID: "opencode", id: "big-pickle" },
});
console.log(`\n[B] permission path — session ${sB.id} @ ${outsideDir}`);
let askSeen = null;
const watcherB = (async () => {
  for await (const ev of client.event.subscribe()) {
    if (ev.type === "permission.asked" && ev.data?.sessionID === sB.id) {
      askSeen = ev.data;
      return;
    }
  }
})();
await client.session.prompt({
  sessionID: sB.id,
  text: "Use the write tool to create a file named ask-scope.txt containing: hello",
});
await Promise.race([watcherB, sleep(90_000)]);
if (askSeen) {
  console.log(
    `${stamp()} ask: action=${JSON.stringify(askSeen.action)} resources=${JSON.stringify(askSeen.resources)}`,
  );
}
// The extension scopes by the SESSION's directory — assert that exact call.
const scoped = await client.permission.request
  .list({ location: { directory: outsideDir } })
  .catch((e) => ({ data: [], error: e.message }));
const scopedRows = Array.isArray(scoped) ? scoped : (scoped?.data ?? []);
const askVisible = scopedRows.some((p) => p?.sessionID === sB.id);
console.log(
  `${stamp()} [B] scoped lists: permissions=${scopedRows.length}${scoped?.error ? ` (err ${scoped.error})` : ""}`,
);
console.log(
  `[B] ask for this session visible to permissions.pending: ${askVisible ? "PASS" : "FAIL"}`,
);
if (askSeen) {
  await client.permission
    .reply({ sessionID: sB.id, requestID: askSeen.id ?? askSeen.requestID, decision: "reject" })
    .catch(() => {});
}
await client.session.remove({ sessionID: sB.id }).catch(() => {});

console.log("\n================ VERDICT ================");
console.log(
  `A. FormCard path loads forms for a workspace session: ${formVisible ? "PASS" : "FAIL"}`,
);
console.log(
  `B. PermissionCard path loads asks for a workspace session: ${askVisible ? "PASS" : "FAIL"}`,
);
const ok = formVisible && askVisible;
console.log("EXTENSION-PATH-PROBE DONE");
process.exit(ok ? 0 : 1);
