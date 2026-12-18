/**
 * Live probe: does the start-at-login item actually start the companion?
 *
 * Unit tests cover the payload schema, the argv builder, the state machine and
 * the boot-time resolution; this proves the parts they cannot — that the copied
 * boot bundle, run exactly as the OS login entry runs it, launches a serving
 * host, stays a silent no-op when disabled, recovers from a rotated install, and
 * falls back when the preferred install dies on startup.
 *
 * It never touches the user's real login item: payloads live in a temp dir and
 * the registry round-trip uses a probe-only value name.
 *
 * Every step gets its OWN port. Sharing one made earlier failures confusing: a
 * host that loses the bind race *adopts* the winner instead of exiting, so two
 * hosts can answer health on one port and the marker only reaches one of them.
 *
 *   node scripts/autostart-probe.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PORTS = {
  disabled: 12_501,
  enabled: 12_502,
  recovered: 12_503,
  shim: 12_504,
  fallback: 12_505,
  duplicate: 12_506,
};
const PROBE_VALUE = "OpenCode2AutostartProbe";
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const USER = "opencode";
const PASS = "probe-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const root = path.resolve(import.meta.dirname ?? ".", "..");
const hostBundle = path.join(root, "dist", "companion.js");
const bootBundle = path.join(root, "dist", "companionBoot.js");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-autostart-probe-"));
process.on("exit", () => {
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
});

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

function payloadDir(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  // The login entry runs the *copied* bundle from the payload dir, so that is
  // the only faithful way to exercise it (`__dirname` must be the payload dir).
  fs.copyFileSync(bootBundle, path.join(dir, "companion-boot.js"));
  return dir;
}

function writePayload(dir, { enabled, script, extensionsRoot, nodePath, extensionRoot, port }) {
  const payload = {
    schema: 1,
    enabled,
    updatedBy: "extension",
    updatedAt: Date.now(),
    script,
    program: process.execPath,
    args: [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--user",
      USER,
      "--pass",
      PASS,
      "--settings",
      path.join(dir, "settings.json"),
      "--autostart-dir",
      dir,
    ],
    extensionRoot,
    nodePath,
    extensionsRoot,
  };
  fs.writeFileSync(path.join(dir, "companion.args.json"), JSON.stringify(payload, null, 2), "utf8");
}

function runBoot(dir) {
  execFileSync(process.execPath, [path.join(dir, "companion-boot.js")], {
    stdio: "ignore",
    windowsHide: true,
  });
}

function attempt(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "last-attempt.json"), "utf8"));
  } catch {
    return undefined;
  }
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/opencode2/health`, {
      headers: { Authorization: AUTH },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

async function waitForHealth(port, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    const body = await health(port);
    if (body) return body;
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

async function stopHost(dir, port) {
  fs.writeFileSync(path.join(dir, "companion.stop"), "stop", "utf8");
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await health(port))) return true;
  }
  try {
    const runtime = JSON.parse(fs.readFileSync(path.join(dir, "companion.json"), "utf8"));
    console.error(`[probe] stop failed; ${dir}/companion.json says pid ${runtime?.pid}`);
  } catch {
    console.error(`[probe] stop failed; no runtime file in ${dir}`);
  }
  return false;
}

/** Stop a host by pid, using the runtime file it wrote in `dir`. */
function killByRuntime(dir) {
  try {
    const runtime = JSON.parse(fs.readFileSync(path.join(dir, "companion.json"), "utf8"));
    const pid = Number(runtime?.pid);
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid);
      console.log(`[probe] stopped host pid ${pid}`);
    }
  } catch (error) {
    fail(`could not stop the host in ${dir}: ${error.message}`);
  }
}

