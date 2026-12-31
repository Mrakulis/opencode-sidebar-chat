/**
 * Regenerate THIRD-PARTY-NOTICES with the complete license text of every
 * third-party package that ships in the extension package.
 *
 * Two groups ship:
 *  - packages esbuild bundles into dist/ and media/webview/: the runtime
 *    dependency closure of package.json `dependencies`, minus externals;
 *  - packages copied verbatim from node_modules/ by `.vscodeignore`: the
 *    `systray` runtime closure (esbuild leaves it external, and
 *    scripts/prune-systray.mjs keeps `.vscodeignore` in sync with it).
 *
 * The package list is resolved from node_modules on every run, so a new
 * dependency cannot ship without a notice. `--check` compares the result with
 * the committed file and exits non-zero when it is stale (`npm run audit`);
 * `npm run package` regenerates it before vsce packs.
 *
 * A few packages omit their LICENSE from the npm tarball; their text lives in
 * OMITTED_LICENSE below (standard MIT plus the copyright line from upstream).
 * A package with no license file and no entry here fails the run loudly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFile = path.join(root, "THIRD-PARTY-NOTICES");
const checkOnly = process.argv.includes("--check");

/** Roots esbuild marks external and `.vscodeignore` ships verbatim. */
const VERBATIM_ROOTS = ["systray"];

const MIT_TEXT = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * Packages whose npm tarball omits its LICENSE file. `copyright` is the
 * copyright line from the upstream repository's LICENSE. Keep this in sync
 * with the license declared by the package (currently MIT for all of them).
 */
const OMITTED_LICENSE = {
  "@opencode/client": {
    copyright: "Copyright (c) 2025 opencode",
    upstream: "https://github.com/anomalyco/opencode/blob/HEAD/LICENSE",
  },
  "@opencode/protocol": {
    copyright: "Copyright (c) 2025 opencode",
    upstream: "https://github.com/anomalyco/opencode/blob/HEAD/LICENSE",
  },
  "@opencode/schema": {
    copyright: "Copyright (c) 2025 opencode",
    upstream: "https://github.com/anomalyco/opencode/blob/HEAD/LICENSE",
  },
  "@opentunnel/client": {
    copyright: "Copyright (c) 2026 opentunnel",
    upstream: "https://github.com/anomalyco/opentunnel/blob/HEAD/LICENSE",
  },
  "@opentunnel/protocol": {
    copyright: "Copyright (c) 2026 opentunnel",
    upstream: "https://github.com/anomalyco/opentunnel/blob/HEAD/LICENSE",
  },
  "qrcode-generator": {
    copyright: "Copyright (c) 2009 Kazuhiko Arase",
    upstream: "https://github.com/kazuhikoarase/qrcode-generator/blob/HEAD/LICENSE",
  },
};

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([._-][\w.-]*)?$/i;

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
}

