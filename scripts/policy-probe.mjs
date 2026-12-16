// One-off probe: what does the API actually expose for `experimental.policies`?
//
// The policy feature is read-only in the extension, so the whole design rests on
// three unknowns this probe answers against a LIVE daemon:
//
//   1. What shape does `config.get` return? The generated type says
//      `Array<ConfigEntry>` with one entry per config DOCUMENT (each carrying its
//      own path and its own `experimental.policies`), which is exactly what the
//      precedence model needs. If the daemon instead returns one merged object,
//      per-authority attribution is impossible and the feature shrinks.
//   2. Does a `provider.use` deny leave any trace in `provider.list` / `model.list`,
//      or does the provider simply vanish? (Docs say it disappears.)
//   3. Are Console-appended policy statements visible at all, or only authored
//      ones? Nothing in the API is expected to distinguish them.
//
// Usage:
//   node --import tsx scripts/policy-probe.mjs            # stages 1 + 2 (cheap)
//   node --import tsx scripts/policy-probe.mjs --run      # also stage 3 (spends a model call)
//
// Read-only apart from the temp workspace it creates and deletes. It never
// prompts, never replies to a permission, and never touches another session.

import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN_AGENT = process.argv.includes("--run");

const endpoint = await Service.discover();
if (!endpoint) {
  console.log("no service");
  process.exit(1);
}
const c = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
console.log("daemon:", endpoint.url);

/** The generated type is `Array<ConfigEntry>`; older/merged daemons may hand back
 *  a single object. Print whichever we got so the adapter can be written to the
 *  real shape rather than the declared one. */
function describeConfig(res) {
  const data = res?.data ?? res;
  if (Array.isArray(data)) {
    console.log(`config.get -> array of ${data.length} document(s)`);
    for (const entry of data) {
      const info = entry?.info ?? {};
      const policies = info?.experimental?.policies;
      console.log(
        `  - type=${entry?.type} path=${entry?.path ?? "(none)"}` +
          ` policies=${Array.isArray(policies) ? policies.length : "absent"}`,
      );
      if (Array.isArray(policies) && policies.length) {
        console.log("      ", JSON.stringify(policies));
      }
    }
    return data;
  }
  console.log(`config.get -> single object (keys: ${Object.keys(data ?? {}).join(", ")})`);
  const policies = data?.experimental?.policies;
  console.log(`  policies=${Array.isArray(policies) ? policies.length : "absent"}`);
  return data;
}

console.log("\n=== STAGE 1: config.get on the current location ===");
const here = await c.config.get().catch((e) => {
  console.log("config.get failed:", e.message);
  return null;
});
describeConfig(here);

const dir = mkdtempSync(join(tmpdir(), "oc2-policy-"));
console.log("\nworkspace:", dir);
writeFileSync(
  join(dir, "opencode.jsonc"),
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      experimental: {
        policies: [
          { action: "provider.use", resource: "openai", effect: "deny" },
          { action: "permission", resource: "shell:git push *", effect: "deny" },
        ],
      },
    },
    null,
    1,
  ),
);

console.log("\n=== STAGE 2: config.get scoped to the probe workspace ===");
const scoped = await c.config.get({ location: { directory: dir } }).catch((e) => {
  console.log("scoped config.get failed:", e.message);
  return null;
});
describeConfig(scoped);

console.log("\n=== STAGE 2b: does a `provider.use` deny leave a trace? ===");
// Deny a provider that IS in the catalog right now, so the only difference
// between the two lists is the policy. An earlier run of this probe denied
// `openai` and proved nothing: it was absent from the unscoped catalog too,
// because it has no credentials here.
const ids = (rows) => (Array.isArray(rows) ? rows : []).map((r) => r?.id ?? r?.providerID ?? "?");
const listAt = (directory) =>
  c.provider
    .list(directory ? { location: { directory } } : undefined)
    .then((r) => r?.data ?? r ?? [])
    .catch((e) => {
      console.log("provider.list failed:", e.message);
      return [];
    });

