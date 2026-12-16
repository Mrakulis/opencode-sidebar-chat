/**
 * Live probe: does the DETACHED host start from the PACKAGED vsix?
 *
 * `scripts/companion-host-probe.mjs` runs the host from the repo, where
 * `node_modules` is complete — so it cannot see packaging bugs. It missed a
 * real one: the vsix shipped `node_modules/systray` without its runtime
 * dependencies (`fs-extra`, `debug`, …), so every installed copy died at module
 * load with MODULE_NOT_FOUND *before* the host could open its log. No tray icon,
 * no log, nothing to diagnose.
 *
 * This extracts the newest `vsix/*.vsix` into a temp dir OUTSIDE the repo (so no
 * repo `node_modules` can leak in through node's parent-directory resolution),
 * starts the host exactly as the extension does, and asserts the server answers
 * AND the tray came up.
 *
 *   node scripts/vsix-probe.mjs [path/to/package.vsix]
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PORT = 12497;
const USER = "opencode";
const PASS = "probe-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const root = path.resolve(import.meta.dirname ?? ".", "..");

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

function newestVsix() {
  const dir = path.join(root, "vsix");
  if (!fs.existsSync(dir)) return undefined;
  const candidates = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".vsix"))
    .map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.file;
}

function extract(vsix, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Expand-Archive -LiteralPath '${vsix}' -DestinationPath '${dest}' -Force`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    return;
  }
  execFileSync("unzip", ["-o", "-q", vsix, "-d", dest], { stdio: "ignore" });
}

async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/opencode2/health`, {
      headers: { Authorization: AUTH },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

async function waitForHealth(attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    const body = await health();
    if (body) return body;
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

const vsix = process.argv[2] ? path.resolve(process.argv[2]) : newestVsix();
if (!vsix || !fs.existsSync(vsix)) {
  fail("no vsix found — run 'npm run package' first");
  process.exit(1);
}

// A stray host from an earlier run would answer health on this fixed port,
// make the tray log check fail, and receive the final kill meant for our host.
if (await health()) {
  fail(`port ${PORT} already answers /opencode2/health; stop the stray host first`);
  process.exit(1);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-vsix-probe-"));
extract(vsix, work);
console.log(`[probe] ${path.basename(vsix)} -> ${work}`);

const extensionDir = path.join(work, "extension");
const hostBundle = path.join(extensionDir, "dist", "companion.js");
const nodeModules = path.join(extensionDir, "node_modules");
const logFile = path.join(work, "companion.log");

if (!fs.existsSync(hostBundle)) {
  fail(`packaged host bundle missing: ${hostBundle}`);
  process.exit(1);
}

// Spawn exactly like CompanionHostSupervisor: detached, hidden, node-as-electron
// env, NODE_PATH pointing at the PACKAGED node_modules.
const child = spawn(
  process.execPath,
  [
    hostBundle,
    "--host",
    "127.0.0.1",
    "--port",
    String(PORT),
    "--user",
    USER,
    "--pass",
    PASS,
    "--settings",
    path.join(work, "settings.json"),
    "--autostart-dir",
    path.join(work, "autostart"),
  ],
  {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_PATH: nodeModules,
      OC2_EXTENSION_ROOT: extensionDir,
    },
  },
);
child.unref();

const body = await waitForHealth();
if (!body) {
  fail("packaged host never became healthy");
  try {
    process.kill(child.pid);
  } catch {}
  if (fs.existsSync(logFile)) {
    console.error(`--- companion.log ---\n${fs.readFileSync(logFile, "utf8")}`);
  } else {
    console.error("--- no companion.log was written (the host died before logging) ---");
  }
  process.exit(1);
}
console.log(`[probe] packaged host healthy: pid=${body.pid} bind=${body.bind}`);

// The tray is the whole point of global mode, and it is the part that needs the
// external `systray` closure at runtime — assert it actually initialised.
const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
if (!log.includes("tray: icon created")) {
  fail(`tray did not initialise from the packaged files. Log:\n${log || "(empty)"}`);
} else {
  console.log("[probe] tray icon created from the packaged dependency closure");
}

// Stop it the supported way, then leave nothing behind.
fs.writeFileSync(path.join(work, "companion.stop"), "stop", "utf8");
let stopped = false;
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 250));
  if (!(await health())) {
    stopped = true;
    break;
  }
}
if (!stopped) {
  fail("packaged host did not stop via companion.stop marker");
  try {
    process.kill(body.pid);
  } catch {}
} else {
  console.log("[probe] packaged host stopped cleanly via marker file");
}
fs.rmSync(work, { recursive: true, force: true });

if (!process.exitCode) console.log("PASS: the packaged vsix runs the detached host + tray");