/** Kill every host this probe started, even if a step failed mid-way. */
function cleanupStrays() {
  const visit = (dir) => {
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(dir, "companion.json"), "utf8"));
      const pid = Number(runtime?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return;
      try {
        process.kill(pid, 0);
        process.kill(pid);
        console.error(`[probe] cleaned up stray host pid ${pid}`);
      } catch {
        /* already gone */
      }
    } catch {
      /* no runtime file */
    }
  };
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name);
    visit(dir);
    // The boot bundle resolves nested extension-like dirs too.
    for (const inner of fs.readdirSync(dir, { withFileTypes: true })) {
      if (inner.isDirectory()) visit(path.join(dir, inner.name));
    }
  }
}
process.on("exit", cleanupStrays);

for (const required of [hostBundle, bootBundle]) {
  if (!fs.existsSync(required)) {
    fail(`${required} missing — run 'npm run build' first`);
    process.exit(1);
  }
}

console.log(`[probe] work dir: ${base}`);

// 1) Disabled must be a silent no-op that records why — never a started host.
{
  const port = PORTS.disabled;
  const dir = payloadDir("disabled");
  writePayload(dir, {
    enabled: false,
    port,
    script: hostBundle,
    extensionsRoot: path.join(root, ".."),
    nodePath: path.join(root, "node_modules"),
    extensionRoot: root,
  });
  runBoot(dir);
  if (await health(port)) {
    fail("a disabled payload still started a host");
  } else if (attempt(dir)?.reason !== "disabled") {
    fail(`disabled payload logged ${JSON.stringify(attempt(dir))}, expected reason=disabled`);
  } else {
    console.log("[probe] disabled payload: no-op + reason recorded");
  }
}

// 2) Enabled must actually serve, exactly as the login item would run it.
{
  const port = PORTS.enabled;
  const dir = payloadDir("enabled");
  writePayload(dir, {
    enabled: true,
    port,
    script: hostBundle,
    extensionsRoot: path.join(root, ".."),
    nodePath: path.join(root, "node_modules"),
    extensionRoot: root,
  });
  runBoot(dir);
  const body = await waitForHealth(port);
  if (!body) {
    fail(`enabled payload never served: ${JSON.stringify(attempt(dir))}`);
  } else {
    console.log(`[probe] enabled payload served: pid=${body.pid} bind=${body.bind}`);
    if (!attempt(dir)?.ok) fail(`last attempt not recorded as ok: ${JSON.stringify(attempt(dir))}`);
    if (!(await stopHost(dir, port))) fail("booted host did not stop via companion.stop marker");
    else console.log("[probe] booted host stopped cleanly via marker file");
  }
}

// 3) A payload pointing at a deleted install must recover the newest one — this
//    is what keeps the phone working after an extension update while VS Code
//    was closed (the version-stamped install dir is gone by then).
{
  const port = PORTS.recovered;
  const dir = payloadDir("recovered");
  const extRoot = path.join(base, "extensions");
  const fresh = path.join(extRoot, "Mrakulis.opencode2-9.9.9");
  fs.mkdirSync(path.join(fresh, "dist"), { recursive: true });
  fs.copyFileSync(hostBundle, path.join(fresh, "dist", "companion.js"));
  try {
    fs.symlinkSync(path.join(root, "node_modules"), path.join(fresh, "node_modules"), "junction");
  } catch (error) {
    fail(`could not create the node_modules junction: ${error.message}`);
  }
  writePayload(dir, {
    enabled: true,
    port,
    script: path.join(extRoot, "Mrakulis.opencode2-0.0.1", "dist", "companion.js"),
    extensionsRoot: extRoot,
    nodePath: path.join(extRoot, "Mrakulis.opencode2-0.0.1", "node_modules"),
    extensionRoot: path.join(extRoot, "Mrakulis.opencode2-0.0.1"),
  });
  runBoot(dir);
  const body = await waitForHealth(port);
  if (!body) {
    fail(`stale payload did not recover the newest install: ${JSON.stringify(attempt(dir))}`);
  } else if ((attempt(dir)?.detail ?? "") !== "recovered new install") {
    fail(`recovery not reported: ${JSON.stringify(attempt(dir))}`);
  } else if (!(await stopHost(dir, port))) {
    fail("recovered host did not stop via the marker");
  } else {
    console.log(`[probe] stale payload recovered the newest install (pid=${body.pid})`);
  }
}

