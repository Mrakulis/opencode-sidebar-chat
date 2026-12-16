/*
 * Consistency audit: protocol RpcMethod <-> rpc.ts handlers <-> CSS classes.
 *
 * Components are globbed, not listed: a hand-maintained list means a new
 * component silently escapes the CSS check (which is exactly what happened
 * when the shell and terminal panels were added).
 */
import fs from "node:fs";

const proto = fs.readFileSync("src/protocol.ts", "utf8");
const rpc = fs.readFileSync("src/rpc.ts", "utf8");
const css = fs.readFileSync("webview-src/styles.css", "utf8");
const tsxFiles = fs
  .readdirSync("webview-src/components")
  .filter((f) => f.endsWith(".tsx"))
  .sort()
  .map((f) => fs.readFileSync(`webview-src/components/${f}`, "utf8"))
  .join("\n");
const app = fs.readFileSync("webview-src/App.tsx", "utf8");
// lib files that emit classNames from template strings (e.g. markdown diff
// rendering) — scanned so their classes don't show up as false orphans.
const libFiles = ["markdown.ts"]
  .map((f) => fs.readFileSync(`webview-src/lib/${f}`, "utf8"))
  .join("\n");
const all = tsxFiles + app + libFiles;
/** Every webview source file, for checks that must not miss a lib module. */
const walkSrc = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? walkSrc(`${dir}/${entry.name}`)
        : /\.(ts|tsx)$/.test(entry.name)
          ? [`${dir}/${entry.name}`]
          : [],
    );
const webviewAll = walkSrc("webview-src")
  .map((f) => fs.readFileSync(f, "utf8"))
  .join("\n");
/**
 * Classes owned by an embedded library's own DOM (we style the host element
 * around them, no component of ours emits them).
 */
const EXTERNAL_CLASSES = new Set(["xterm"]);

// 1) RpcMethod union members. Comments are stripped before slicing at the
// union's own `;`, the same guard the dead-RPC scan below applies: a `;`
// inside a union comment otherwise truncates the block and every later
// method reads as undeclared.
const unionSrc = proto
  .slice(proto.indexOf("export type RpcMethod ="))
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "");
const unionBlock = unionSrc.slice(0, unionSrc.indexOf(";"));
const methods = [...unionBlock.matchAll(/\|\s*"([a-z.A-Z]+)"/g)].map((m) => m[1]);
console.log(`union methods: ${methods.length}`);

// 2) handlers defined in rpc.ts ("name": pattern)
const handlers = new Set([...rpc.matchAll(/"([a-z.A-Z]+)":\s*(?:\(|async)/g)].map((m) => m[1]));

// rpc calls made from webview.
// Parse `rpc.call` directly instead of stripping every <...> in the file:
// `<` is also a less-than operator, so a generic stripper swallowed real calls
// after `if (count < limit)` and hid both dead and unknown methods. Skip an
// optional balanced generic argument list, then read the method string.
function rpcCallsIn(source) {
  const out = new Set();
  const re = /rpc\.call\s*/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    let i = match.index + match[0].length;
    if (source[i] === "<") {
      let depth = 0;
      while (i < source.length) {
        const ch = source[i++];
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) break;
        } else if (ch === '"' || ch === "'") {
          const quote = ch;
          while (i < source.length && source[i] !== quote) {
            if (source[i] === "\\") i++;
            i++;
          }
          i++;
        }
      }
    }
    while (/\s/.test(source[i] ?? "")) i++;
    if (source[i] !== "(") continue;
    i++;
    while (/\s/.test(source[i] ?? "")) i++;
    const quote = source[i];
    if (quote !== '"' && quote !== "'") continue;
    const end = source.indexOf(quote, i + 1);
    if (end === -1) continue;
    const name = source.slice(i + 1, end);
    if (/^[a-z.A-Z]+$/.test(name)) out.add(name);
  }
  return out;
}
const calledFromWebview = rpcCallsIn(all);
// calls made host-side (extension.ts / sidebarProvider use api directly, skip)