/** Node-style lookup: walk up from the dependent package until node_modules has it. */
function resolvePackageDir(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `@types/*` and declaration-only packages never reach the bundles. */
function isTypesOnly(manifest) {
  if ((manifest.name ?? "").startsWith("@types/")) return true;
  return (
    Boolean(manifest.types || manifest.typings) &&
    !manifest.main &&
    !manifest.module &&
    !manifest.browser &&
    !manifest.exports
  );
}

function dependencyClosure(rootNames) {
  const found = new Map();
  const queue = rootNames.map((name) => ({ name, fromDir: root }));
  while (queue.length > 0) {
    const { name, fromDir } = queue.shift();
    const dir = resolvePackageDir(name, fromDir);
    if (dir === null || found.has(dir)) continue;
    const manifest = readManifest(dir);
    if (isTypesOnly(manifest)) continue;
    found.set(dir, {
      name: manifest.name ?? name,
      version: manifest.version ?? "0.0.0",
      dir,
      manifest,
    });
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      queue.push({ name: dep, fromDir: dir });
    }
  }
  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

function licenseOf(manifest) {
  const raw = manifest.license ?? manifest.licenses;
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (Array.isArray(raw)) {
    const parts = raw
      .map((entry) => (typeof entry === "string" ? entry : entry?.type))
      .filter((entry) => typeof entry === "string" && entry !== "");
    if (parts.length > 0) return parts.join(" OR ");
  }
  if (raw && typeof raw === "object" && typeof raw.type === "string") return raw.type;
  return "UNKNOWN";
}

function licenseFileNames(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function renderPackage(pkg) {
  const declared = licenseOf(pkg.manifest);
  const files = licenseFileNames(pkg.dir);
  const lines = ["=".repeat(80), `${pkg.name} ${pkg.version} - ${declared}`, "=".repeat(80), ""];
  if (files.length > 0) {
    for (const file of files) {
      const text = fs
        .readFileSync(path.join(pkg.dir, file), "utf8")
        .replace(/\r\n/g, "\n")
        .trimEnd();
      lines.push(`[${file}]`, "", text, "");
    }
    return lines.join("\n").trimEnd();
  }
  const fallback = OMITTED_LICENSE[pkg.name];
  if (fallback === undefined) {
    throw new Error(
      `${pkg.name}@${pkg.version} ships no license file and has no OMITTED_LICENSE entry in scripts/gen-third-party-notices.mjs. Add its copyright line from the upstream repository.`,
    );
  }
  if (declared !== "MIT") {
    throw new Error(
      `${pkg.name}@${pkg.version} ships no license file and declares ${declared}, not MIT. Add its license text to scripts/gen-third-party-notices.mjs.`,
    );
  }
  lines.push(
    "The npm package omits its LICENSE file. This is the standard MIT text with the",
    `copyright line from the upstream repository (${fallback.upstream}).`,
    "",
    MIT_TEXT(fallback.copyright),
    "",
  );
  return lines.join("\n").trimEnd();
}

function buildNotices() {
  const rootManifest = readManifest(root);
  const verbatim = dependencyClosure(VERBATIM_ROOTS);
  const verbatimDirs = new Set(verbatim.map((pkg) => pkg.dir));
  const bundled = dependencyClosure(Object.keys(rootManifest.dependencies ?? {})).filter(
    (pkg) => !verbatimDirs.has(pkg.dir),
  );
  const list = (packages) =>
    packages.map((pkg) => `  ${pkg.name} ${pkg.version} - ${licenseOf(pkg.manifest)}`);

  const lines = [
    "Third-party notices for OpenCode Sidebar Chat: Agent GUI (opencode2-vscode-gui)",
    "=".repeat(80),
    "",
    "This file is generated by scripts/gen-third-party-notices.mjs from the dependency",
    "tree in node_modules. Do not edit it by hand: run `npm run notices` after changing",
    "dependencies. `npm run package` regenerates it before packing the vsix, and",
    "`npm run audit` fails when it is stale.",
    "",
    "Complete license texts for every package below follow the package lists.",
    "",
    `Bundled into dist/ and media/webview/ (${bundled.length} packages):`,
    "",
    ...list(bundled),
    "",
    `Shipped verbatim from node_modules/, the systray runtime closure (${verbatim.length} packages):`,
    "",
    ...list(verbatim),
    "",
  ];
  for (const pkg of [...bundled, ...verbatim]) {
    lines.push(renderPackage(pkg), "");
  }
  return { text: `${lines.join("\n").trimEnd()}\n`, bundled, verbatim };
}

let result;
try {
  result = buildNotices();
} catch (error) {
  console.error(`[notices] FAIL: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const existing = fs.existsSync(outFile)
  ? fs.readFileSync(outFile, "utf8").replace(/\r\n/g, "\n")
  : "";

if (checkOnly) {
  if (existing === result.text) {
    console.log(
      `[notices] OK: THIRD-PARTY-NOTICES is current (${result.bundled.length} bundled, ${result.verbatim.length} verbatim)`,
    );
    process.exit(0);
  }
  console.error(
    "[notices] THIRD-PARTY-NOTICES is stale. Run `npm run notices` and commit the result.",
  );
  process.exit(1);
}

fs.writeFileSync(outFile, result.text, "utf8");
console.log(
  `[notices] wrote THIRD-PARTY-NOTICES (${result.bundled.length} bundled, ${result.verbatim.length} verbatim)`,
);
