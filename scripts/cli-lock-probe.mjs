#!/usr/bin/env node
/**
 * cli-lock-probe - how long a stopped Windows process holds its executable.
 *
 * The CLI update stops the background service before `npm install -g` on
 * Windows, because a running image cannot be overwritten. That ordering needs a
 * real number for "how long until the file is free", which is what this probe
 * measures - without touching the live OpenCode daemon.
 *
 * It copies the current node executable to a temp file, runs the copy as an
 * idle process, proves the lock is visible, kills it and samples the release.
 *
 * Read-only against the daemon: it only *reports* whether the resolved
 * `opencode.exe` is locked right now. It never stops anything. Dev-only; not
 * shipped in the vsix and not part of CI.
 *
 * Usage: node scripts/cli-lock-probe.mjs
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

/** Same probe `src/cliLock.ts` uses: open for write, close, throw means locked. */
function isLocked(file) {
  try {
    fs.closeSync(fs.openSync(file, "r+"));
    return false;
  } catch (error) {
    const code = error?.code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Error code from a raw write-open, or undefined when it succeeds. */
function rawOpenCode(file) {
  try {
    fs.closeSync(fs.openSync(file, "r+"));
    return undefined;
  } catch (error) {
    return error?.code ?? "unknown";
  }
}

async function probeCopyRelease() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-lock-"));
  const copy = path.join(dir, process.platform === "win32" ? "idle.exe" : "idle");
  fs.copyFileSync(process.execPath, copy);
  fs.chmodSync(copy, 0o755);

  const child = spawn(copy, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (error) {
    check(
      "copied executable starts",
      false,
      error instanceof Error ? error.message : String(error),
    );
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  }

  if (process.platform === "win32") {
    check("running copy is detected as locked", isLocked(copy) === true);

    const killedAt = Date.now();
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));

    let freeAfter = -1;
    for (let waited = 0; waited <= 5000; waited += 50) {
      if (!isLocked(copy)) {
        freeAfter = waited;
        break;
      }
      await sleep(50);
    }
    check("the lock clears after the process exits", freeAfter >= 0, `${freeAfter}ms`);
    if (freeAfter < 0) console.log("  (a 5s wait was not enough)");
    console.log(`kill-to-free measurement: ${Date.now() - killedAt}ms total`);
  } else {
    // A write-open of a running image IS refused on Linux too (ETXTBSY), but
    // that does not block an install: npm removes the package dir and writes a
    // new binary, and the running process keeps the unlinked inode. The
    // platform-gated probe reports "free" on POSIX for exactly that reason, so
    // the stop-first branch never runs here - but a restart is still required.
    const rawCode = rawOpenCode(copy);
    console.log(
      `INFO POSIX write-open of a running binary: ${rawCode ? `refused (${rawCode})` : "allowed"}`,
    );
    fs.rmSync(dir, { recursive: true, force: true });
    check("the package dir can be removed while the binary runs (POSIX)", !fs.existsSync(dir));
    check(
      "the process survives on the old inode (a restart is still required)",
      child.exitCode === null,
    );
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    return;
  }

  fs.rmSync(dir, { recursive: true, force: true });
}

function reportDaemonBinary() {
  const npmRoot = process.env.APPDATA
    ? path.join(
        process.env.APPDATA,
        "npm",
        "node_modules",
        "@opencode",
        "cli",
        "bin",
        "opencode.exe",
      )
    : undefined;
  if (!npmRoot || !fs.existsSync(npmRoot)) {
    console.log("SKIP daemon binary - not installed in the npm layout on this machine");
    return;
  }
  console.log(
    `INFO resolved CLI ${npmRoot} is ${isLocked(npmRoot) ? "LOCKED by a running process" : "free"}`,
  );
}

await probeCopyRelease();
reportDaemonBinary();

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "LOCK PROBE OK" : `${failed.length} CHECK(S) FAILED`}`);
if (failed.length > 0) process.exitCode = 1;