let problems = 0;
for (const m of methods) {
  if (!handlers.has(m)) {
    console.log(`MISSING HANDLER: ${m}`);
    problems++;
  }
}
for (const h of handlers) {
  if (!methods.includes(h)) {
    console.log(`HANDLER NOT IN UNION: ${h}`);
    problems++;
  }
}
for (const c of calledFromWebview) {
  if (!methods.includes(c)) {
    console.log(`WEBVIEW CALLS UNKNOWN METHOD: ${c}`);
    problems++;
  }
}
// 2b) Dead surface: a declared RPC that no client calls is a feature that does
// not exist. This is how nine unreachable methods accumulated unnoticed.
// Comments are stripped first ("loopback" only appears in a doc comment).
const unionStart = proto.indexOf("export type RpcMethod =");
// Bound the union with its own `;` terminator, and strip comments FIRST (a
// comment can contain a `;`). The previous `\n};` terminator ran past the union
// into the next declaration, so an unrelated string literal (a `kind`
// discriminant) read as a declared RPC and was reported as dead.
const unionBody = proto
  .slice(unionStart)
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "");
const rpcUnion = unionBody.slice(0, unionBody.indexOf(";"));
for (const m of new Set([...rpcUnion.matchAll(/"([a-z][A-Za-z0-9_.]*)"/g)].map((x) => x[1]))) {
  if (!webviewAll.includes(`"${m}"`)) {
    console.log(`DEAD RPC (declared, never called): ${m}`);
    problems++;
  }
}
console.log("rpc surface checked.");

// 3) CSS classes defined but never referenced in TSX
const cssClasses = [...css.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)\s*[,{]/g)].map((m) => m[1]);
const uniq = [...new Set(cssClasses)];
const dynamicOk = new Set([
  // composed at runtime: st-${status}, kind-${kind}, line-${cls}
  "st",
  "kind",
  "line",
  "sel",
  "on",
  "off",
  "ok",
  "err",
  "warn",
  "dim",
  "hot",
  "full",
  "kind-edit",
  "kind-shell",
  "kind-read",
  "kind-neutral",
  "kind-unknown",
  "del",
  "meta",
  "ctx",
  "add",
]);
for (const cls of uniq) {
  if (dynamicOk.has(cls) || EXTERNAL_CLASSES.has(cls)) continue;
  // token must appear literally somewhere in webview/app source
  const rx = new RegExp(`\\b${cls.replace(/[-]/g, "\\-")}\\b`);
  if (!rx.test(all)) {
    console.log(`CSS ORPHAN?: .${cls}`);
    problems++;
  }
}
console.log(`css classes checked: ${uniq.length}`);

