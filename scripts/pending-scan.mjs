/* Read-only diagnostic: list sessions and the pending permissions/forms for each
 * session directory, so we can see what the extension is now rendering.
 * Makes NO replies. Run: node scripts/pending-scan.mjs
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";

const endpoint = await Service.discover();
if (!endpoint) {
  console.log("no running service");
  process.exit(0);
}
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
console.log(`target: ${endpoint.url}`);

// Saved "always" approvals auto-allow matching requests — if one exists, the
// server never raises an ask for it (so no card can appear).
try {
  const saved = await client.permission.saved.list();
  const rows = Array.isArray(saved) ? saved : (saved?.data ?? []);
  console.log(`saved permissions: ${rows.length}`);
  for (const r of rows) {
    console.log(
      `  SAVED id=${r?.id} action=${JSON.stringify(r?.action)} resource=${JSON.stringify(r?.resource)}`,
    );
  }
} catch (e) {
  console.log(`saved permissions error: ${e.message}`);
}

const sessionsRes = await client.session.list().catch((e) => ({ data: [], error: e.message }));
const sessions = Array.isArray(sessionsRes) ? sessionsRes : (sessionsRes?.data ?? []);
console.log(`sessions: ${sessions.length}`);

const dirs = [
  ...new Set(
    sessions
      .map((s) => s?.location?.directory)
      .filter((d) => typeof d === "string" && d.length > 0),
  ),
];
console.log(`directories: ${dirs.length}`);

for (const directory of dirs) {
  let perms = [];
  let forms = [];
  try {
    const r = await client.permission.request.list({ location: { directory } });
    perms = Array.isArray(r) ? r : (r?.data ?? []);
  } catch (e) {
    console.log(`  ${directory} permissions error: ${e.message}`);
  }
  try {
    const r = await client.form.list({ location: { directory } });
    forms = Array.isArray(r) ? r : (r?.data ?? []);
  } catch (e) {
    console.log(`  ${directory} forms error: ${e.message}`);
  }
  if (perms.length === 0 && forms.length === 0) continue;
  console.log(`\n${directory}`);
  for (const p of perms) {
    const s = sessions.find((x) => x?.id === p?.sessionID);
    console.log(
      `  PERM id=${p?.id} session=${p?.sessionID} action=${JSON.stringify(p?.action)} resources=${JSON.stringify(p?.resources)} title=${JSON.stringify(s?.title ?? null)}`,
    );
  }
  for (const f of forms) {
    const s = sessions.find((x) => x?.id === f?.sessionID);
    console.log(
      `  FORM id=${f?.id} session=${f?.sessionID} title=${JSON.stringify(f?.title)} title=${JSON.stringify(s?.title ?? null)}`,
    );
  }
}
console.log("\nPENDING-SCAN DONE");
process.exit(0);
