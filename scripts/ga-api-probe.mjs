/* GA path probe: which of the Android app's endpoints still answer on a real
 * 2.x daemon, and where the released API moved them.
 *
 * Run: node scripts/ga-api-probe.mjs
 *
 * Method: every probe uses a bogus id and (for writes) an empty or invalid body,
 * so nothing is mutated. The DISTINCTION that matters is in the response: an
 * unknown route answers a bare `404 page not found`, while a known route with a
 * missing resource answers a typed error (`{"_tag":"SessionNotFoundError",...}`)
 * or a 400 validation error. So "route exists" is provable without side effects.
 *
 * Reads the service registration directly (the daemon needs basic auth).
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
const headers = {
  authorization: "Basic " + Buffer.from(`opencode:${info.password}`).toString("base64"),
  "content-type": "application/json",
};
const base = info.url;
console.log(`daemon ${base} v${info.version}\n`);

const FAKE_SESSION = "ses_zzzprobe0000000000000000";
const FAKE_WORKTREE = join(homedir(), "oc2-probe-worktree");

async function probe(method, path, body) {
  try {
    const res = await fetch(new URL(path, base), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let tag = "";
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          tag = parsed._tag ?? (Array.isArray(parsed) ? "array" : "json");
        }
      } catch {
        // Unparseable body (e.g. the daemon's bare `404 page not found`):
        // leave tag empty so a missing route is not reported as existing.
        tag = "";
      }
    }
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const allow = (res.headers.get("allow") ?? "")
      .toUpperCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    // The daemon's web UI answers unknown GET paths with 200 text/html, and an
    // unknown POST is a 405. Treat both as missing rather than as a live route.
    const htmlFallback = contentType.includes("text/html");
    const methodMissing = res.status === 405 && !allow.includes(method.toUpperCase());
    const verdict =
      htmlFallback || methodMissing || (res.status === 404 && tag === "")
        ? "ROUTE MISSING"
        : res.status === 404
          ? `route exists (${tag})`
          : res.ok
            ? "ok"
            : `exists (${res.status} ${tag})`;
    return `${String(res.status).padEnd(4)} ${verdict}`;
  } catch (error) {
    return `ERR  ${error.message}`;
  }
}

const pairs = [
  ["daemon health", "GET", "/api/health", "GET", "/api/info"],
  ["session stats", "GET", "/api/session/stats", "GET", "/api/experimental/session/stats"],
  [
    "session export",
    "GET",
    `/api/session/${FAKE_SESSION}/export`,
    "GET",
    `/api/experimental/session/${FAKE_SESSION}/export`,
  ],
  ["session import", "POST", "/api/session/import", "POST", "/api/experimental/session/import"],
  [
    "session rename",
    "POST",
    `/api/session/${FAKE_SESSION}/rename`,
    "PATCH",
    `/api/session/${FAKE_SESSION}`,
  ],
  [
    "session wait",
    "POST",
    `/api/session/${FAKE_SESSION}/wait`,
    "POST",
    `/api/experimental/session/${FAKE_SESSION}/wait`,
  ],
  [
    "session context",
    "GET",
    `/api/session/${FAKE_SESSION}/context`,
    "GET",
    `/api/session/${FAKE_SESSION}/context`,
  ],
  [
    "session skill",
    "POST",
    `/api/session/${FAKE_SESSION}/skill`,
    "POST",
    `/api/experimental/session/${FAKE_SESSION}/skill`,
  ],
  [
    "instructions entries",
    "GET",
    `/api/session/${FAKE_SESSION}/instructions/entries`,
    "GET",
    `/api/experimental/session/${FAKE_SESSION}/instructions/entries`,
  ],
  ["pending forms (global)", "GET", "/api/form/request", "GET", "/api/form"],
  ["mcp add", "PUT", "/api/mcp/zzzprobe", "PUT", "/api/experimental/mcp/zzzprobe"],
  [
    "mcp connect",
    "POST",
    "/api/mcp/zzzprobe/connect",
    "POST",
    "/api/experimental/mcp/zzzprobe/connect",
  ],
  ["project current", "GET", "/api/project/current", "GET", "/api/location"],
  [
    "worktree list",
    "GET",
    "/api/worktree?location[directory]=C%3A%5C",
    "GET",
    "/api/worktree?projectID=zzzprobe",
  ],
  [
    "worktree refresh",
    "POST",
    "/api/worktree/refresh?location[directory]=C%3A%5C",
    "POST",
    "/api/worktree/refresh",
  ],
  ["config write", "PATCH", "/api/config", "PATCH", "/api/experimental/config"],
  [
    "inbox steer (app path)",
    "POST",
    `/api/session/${FAKE_SESSION}/inbox/in_zzz/steer`,
    "PATCH",
    `/api/session/${FAKE_SESSION}/inbox/in_zzz`,
  ],
];

for (const [label, m1, p1, m2, p2] of pairs) {
  const app = await probe(m1, p1);
  const ga = m2 === m1 && p2 === p1 ? "  (same)" : await probe(m2, p2);
  console.log(
    `${label.padEnd(24)} app ${m1.padEnd(6)} ${p1}\n${" ".repeat(24)} ga  ${m2.padEnd(6)} ${p2}\n${" ".repeat(25)}-> ${app.padEnd(28)} ${ga}`,
  );
}

// The server's own description of the routes it serves.
try {
  const res = await fetch(new URL("/openapi.json", base), { headers });
  if (res.ok) {
    const spec = await res.json();
    const paths = Object.keys(spec.paths ?? {});
    console.log(`\nopenapi.json: ${paths.length} paths served by this daemon`);
    const interesting = paths.filter((p) =>
      /permission|form|worktree|project|location|stats|import|export|skill|instructions|mcp|config|status|health|info/.test(
        p,
      ),
    );
    for (const p of interesting.sort()) console.log(`  ${p}`);

    const resolve = (schema, depth = 0) => {
      if (!schema || depth > 4) return schema;
      if (schema.$ref) {
        const name = schema.$ref.split("/").pop();
        return resolve(spec.components?.schemas?.[name], depth + 1);
      }
      return schema;
    };
    const bodyFields = (path, method) => {
      const op = spec.paths?.[path]?.[method];
      if (!op) return "(no such operation)";
      const schema = op.requestBody?.content?.["application/json"]?.schema;
      if (!schema) return "(no body)";
      const resolved = resolve(schema);
      const props = resolved?.properties ? Object.keys(resolved.properties) : [];
      const required = resolved?.required ?? [];
      return props.length
        ? props.map((p) => (required.includes(p) ? `${p}*` : p)).join(", ")
        : "(no properties)";
    };

    console.log("\nrequest-body fields this daemon expects (* = required):");
    const ops = [
      ["permission reply", "/api/session/{sessionID}/permission/{requestID}/reply", "post"],
      ["session create", "/api/session", "post"],
      ["session rename", "/api/session/{sessionID}/rename", "post"],
      ["session command", "/api/session/{sessionID}/command", "post"],
      ["session skill", "/api/session/{sessionID}/skill", "post"],
      ["session fork", "/api/session/{sessionID}/fork", "post"],
      ["inbox steer", "/api/session/{sessionID}/inbox/{inboxID}/steer", "post"],
      ["form reply", "/api/session/{sessionID}/form/{formID}/reply", "post"],
    ];
    for (const [label, path, method] of ops) {
      console.log(`  ${label.padEnd(18)} ${path}\n${" ".repeat(21)}${bodyFields(path, method)}`);
    }
  } else {
    console.log(`\nopenapi.json -> ${res.status} (not served)`);
  }
} catch (error) {
  console.log(`\nopenapi.json probe failed: ${error.message}`);
}