// 4) Every `opencode2.server.*` setting must be classified in extension.ts by
//    exactly one reconciliation bucket. An unclassified setting is inert: it
//    renders in the Settings UI and does nothing (the dead-listener bug class
//    that shipped in 0.6.44, and the trap this feature would otherwise add).
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const extension = fs.readFileSync("src/extension.ts", "utf8");
const bucket = (name) => {
  const block = extension.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`))?.[1] ?? "";
  return [...block.matchAll(/"([A-Za-z0-9.]+)"/g)].map((m) => m[1]);
};
const buckets = {
  RECONNECT_KEYS: bucket("RECONNECT_KEYS"),
  LISTEN_KEYS: bucket("LISTEN_KEYS"),
  AUTOSTART_KEYS: bucket("AUTOSTART_KEYS"),
};
const bucketsFound = bucket("LISTEN_KEYS").length > 0 && bucket("AUTOSTART_KEYS").length > 0;
if (!bucketsFound) {
  console.log(
    "SETTINGS BUCKETS NOT FOUND: expected RECONNECT_KEYS/LISTEN_KEYS/AUTOSTART_KEYS in extension.ts",
  );
  problems++;
}
const properties = pkg.contributes?.configuration?.properties ?? {};
const serverKeys = Object.keys(properties)
  .filter((k) => k.startsWith("opencode2.server."))
  .map((k) => k.slice("opencode2.server.".length));
for (const key of serverKeys) {
  const owners = Object.entries(buckets)
    .filter(([, list]) => list.includes(key))
    .map(([name]) => name);
  if (owners.length !== 1) {
    console.log(
      `UNCLASSIFIED SETTING: opencode2.server.${key} (in ${owners.length} bucket(s): ${owners.join(", ") || "none"})`,
    );
    problems++;
  }
}
// An OS-level login item must not be settable per workspace (or per remote
// folder) — machine scope is what stops VS Code offering it there.
for (const name of bucket("AUTOSTART_KEYS")) {
  const prop = properties[`opencode2.server.${name}`];
  if (prop && prop.scope !== "machine") {
    console.log(`AUTOSTART SETTING NOT MACHINE-SCOPED: opencode2.server.${name}`);
    problems++;
  }
}
// Bucket entries that no longer exist as settings are dead code / typos.
for (const [name, list] of Object.entries(buckets)) {
  for (const key of list) {
    if (!properties[`opencode2.server.${key}`]) {
      console.log(`DEAD ${name} ENTRY: ${key} has no setting in package.json`);
      problems++;
    }
  }
}
console.log(`server settings classified: ${serverKeys.length}`);

// 5) Settings that ship but nothing consumes, and writers for keys that do not
//    exist. A declared key with no read site is a switch the Settings UI offers
//    and the extension ignores - indistinguishable from a bug to whoever
//    toggles it. Two such keys shipped for months (`ui.expandShellTools` /
//    `ui.expandEditTools` were threaded into the feed and then discarded), so
//    this is enforced rather than reviewed.
const allSourceText = walkSrc("src")
  .concat(walkSrc("webview-src"))
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");
for (const key of Object.keys(properties)) {
  const short = key.replace(/^opencode2\./, "");
  if (!allSourceText.includes(`"${short}"`)) {
    console.log(`SETTING NEVER READ: ${key} is declared but no code reads it`);
    problems++;
  }
}
// `SETTING_KEYS` is the webview's write contract; every entry must be a real
// setting, or `settings.update` would accept a write that lands nowhere.
const settingKeysBlock =
  proto.match(/export const SETTING_KEYS = \[([\s\S]*?)\] as const/)?.[1] ?? "";
for (const m of settingKeysBlock.matchAll(/"([^"]+)"/g)) {
  if (!properties[`opencode2.${m[1]}`]) {
    console.log(`SETTING KEY UNDECLARED: ${m[1]} is writable but not in package.json`);
    problems++;
  }
}
console.log(`settings read-checked: ${Object.keys(properties).length}`);

// 5) Command ids: every registered command needs a palette entry in
//    package.json and vice versa (a registered-but-undeclared command is
//    invisible; a declared-but-unregistered one is a dead menu item).
const declared = new Set((pkg.contributes?.commands ?? []).map((c) => c.command));
const registered = new Set(
  fs
    .readdirSync("src")
    .filter((f) => f.endsWith(".ts"))
    .flatMap((f) => [
      ...fs.readFileSync(`src/${f}`, "utf8").matchAll(/registerCommand\(\s*"([^"]+)"/g),
    ])
    .map((m) => m[1]),
);
for (const c of registered) {
  if (!declared.has(c)) {
    console.log(`COMMAND NOT DECLARED: ${c}`);
    problems++;
  }
}
for (const c of declared) {
  if (!registered.has(c)) {
    console.log(`COMMAND NOT REGISTERED: ${c}`);
    problems++;
  }
}
console.log(`commands checked: ${declared.size}`);

console.log(problems === 0 ? "CLEAN" : `${problems} finding(s)`);

// Exit non-zero on findings: a check that only prints cannot gate anything,
// and `npm run audit` is part of the release gate.
process.exit(problems === 0 ? 0 : 1);
