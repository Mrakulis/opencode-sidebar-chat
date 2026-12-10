/* Restart probe: proves that stopping a registered daemon and starting the newly
 * resolved binary actually swaps the running build.
 *
 * Run: node scripts/restart-probe.mjs
 *
 * Why this exists: "update the CLI" only helps if the daemon that serves it is
 * replaced. `controller.restart()` reconnects to whatever is registered, so a
 * freshly installed CLI kept serving from the old process until the machine was
 * restarted. `restartDaemon()` stops first; this probe exercises that sequence:
 *
 *   1. start the pre-GA binary (opencode2) as a service and read its version
 *   2. `Service.stop({ file })` -> that pid must exit
 *   3. start the released binary (opencode) -> it registers in its place
 *   4. the registration must report the NEW version, and Service.discover() must
 *      adopt it
 *
 * Isolated by design: XDG_STATE_HOME points at a temp dir and it uses a spare
 * port, so the user's own daemon and registration are never touched.
 */
import { Service } from "@opencode/client/service";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "oc2-restart-"));
process.env["XDG_STATE_HOME"] = dir;
const stateFile = join(dir, "opencode", "service.json");

const isWindows = process.platform === "win32";
const home = homedir();

/**
 * Locate the two builds a restart has to be able to tell apart:
 *  - OLD is a pre-GA package's own binary (reports v0.0.0-beta-*), optional.
 *  - NEW is the released one a restart resolves to (reports 2.x).
 *
 * Both are looked up by package path, not through the PATH shims: after an
 * update the shims all point at the same new package, so only the package's own
 * binary file reveals the old build. `OC2_OLD_BIN` / `OC2_NEW_BIN` override
 * either one (a version-manager install is not guessable).
 */
function packageBins(pkg, bin) {
  const relative = ["node_modules", ...pkg.split("/"), "bin", bin];
  const names = isWindows ? [`${bin}.exe`] : [bin];
  const roots = isWindows
    ? [join(process.env["APPDATA"] ?? "", "npm")]
    : ["/usr/local/lib", "/usr/lib", join(home, ".npm-global", "lib"), join(home, ".local", "lib")];
  return roots.flatMap((root) => names.map((name) => join(root, ...relative.slice(0, -1), name)));
}

const firstExisting = (paths) => paths.find((p) => p && existsSync(p));
const OLD = firstExisting([
  process.env["OC2_OLD_BIN"],
  ...packageBins("@opencode-ai/cli", "opencode2"),
]);
const NEW = firstExisting([
  process.env["OC2_NEW_BIN"],
  ...packageBins("@opencode/cli", "opencode"),
]);
const PORT = 18333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readRegistration = () => {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return undefined;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(fn, label, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const failures = [];
function check(label, ok, detail) {
  if (!ok) failures.push(label);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `\n        ${detail}` : ""}`);
}

let oldChild;
let newChild;

try {
  console.log(`isolated state: ${dir}\nport: ${PORT}\n`);

  oldChild = spawn(OLD, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(PORT)], {
    shell: true,
    stdio: "ignore",
    windowsHide: true,
  });
  const before = await waitFor(() => {
    const reg = readRegistration();
    return reg?.url?.includes(String(PORT)) ? reg : undefined;
  }, "the pre-GA daemon to register");
  check(
    "pre-GA daemon registers",
    before !== undefined,
    `version=${before.version} pid=${before.pid}`,
  );

  // The 2.0.6 client refuses a pre-GA daemon (it answers /api/health, not
  // /api/info), so discovery finds nothing until the restart replaces it.
  const beforeDiscovery = await Service.discover({ file: stateFile });
  check(
    "the GA client cannot adopt the pre-GA daemon",
    beforeDiscovery === undefined,
    "discovery returns undefined, which is why the old build kept serving",
  );

  await Service.stop({ file: stateFile });
  await waitFor(() => (alive(before.pid) ? undefined : true), "the old daemon to exit");
  check(
    "Service.stop() ends the registered daemon",
    !alive(before.pid),
    `pid ${before.pid} exited`,
  );

  // The watchdog's precondition: once the daemon is gone, EVERY probe route
  // stops answering, so "no answer twice in a row" really does mean "stopped".
  const stillAnswers = async (path) =>
    await fetch(new URL(path, before.url), { signal: AbortSignal.timeout(3000) })
      .then(() => "answered")
      .catch(() => "no answer");
  const infoProbe = await stillAnswers("/api/info");
  const statusProbe = await stillAnswers("/api/status");
  const healthProbe = await stillAnswers("/api/health");
  check(
    "a stopped daemon stops answering on every route",
    infoProbe === "no answer" && statusProbe === "no answer" && healthProbe === "no answer",
    `/api/info ${infoProbe}, /api/status ${statusProbe}, /api/health ${healthProbe}`,
  );

  newChild = spawn(NEW, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(PORT)], {
    stdio: "ignore",
    windowsHide: true,
  });
  const after = await waitFor(() => {
    const reg = readRegistration();
    return reg?.url?.includes(String(PORT)) && reg.pid !== before.pid ? reg : undefined;
  }, "the released daemon to register");
  check("the released binary takes the port", after !== undefined, `pid=${after.pid}`);
  check(
    "the registration reports the NEW version",
    after.version !== before.version,
    `${before.version} -> ${after.version}`,
  );

  const endpoint = await Service.discover({ file: stateFile });
  check(
    "Service.discover() adopts the restarted daemon",
    endpoint !== undefined,
    endpoint?.url ?? "undefined",
  );
} catch (error) {
  check("probe ran to completion", false, error instanceof Error ? error.message : String(error));
} finally {
  try {
    oldChild?.kill();
  } catch {
    /* already gone */
  }
  try {
    newChild?.kill();
  } catch {
    /* already gone */
  }
  const reg = readRegistration();
  if (reg?.pid) {
    try {
      process.kill(reg.pid);
    } catch {
      /* already gone */
    }
  }
  await Service.stop({ file: stateFile }).catch(() => undefined);
  console.log(`\n(cleaned up; temp state left in ${dir})`);
}

console.log(
  failures.length === 0 ? "\nRESTART PROBE: all PASS" : `\nRESTART PROBE: ${failures.length} FAIL`,
);
process.exit(failures.length === 0 ? 0 : 1);