const baseline = ids(await listAt(undefined));
console.log("catalog here:", baseline.join(", ") || "(none)");
const victim = baseline.find((id) => id !== "opencode") ?? baseline[0];
if (!victim) {
  console.log("no provider in the catalog to test with; skipping");
} else {
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        experimental: { policies: [{ action: "provider.use", resource: victim, effect: "deny" }] },
      },
      null,
      1,
    ),
  );
  const scoped = ids(await listAt(dir));
  console.log(`denied "${victim}"; catalog in the probe workspace:`, scoped.join(", ") || "(none)");
  console.log("  -> provider vanishes with no marker:", !scoped.includes(victim));
  console.log("  -> any surviving row flagged?:", JSON.stringify(await listAt(dir)).slice(0, 400));

  // The docs say a denied provider "disappears from the catalog and model
  // selection". Live 2.0.16 kept it in `provider.list`, so check the model
  // catalog too, and re-check after `location.reload` in case policy enforcement
  // is bound to config load rather than request time.
  const modelsFor = async (directory) => {
    const rows = await c.model
      .list(directory ? { location: { directory } } : undefined)
      .then((r) => r?.data ?? r ?? [])
      .catch(() => []);
    return Array.isArray(rows) ? rows : [];
  };
  const modelIds = (rows) => rows.map((m) => `${m?.providerID ?? "?"}/${m?.id ?? "?"}`);
  const scopedModels = modelIds(await modelsFor(dir));
  console.log(
    `  -> models for "${victim}" in the workspace: ${scopedModels.filter((m) => m.startsWith(`${victim}/`)).length}`,
  );
  console.log("  -> reloading config, then re-listing providers...");
  await c.location.reload().catch((e) => console.log("  reload failed:", e.message));
  const afterReload = ids(await listAt(dir));
  console.log(`  -> after reload, "${victim}" still listed: ${afterReload.includes(victim)}`);
}

console.log("\n=== STAGE 3: what does a policy denial look like? ===");
if (!RUN_AGENT) {
  console.log("skipped (pass --run to spend a model call and capture the error text)");
} else {
  // Stage 2b overwrote the workspace config with only a `provider.use` deny, so
  // put the `permission` deny back: that is the one whose failure text the
  // extension wants to attribute in a tool card.
  writeFileSync(
    join(dir, "opencode.jsonc"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        experimental: {
          policies: [{ action: "permission", resource: "shell:git push *", effect: "deny" }],
        },
      },
      null,
      1,
    ),
  );

  const created = await c.session
    .create({
      title: "policy-probe",
      // The built-in free default, so this costs nothing real.
      model: { providerID: "opencode", id: "big-pickle" },
      location: { directory: dir },
    })
    .catch((e) => {
      console.log("session.create failed:", e.message);
      return null;
    });
  const sid = created?.data?.id ?? created?.id;
  console.log("session:", sid);
  if (sid) {
    await c.session
      .prompt({ sessionID: sid, text: "Run exactly this shell command: git push --dry-run" })
      .catch((e) => console.log("prompt failed:", e.message));
    // A run that errors without an idle event must not hang the probe forever.
    const iterator = c.session.log({ sessionID: sid })[Symbol.asyncIterator]();
    const deadline = Date.now() + 60_000;
    let timer;
    try {
      for (;;) {
        const remaining = Math.max(1, deadline - Date.now());
        const next = await Promise.race([
          iterator.next(),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ timeout: true }), remaining);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (next?.timeout) {
          console.log("log deadline reached; stopping");
          break;
        }
        if (next.done) break;
        const ev = next.value;
        const text = JSON.stringify(ev);
        if (/polic/i.test(text)) {
          console.log("POLICY TEXT IN EVENT:", text.slice(0, 3000));
        }
        if (ev.type === "session.idle" || ev.type === "session.execution.failed") break;
      }
    } finally {
      if (timer) clearTimeout(timer);
      await iterator.return?.().catch(() => undefined);
    }
    console.log("(upstream string is 'Blocked by configuration policy')");
  }
}

rmSync(dir, { recursive: true, force: true });
console.log("\ncleaned up", dir);
