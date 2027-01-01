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
import { createHash } from "node:crypto";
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

// The prebuilt Go tray binaries are shipped as-is; pin their digests so a
// replaced or drifted package is caught before packaging. When systray is
// deliberately upgraded, re-measure these digests and update the map.
const SYSTRAY_VERSION = "1.0.5";
const TRAY_SHA256 = {
  tray_darwin_release: "b9781ae59dfdcbce27e4a8159a7a003f0540dfea17813df543dc3eb9a4ebb362",
  tray_linux_release: "8ca81b06c96b1f4fa9241bd07fdc51b1dac0cf2e568b861b60edf62ff62fd6e3",
  "tray_windows_release.exe": "680fa8a6658ac2e2e15208d91629201032248056c7e3768f576bf98c9bb6f9d6",
};
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
  if (manifest.version !== SYSTRAY_VERSION) {
    console.error(
      `[prune-systray] FAIL: systray ${manifest.version} differs from pinned ${SYSTRAY_VERSION}; ` +
        "verify tray binary digests before changing this pin",
    );
    process.exitCode = 1;
  }
  for (const [name, expected] of Object.entries(TRAY_SHA256)) {
    const file = path.join(pkg, "traybin", name);
    const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (actual !== expected) {
      console.error(`[prune-systray] FAIL: ${name} sha256 ${actual} != pinned ${expected}`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    console.log(`[prune-systray] tray binaries match pinned digests (systray ${SYSTRAY_VERSION})`);
  }
} catch (error) {
  console.error(`[prune-systray] FAIL: tray binary verification: ${error.message}`);
  process.exitCode = 1;
}
