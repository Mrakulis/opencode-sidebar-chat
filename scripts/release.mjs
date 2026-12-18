#!/usr/bin/env node
// scripts/release.mjs
//
// Cut a release locally: bump package.json, move both changelogs' Unreleased
// sections to the new version, run the gate, commit, tag and push. There is no
// CI; build the artifact with `npm run package` (see docs/RELEASE.md).
//
// The two changelogs are the shipped, user-facing one (CHANGELOG.md) and the
// internal engineering record (docs/CHANGELOG-INTERNAL.md). They carry the same
// version headings, so this script moves both in lockstep and writes the
// "No user-facing changes." line when the public section is empty.
//
// This script holds no token. It only bumps, commits, tags and pushes; the
// artifact is built separately with `npm run package`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const skipGate = args.includes("--no-gate");
const part = args.find((a) => ["patch", "minor", "major"].includes(a));

function fail(message) {
  console.error(`\nrelease: ${message}\n`);
  process.exit(1);
}

function git(gitArgs, { capture = true, timeout } = {}) {
  const output = execFileSync("git", gitArgs, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    timeout,
  });
  // A call run with inherited stdio returns null, not a string.
  return typeof output === "string" ? output.trim() : "";
}

function run(script) {
  console.log(`\n> npm run ${script}`);
  try {
    execFileSync("npm", ["run", script], { cwd: root, stdio: "inherit", shell: true });
  } catch {
    fail(`"npm run ${script}" failed; the release is aborted and nothing was pushed`);
  }
}

function bump(version, which) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) fail(`cannot parse the version "${version}" in package.json`);
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (which === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (which === "minor") {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

if (!part) {
  fail(
    "usage: npm run release -- <patch|minor|major> [--dry-run] [--no-gate]\n\n" +
      "  patch  bug fix only\n" +
      "  minor  new feature, backwards compatible\n" +
      "  major  breaking change",
  );
}

const pkgPath = join(root, "package.json");
/** Newest first. `public` marks the shipped file; see the header comment. */
const changelogs = [
  { rel: "CHANGELOG.md", path: join(root, "CHANGELOG.md"), public: true },
  {
    rel: "docs/CHANGELOG-INTERNAL.md",
    path: join(root, "docs", "CHANGELOG-INTERNAL.md"),
    public: false,
  },
];
const NO_USER_FACING = "_No user-facing changes._";

/**
 * Read-only: returns the file with `## [Unreleased]` moved under the new version
 * heading. `empty` is true when the section held no bullets, which is a mistake in
 * the internal file and an expected outcome in the public one (the release script
 * then writes NO_USER_FACING so the public version sequence stays complete).
 */
function moveUnreleased(file, next, date) {
  const text = readFileSync(file.path, "utf8");
  // Line-anchored: both files also mention headings in prose, and a bare
  // indexOf would splice the version into the middle of a sentence.
  const marker = /^## \[Unreleased\]$/m;
  const found = marker.exec(text);
  if (!found) fail(`${file.rel} has no '## [Unreleased]' heading`);
  const after = found.index + found[0].length;
  const cut = text.indexOf("\n## [", after);
  const body = text.slice(after, cut === -1 ? text.length : cut);
  const empty = !body.replace(/###.*/g, "").trim();
  const fill = file.public && empty ? `\n\n${NO_USER_FACING}` : "";
  return {
    empty,
    updated: `${text.slice(0, after)}\n\n## [${next}] - ${date}${fill}${text.slice(after)}`,
  };
}

// 1. Work out the release. These are read-only, so --dry-run can reach them.
const rawPkg = readFileSync(pkgPath, "utf8");
const current = JSON.parse(rawPkg).version;
const next = bump(current, part);
const tag = `v${next}`;
const needle = `"version": "${current}"`;
if (!rawPkg.includes(needle)) fail(`package.json does not contain ${needle}`);
if (git(["tag", "-l", tag])) fail(`tag ${tag} already exists`);

const date = new Date().toISOString().slice(0, 10);
const moves = changelogs.map((file) => ({ file, ...moveUnreleased(file, next, date) }));
const internal = moves.find((m) => !m.file.public);
if (internal.empty) {
  fail(
    `${internal.file.rel} has an empty Unreleased section. The internal changelog is the\n` +
      "record for this release; write it before cutting the version.",
  );
}

console.log(`\nrelease: ${current} -> ${next} (${part}), tagged ${tag}`);

if (dryRun) {
  console.log("release: --dry-run, nothing was changed\n");
  console.log(`package.json:  ${needle}  ->  "version": "${next}"\n`);
  for (const move of moves) {
    console.log(`${move.file.rel} head:`);
    console.log(
      move.updated
        .split("\n")
        .slice(0, 9)
        .map((line) => `  ${line}`)
        .join("\n"),
    );
    console.log("");
  }
  process.exit(0);
}

// 2. Preconditions, now that we are about to change the tree. A release commit
//    must contain only the bump and the CHANGELOG move, so feature work has to
//    be committed first.
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "master") fail(`a release runs from master, but HEAD is "${branch}"`);

const dirty = git(["status", "--porcelain"]);
if (dirty) {
  fail(
    "the working tree is not clean. Commit the feature work first; a release\n" +
      "commit contains only the version bump and the changelog moves.\n\n" +
      dirty,
  );
}

// 3. Do not release from a stale master.
try {
  git(["fetch", "origin", "master"], { timeout: 20000 });
  const behind = Number(git(["rev-list", "--count", "HEAD..origin/master"]));
  if (behind > 0) fail(`master is ${behind} commit(s) behind origin/master; pull first`);
} catch {
  console.warn("release: could not reach origin to confirm master is current; continuing");
}

// 4. Gate, so a red build never reaches a tag.
if (!skipGate) {
  run("typecheck");
  run("test");
  run("build");
  run("audit");
}

// 5. Write the bump and the changelog moves.
writeFileSync(pkgPath, rawPkg.replace(needle, `"version": "${next}"`), "utf8");
for (const move of moves) writeFileSync(move.file.path, move.updated, "utf8");

// 6. Commit, tag and push. Nothing runs on a tag: there is no CI.
// `docs/` is gitignored local context, so only the public changelog is tracked.
git(["add", "package.json", ...changelogs.filter((file) => file.public).map((file) => file.rel)]);
git(["commit", "-m", `chore(release): ${tag}`], { capture: false });
git(["tag", "-a", tag, "-m", tag]);
console.log(`\n> git push origin master && git push origin ${tag}`);
git(["push", "origin", "master"], { capture: false });
git(["push", "origin", tag], { capture: false });

// 7. Point at the local artifact step. There is no CI.
console.log(`\nrelease: ${tag} tagged and pushed.`);
console.log("release: build the artifact locally with `npm run package`.");
console.log("");
