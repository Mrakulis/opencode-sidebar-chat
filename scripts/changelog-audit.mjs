/*
 * Changelog audit: the shipped CHANGELOG.md is read by people who installed the
 * extension, so it must not carry engineering detail. Its counterpart,
 * docs/CHANGELOG-INTERNAL.md, exists to hold exactly what this bans and is not
 * checked here.
 *
 * Two contracts are enforced:
 *
 *   1. No internal artifacts in the public file: repository paths, source and
 *      test file names, script or package-script references, RPC names, CI talk,
 *      probe/audit vocabulary, internal document names, or em dashes (the
 *      project writes public text with plain punctuation).
 *   2. When `docs/CHANGELOG-INTERNAL.md` is present locally, the two files list
 *      the same versions, in the same order, both starting at
 *      `## [Unreleased]`. `npm run release` moves them in lockstep; this is what
 *      proves it, so a version can never be recorded in one file only.
 *
 * Exits non-zero on findings, because `npm run audit` is part of the release gate.
 */
import fs from "node:fs";

const PUBLIC = "CHANGELOG.md";
const INTERNAL = "docs/CHANGELOG-INTERNAL.md";
/** A public entry is a release note, not an essay. */
const MAX_ENTRY_CHARS = 700;

let problems = 0;

const RULES = [
  { re: /\b(?:src|webview-src|scripts|test|dist|media|graphify-out|docs)\/[\w.-]+/, label: "INTERNAL PATH" },
  { re: /\b[A-Za-z-]+\.(?:ts|tsx|mjs)\b/, label: "SOURCE FILE" },
  { re: /\.test\.ts\b|\bprobe\b/i, label: "TEST OR PROBE" },
  { re: /npm run|\bnpx\b|\bvsce\b|\bovsx\b/, label: "BUILD COMMAND" },
  { re: /\bRPC\b|\brpc\b/, label: "RPC SURFACE" },
  { re: /\bCI\b|\.github\/workflows|GitHub Actions/, label: "RELEASE MACHINERY" },
  { re: /@opencode\/client|@opencode-ai\//, label: "INTERNAL DEPENDENCY" },
  { re: /\baudit\b|\bbloat\b/i, label: "INTERNAL AUDIT" },
  { re: /\b(?:MEMORY|WIRE-CONTRACT|UNIMPLEMENTED-OC-FEATURES|SPRINT|RELEASE|PUBLISH|CHANGELOG-INTERNAL)\.md\b/, label: "INTERNAL DOCUMENT" },
  { re: /\bdocs\s+(?:folder|directory|tree)\b/i, label: "INTERNAL DOCS" },
];

const publicLines = fs.readFileSync(PUBLIC, "utf8").split(/\r?\n/);
publicLines.forEach((line, index) => {
  for (const rule of RULES) {
    const match = rule.re.exec(line);
    if (match) {
      console.log(`CHANGELOG ${rule.label}: line ${index + 1} -> "${match[0]}"`);
      problems += 1;
    }
  }
  if (line.includes("\u2014")) {
    console.log(`CHANGELOG EM DASH: line ${index + 1}`);
    problems += 1;
  }
  if (/^- /.test(line) && line.length > MAX_ENTRY_CHARS) {
    console.log(`CHANGELOG LONG ENTRY: line ${index + 1} is ${line.length} chars`);
    problems += 1;
  }
});

const versions = (text) => [...text.matchAll(/^## \[(.+?)\]/gm)].map((match) => match[1]);
const publicVersions = versions(publicLines.join("\n"));
const hasInternal = fs.existsSync(INTERNAL);
const internalVersions = hasInternal ? versions(fs.readFileSync(INTERNAL, "utf8")) : undefined;

const versionLists = [[PUBLIC, publicVersions]];
if (internalVersions) versionLists.push([INTERNAL, internalVersions]);
for (const [name, list] of versionLists) {
  if (list[0] !== "Unreleased") {
    console.log(`VERSION ORDER: ${name} does not start at "## [Unreleased]"`);
    problems += 1;
  }
}
if (!internalVersions) {
  console.log(`internal changelog not present; skipping version parity check (${INTERNAL})`);
} else if (publicVersions.join(",") !== internalVersions.join(",")) {
  const missingHere = publicVersions.filter((v) => !internalVersions.includes(v));
  const missingThere = internalVersions.filter((v) => !publicVersions.includes(v));
  const detail = [
    missingHere.length ? `${PUBLIC} only: ${missingHere.join(", ")}` : "",
    missingThere.length ? `${INTERNAL} only: ${missingThere.join(", ")}` : "",
    !missingHere.length && !missingThere.length ? "same versions, different order" : "",
  ]
    .filter(Boolean)
    .join("; ");
  console.log(`VERSION MISMATCH: ${detail}`);
  problems += 1;
}

console.log(`public entries checked: ${publicVersions.length}`);
console.log(problems === 0 ? "CLEAN" : `${problems} finding(s)`);

process.exit(problems === 0 ? 0 : 1);
