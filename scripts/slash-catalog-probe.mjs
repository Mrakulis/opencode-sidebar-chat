/*
 * Live probe: does the running daemon actually emit command.updated and
 * skill.updated, and do command.list / skill.list reflect the new entries?
 *
 * Dev-only, not shipped. Writes a probe command and skill under the project's
 * own .opencode/ (never outside it) and removes them in a finally block.
 *
 * Run: node scripts/slash-catalog-probe.mjs
 *   skips (exit 2) when no service is discovered, unless OPENCODE_BASE_URL set.
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import fs from "node:fs/promises";
import path from "node:path";

const project = path.resolve(".");
let client;
if (process.env.OPENCODE_BASE_URL) {
  client = OpenCode.make({ baseUrl: process.env.OPENCODE_BASE_URL });
  console.log(`target: ${process.env.OPENCODE_BASE_URL} (from env)`);
} else {
  const endpoint = await Service.discover();
  if (!endpoint) {
    console.log("SKIPPED (no running service discovered).");
    process.exit(2);
  }
  console.log(`target: ${endpoint.url} (discovered)`);
  client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
}

const loc = { location: { directory: project } };
// Load the project location so the daemon watches its .opencode/ tree.
await client.location.get(loc).catch(() => undefined);

const seen = new Set();
const seenAt = new Map();
const stop = { aborted: false };
const pump = (async () => {
  try {
    for await (const ev of client.event.subscribe()) {
      if (ev?.type === "command.updated" || ev?.type === "skill.updated") {
        seen.add(ev.type);
        if (!seenAt.has(ev.type)) seenAt.set(ev.type, Date.now());
      }
      if (stop.aborted) break;
    }
  } catch {
    /* stream ended */
  }
})();

const waitFor = async (type, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (seen.has(type)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

const pollListed = async (fetchList, match, ms = 8000) => {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < ms) {
    const res = await fetchList().catch(() => ({ data: [] }));
    last = res?.data ?? [];
    if (last.some(match)) return { listed: true, names: last.map((r) => r.name) };
    await new Promise((r) => setTimeout(r, 150));
  }
  return { listed: false, names: last.map((r) => r.name) };
};

const opencodeDir = path.join(project, ".opencode");
let ok = true;
try {
  // ---- command -------------------------------------------------------------
  const before = await client.command.list(loc);
  const cname = `oc2probe${Date.now().toString(36)}`;
  const cmdDir = path.join(opencodeDir, "command");
  await fs.mkdir(cmdDir, { recursive: true });
  await fs.writeFile(
    path.join(cmdDir, `${cname}.md`),
    `---\ndescription: oc2 probe\n---\nSay probe.\n`,
    "utf8",
  );
  const cmdEvent = await waitFor("command.updated", 10000);
  const cmd = await pollListed(
    () => client.command.list(loc),
    (c) => c.name === cname,
  );
  const cmdLag = Date.now() - (seenAt.get("command.updated") ?? Date.now());
  console.log(
    `command.updated: event=${cmdEvent} listed=${cmd.listed} lag=${cmdLag}ms (before=${before.data?.length ?? 0} after=${cmd.names.length})`,
  );
  if (!cmdEvent || !cmd.listed) ok = false;
  await fs.rm(path.join(cmdDir, `${cname}.md`), { force: true });

  // ---- skill ---------------------------------------------------------------
  const sname = `oc2probe${Date.now().toString(36)}`;
  const skillDir = path.join(opencodeDir, "skill", sname);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: ${sname}\ndescription: oc2 probe\n---\nProbe skill.\n`,
    "utf8",
  );
  const skillEvent = await waitFor("skill.updated", 10000);
  const skill = await pollListed(
    () => client.skill.list(loc),
    (s) => s.name === sname,
  );
  const skillLag = Date.now() - (seenAt.get("skill.updated") ?? Date.now());
  console.log(
    `skill.updated:   event=${skillEvent} listed=${skill.listed} lag=${skillLag}ms (names=${skill.names.join(", ") || "-"})`,
  );
  if (!skillEvent || !skill.listed) ok = false;
  await fs.rm(path.join(opencodeDir, "skill", sname), { recursive: true, force: true });
} finally {
  stop.aborted = true;
  // Best-effort: drop the dirs we made, never anything pre-existing.
  for (const dir of ["command", "skill", ""]) {
    await fs.rmdir(path.join(opencodeDir, dir)).catch(() => undefined);
  }
  void pump;
}
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
