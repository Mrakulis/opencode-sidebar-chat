/**
 * Prune the `systray` package down to what the companion host needs at runtime.
 *
 * `systray` ships debug + release builds of its Go tray binary for all three
 * platforms (~34 MB total) plus TS sources, tests and editor config. Only the
 * `*_release` binaries and `lib/` are used at runtime, so trimming the rest
 * takes the packaged vsix from ~12 MB to well under half that.
 *
 * This runs as part of `npm run package`, BEFORE vsce builds the vsix, and
 * only ever deletes files inside `node_modules/systray` — reinstall with
 * `npm install` if anything looks wrong.
 *
 * `--dry-run` prints what would be removed without touching disk.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const dryRun = process.argv.includes("--dry-run");
const root = path.resolve(import.meta.dirname ?? ".", "..");
const pkg = path.join(root, "node_modules", "systray");

if (!fs.existsSync(pkg)) {
  console.log("[prune-systray] systray not installed; nothing to do");
  process.exit(0);
}

/** Paths (relative to the package) removed because runtime never reads them. */
const REMOVE_FILES = [
  ".tsignore",
  "benchmark.txt",
  "test.ts",
  "tsconfig.json",
  "tslint.json",
  "typings.json",
  "yarn.lock",
  "README.md",
  // Debug builds: systray selects the `_release` binary when present.
  "traybin/tray_darwin",
  "traybin/tray_linux",
  "traybin/tray_windows.exe",
];

/** Directories removed wholesale (source, tests, editor config, maps). */
const REMOVE_DIRS = ["src", "test", ".vscode"];

/** `lib/index.js.map` is only useful when debugging the dependency itself. */
const REMOVE_GLOBS = [path.join("lib", "index.js.map")];

function sizeOf(target) {
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return stat.size;
    return fs.readdirSync(target).reduce((sum, entry) => sum + sizeOf(path.join(target, entry)), 0);
  } catch {
    return 0;
  }
}

let removedBytes = 0;
let removedCount = 0;

const targets = [...REMOVE_FILES, ...REMOVE_DIRS, ...REMOVE_GLOBS].map((rel) =>
  path.join(pkg, rel),
);

for (const target of targets) {
  if (!fs.existsSync(target)) continue;
  const bytes = sizeOf(target);
  removedBytes += bytes;
  removedCount++;
  if (dryRun) {
    console.log(`[prune-systray] would remove ${path.relative(pkg, target)}`);
    continue;
  }
  fs.rmSync(target, { recursive: true, force: true });
}

const mb = (removedBytes / (1024 * 1024)).toFixed(1);
console.log(
  `[prune-systray] ${dryRun ? "would remove" : "removed"} ${removedCount} path(s), ${mb} MB`,
);

// `systray` is esbuild-`external`, so its runtime dependency closure is loaded
// by node at host startup — outside the extension host, with no bundler to
// inline it. A missing transitive dep kills the detached host at module load,
// before it can open its log, so the failure is silent (no tray icon, no
// companion.log). Shipping was broken exactly that way once: verify that
// `.vscodeignore` re-includes every package in the closure.
function dependencyClosure() {
  const seen = new Set();
  const queue = ["systray"];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const manifest = path.join(root, "node_modules", name, "package.json");
    if (!fs.existsSync(manifest)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
    } catch {
      continue;
    }
    for (const dep of Object.keys(parsed.dependencies ?? {})) queue.push(dep);
  }
  return [...seen].sort();
}

const ignore = fs.readFileSync(path.join(root, ".vscodeignore"), "utf8");
const missing = dependencyClosure().filter((name) => !ignore.includes(`!node_modules/${name}/**`));
if (missing.length > 0) {
  console.error(
    `[prune-systray] FAIL: .vscodeignore does not ship the systray runtime closure — ` +
      `add: ${missing.map((n) => `!node_modules/${n}/**`).join(" ")}`,
  );
  process.exitCode = 1;
} else {
  console.log(`[prune-systray] runtime closure shipped: ${dependencyClosure().join(", ")}`);
}