// 4) Registry round-trip under a probe-only value name (never the real one), so
//    the mechanism itself — HKCU writable, reg.exe quoting, cleanup — is proven.
if (process.platform === "win32") {
  const data = `wscript.exe //B //Nologo "${path.join(base, "disabled", "companion-boot.js")}"`;
  try {
    execFileSync("reg.exe", ["add", RUN_KEY, "/v", PROBE_VALUE, "/t", "REG_SZ", "/d", data, "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const found = execFileSync("reg.exe", ["query", RUN_KEY, "/v", PROBE_VALUE], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (!found.includes(PROBE_VALUE)) fail("probe value not readable back from HKCU");
    else console.log("[probe] windows Run value round-tripped under a probe-only name");
  } catch (error) {
    fail(`registry round-trip failed: ${error.message}`);
  } finally {
    try {
      execFileSync("reg.exe", ["delete", RUN_KEY, "/v", PROBE_VALUE, "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      /* already gone */
    }
  }
  try {
    execFileSync("reg.exe", ["query", RUN_KEY, "/v", PROBE_VALUE], {
      stdio: "ignore",
      windowsHide: true,
    });
    fail("probe value still present after delete");
  } catch {
    console.log("[probe] probe value cleaned up");
  }
} else {
  console.log("[probe] skipping the registry round-trip (not Windows)");
}

// 5) The Windows login layer itself: render the shim with the extension's own
//    renderer, then run it the way Windows does at logon (`wscript //B`). This
//    is the link that silently did nothing when the entry named the .js.
if (process.platform === "win32") {
  const port = PORTS.shim;
  const dir = payloadDir("shim");
  writePayload(dir, {
    enabled: true,
    port,
    script: hostBundle,
    extensionsRoot: path.join(root, ".."),
    nodePath: path.join(root, "node_modules"),
    extensionRoot: root,
  });
  const bootPath = path.join(dir, "companion-boot.js");
  const renderer = path.join(dir, "render-shim.ts");
  fs.writeFileSync(
    renderer,
    [
      `import { renderWindowsShim } from ${JSON.stringify(path.join(root, "src", "companionAutostart.ts").replace(/\\/g, "/"))};`,
      `process.stdout.write(renderWindowsShim({`,
      `  program: ${JSON.stringify(process.execPath)},`,
      `  boot: ${JSON.stringify(bootPath)},`,
      `  entryRef: "",`,
      `  nodePath: ${JSON.stringify(path.join(root, "node_modules"))},`,
      `  dir: ${JSON.stringify(dir)},`,
      `}));`,
      "",
    ].join("\n"),
    "utf8",
  );
  const rendered = execFileSync(process.execPath, ["--import", "tsx", renderer], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (!rendered.includes("companion-boot.js")) {
    fail(`could not render the Windows shim: ${JSON.stringify(rendered.slice(0, 200))}`);
  } else {
    fs.writeFileSync(path.join(dir, "companion-boot.vbs"), rendered, "utf8");
    execFileSync("wscript.exe", ["//B", "//Nologo", path.join(dir, "companion-boot.vbs")], {
      stdio: "ignore",
      windowsHide: true,
    });
    const body = await waitForHealth(port);
    if (!body) {
      fail(`the Windows shim did not start the host: ${JSON.stringify(attempt(dir))}`);
    } else {
      // Only the start is asserted here: the shim's job is to launch the bundle
      // without a console window, and the marker-based stop is already asserted
      // by the steps that boot the bundle directly. Free the host by pid.
      console.log(`[probe] wscript shim started the host (pid=${body.pid})`);
      killByRuntime(dir);
    }
  }
} else {
  console.log("[probe] skipping the Windows shim step (not Windows)");
}

// 6) A preferred install that dies immediately must be reported as a failure AND
//    fall back to the other install — the "host dies at module load" case that
//    used to record ok:true and leave the tray empty with no explanation.
{
  const port = PORTS.fallback;
  const dir = payloadDir("fallback");
  const extRoot = path.join(base, "fallback-ext");
  const broken = path.join(extRoot, "Mrakulis.opencode2-9.9.8");
  const working = path.join(extRoot, "Mrakulis.opencode2-9.9.7");
  for (const [target, script] of [
    [broken, "process.exit(1);\n"],
    [working, `require(${JSON.stringify(hostBundle)});\n`],
  ]) {
    fs.mkdirSync(path.join(target, "dist"), { recursive: true });
    fs.writeFileSync(path.join(target, "dist", "companion.js"), script, "utf8");
    try {
      fs.symlinkSync(
        path.join(root, "node_modules"),
        path.join(target, "node_modules"),
        "junction",
      );
    } catch {
      /* reusing an existing junction is fine */
    }
  }
  // Newest *bundle* mtime, so the broken build is preferred and tried first.
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(broken, "dist", "companion.js"), future, future);
  writePayload(dir, {
    enabled: true,
    port,
    script: path.join(working, "dist", "companion.js"),
    extensionsRoot: extRoot,
    nodePath: path.join(working, "node_modules"),
    extensionRoot: working,
  });
  runBoot(dir);
  const body = await waitForHealth(port);
  if (!body) {
    fail(`fallback after an immediate exit did not start: ${JSON.stringify(attempt(dir))}`);
  } else if (!/fell back to the recorded install/.test(attempt(dir)?.detail ?? "")) {
    fail(`fallback not reported: ${JSON.stringify(attempt(dir))}`);
  } else if (!(await stopHost(dir, port))) {
    fail("fallback host did not stop via the marker");
  } else {
    console.log(`[probe] a dead candidate fell back to the other install (pid=${body.pid})`);
  }
}

// 7) A login launch while a companion already answers must start NOTHING. This
//    is the duplicate that showed up as a second tray icon and a second
//    "companion host ready" in the host log (measured 2026-11-03: 43 extras
//    over 73 launches, bursts of up to six).
{
  const port = PORTS.duplicate;
  const dir = payloadDir("duplicate");
  writePayload(dir, {
    enabled: true,
    port,
    script: hostBundle,
    extensionsRoot: path.join(root, ".."),
    nodePath: path.join(root, "node_modules"),
    extensionRoot: root,
  });

  // A standing host, started exactly as the extension starts one.
  const host = spawn(
    process.execPath,
    [
      hostBundle,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--user",
      USER,
      "--pass",
      PASS,
      "--settings",
      path.join(dir, "settings.json"),
      "--autostart-dir",
      dir,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        OC2_EXTENSION_ROOT: root,
        NODE_PATH: path.join(root, "node_modules"),
      },
    },
  );
  host.unref();

  const standing = await waitForHealth(port);
  if (!standing) {
    fail("duplicate check: the standing host never served");
  } else {
    runBoot(dir);
    const outcome = attempt(dir);
    if (!outcome?.ok) {
      fail(`a login launch beside a live companion recorded ${JSON.stringify(outcome)}`);
    } else if (outcome.detail !== "already running; no duplicate started") {
      fail(`duplicate launch recorded "${outcome.detail}", expected the "already running" note`);
    } else {
      // Give a wrong implementation time to bind its duplicate before counting.
      await new Promise((r) => setTimeout(r, 3_000));
      let log = "";
      try {
        log = fs.readFileSync(path.join(dir, "companion.log"), "utf8");
      } catch {}
      const ready = log.split("\n").filter((line) => line.includes("companion host ready")).length;
      if (ready !== 1) {
        fail(`the login launch started a duplicate host (${ready} hosts logged "ready")`);
      } else {
        console.log("[probe] login launch beside a live companion started nothing");
      }
    }
    if (!(await stopHost(dir, port))) fail("duplicate check: the standing host did not stop");
  }
}

if (!process.exitCode)
  console.log("PASS: start-at-login item launches, gates, recovers and falls back");
