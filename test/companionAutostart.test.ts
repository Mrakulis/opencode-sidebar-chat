import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  AUTOSTART_DESKTOP_FILE,
  AUTOSTART_LAUNCH_AGENT_LABEL,
  AUTOSTART_SCHEMA,
  autostartActions,
  autostartDir,
  autostartEntryRef,
  autostartPaths,
  autostartStatus,
  autostartSupport,
  buildHostArgs,
  createRegistration,
  decodePayload,
  describeAutostart,
  encodePayload,
  planAutostart,
  readAutostartAttempt,
  readPayload,
  removeAutostartArtifacts,
  renderDesktopEntry,
  renderLaunchAgent,
  renderWindowsShim,
  HOST_PASSWORD_ENV,
  hostEnv,
  resolveAutostartIntent,
  resolveBootCandidates,
  resolveBootLaunch,
  setPayloadEnabled,
  writeAutostartAttempt,
  writePayload,
  type AutostartEnv,
  type AutostartLaunch,
  type AutostartPayload,
} from "../src/companionAutostart";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-autostart-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const WIN: AutostartEnv = {
  platform: "win32",
  home: "C:\\Users\\tester",
  flatpak: false,
  remote: false,
};

function payload(overrides: Partial<AutostartPayload> = {}): AutostartPayload {
  return {
    schema: AUTOSTART_SCHEMA,
    enabled: true,
    updatedBy: "extension",
    updatedAt: 1_000,
    script: "/ext/opencode2-0.6.78/dist/companion.js",
    program: "/ext/electron",
    args: ["--host", "127.0.0.1"],
    extensionRoot: "/ext/opencode2-0.6.78",
    nodePath: "/ext/opencode2-0.6.78/node_modules",
    extensionsRoot: "/ext",
    ...overrides,
  };
}

const launch: AutostartLaunch = {
  program: "C:\\VSCode\\Code.exe",
  boot: "C:\\Users\\tester\\.opencode2\\autostart\\companion-boot.js",
  entryRef: "C:\\Users\\tester\\.opencode2\\autostart\\companion-boot.vbs",
  nodePath: "C:\\Users\\tester\\.vscode\\extensions\\x.opencode2\\node_modules",
  dir: "C:\\Users\\tester\\.opencode2\\autostart",
};

describe("autostart payload", () => {
  it("round-trips through encode/decode", () => {
    const decoded = decodePayload(encodePayload(payload()));
    assert.deepEqual(decoded, payload());
  });

  it("ignores unknown fields (forward compatibility)", () => {
    const raw = JSON.stringify({ ...payload(), futureField: true });
    const decoded = decodePayload(raw);
    assert.equal(decoded?.enabled, true);
    assert.equal((decoded as unknown as Record<string, unknown>).futureField, undefined);
  });

  it("rejects an unknown schema", () => {
    assert.equal(decodePayload(JSON.stringify({ ...payload(), schema: 99 })), undefined);
  });

  it("rejects malformed payloads instead of half-trusting them", () => {
    assert.equal(decodePayload("not json"), undefined);
    assert.equal(decodePayload("[]"), undefined);
    assert.equal(decodePayload(JSON.stringify({ ...payload(), script: "" })), undefined);
    assert.equal(decodePayload(JSON.stringify({ ...payload(), enabled: "yes" })), undefined);
  });

  it("writes, reads and flips the enabled flag on disk", () => {
    const dir = tmpDir();
    writePayload(dir, payload());
    assert.equal(readPayload(dir)?.enabled, true);
    const next = setPayloadEnabled(dir, false, "tray", 5_000);
    assert.equal(next?.enabled, false);
    assert.equal(next?.updatedBy, "tray");
    assert.equal(next?.updatedAt, 5_000);
    assert.equal(readPayload(dir)?.enabled, false);
    // A flip can never lose the launch config it reuses on the next enable.
    assert.deepEqual(readPayload(dir)?.args, payload().args);
  });

  it("removes every artifact on request", () => {
    const dir = tmpDir();
    writePayload(dir, payload());
    writeAutostartAttempt(dir, { ok: false, reason: "bundle-missing" });
    assert.equal(fs.existsSync(autostartPaths(dir).args), true);
    removeAutostartArtifacts(dir);
    assert.equal(fs.existsSync(dir), false);
  });

  it("reads back the last launch attempt", () => {
    const dir = tmpDir();
    writeAutostartAttempt(dir, { ok: false, reason: "spawn-failed", detail: "boom" });
    const attempt = readAutostartAttempt(dir);
    assert.equal(attempt?.ok, false);
    assert.equal(attempt?.reason, "spawn-failed");
    assert.equal(attempt?.detail, "boom");
    assert.ok((attempt?.at ?? 0) > 0);
    assert.equal(readAutostartAttempt(tmpDir()), undefined);
  });
});

describe("host launch argv", () => {
  const cfg = {
    enabled: true,
    hostname: "0.0.0.0",
    port: 12421,
    username: "opencode",
    password: "secret",
    cors: ["http://localhost:5173"],
  };

  it("carries the bind config, the payload dir and the CLI", () => {
    const args = buildHostArgs(
      cfg,
      { program: "opencode.cmd", prefixArgs: ["/c", "x"] },
      "/state/settings.json",
      "/state/autostart",
    );
    assert.deepEqual(args, [
      "--host",
      "0.0.0.0",
      "--port",
      "12421",
      "--user",
      "opencode",
      "--settings",
      "/state/settings.json",
      "--autostart-dir",
      "/state/autostart",
      "--cors",
      "http://localhost:5173",
      "--cli-program",
      "opencode.cmd",
      "--cli-prefix",
      "/c",
      "--cli-prefix",
      "x",
    ]);
  });

  it("never puts the password on the command line", () => {
    // `ps`/`/proc/<pid>/cmdline` expose argv to every local user, and the
    // companion password is the only gate in front of the file routes.
    const args = buildHostArgs(cfg, undefined, "/s.json", "/d");
    assert.equal(args.includes("--pass"), false);
    assert.equal(args.includes("secret"), false);
  });

  it("hand-carries the password in the environment instead", () => {
    assert.deepEqual(hostEnv(cfg), { [HOST_PASSWORD_ENV]: "secret" });
    assert.deepEqual(hostEnv({ ...cfg, password: "" }), {});
  });

  it("keeps the environment in the login payload round trip", () => {
    const payload: AutostartPayload = {
      schema: AUTOSTART_SCHEMA,
      enabled: true,
      updatedBy: "extension",
      updatedAt: 1,
      script: "/dist/companion.js",
      program: "/node",
      args: buildHostArgs(cfg, undefined, "/s.json", "/d"),
      env: hostEnv(cfg),
      extensionRoot: "/ext",
      nodePath: "/ext/node_modules",
      extensionsRoot: "/exts",
    };
    const decoded = decodePayload(encodePayload(payload));
    assert.deepEqual(decoded?.env, { [HOST_PASSWORD_ENV]: "secret" });
    assert.equal(decoded?.args.includes("secret"), false);
  });

  it("omits CORS and CLI when there are none", () => {
    const args = buildHostArgs({ ...cfg, cors: [] }, undefined, "/s.json", "/d");
    assert.equal(args.includes("--cors"), false);
    assert.equal(args.includes("--cli-program"), false);
  });

  it("carries --tunnel only when the public tunnel is enabled", () => {
    // This one argv is shared by the live spawn (`CompanionHostSupervisor`), the
    // extension-update replacement, and the start-at-login payload
    // (`AutostartManager.writeArtifacts`), so asserting it here covers all three.
    assert.equal(
      buildHostArgs({ ...cfg, tunnel: true }, undefined, "/s.json", "/d").includes("--tunnel"),
      true,
    );
    assert.equal(
      buildHostArgs({ ...cfg, tunnel: false }, undefined, "/s.json", "/d").includes("--tunnel"),
      false,
    );
    assert.equal(buildHostArgs({ ...cfg }, undefined, "/s.json", "/d").includes("--tunnel"), false);
  });
});

describe("boot-time resolution", () => {
  /** Fake probe: `files` maps path -> mtime; everything else is missing. */
  const probe = (files: Record<string, number>, newest?: string) => ({
    exists: (p: string) => p in files,
    mtime: (p: string) => files[p] ?? 0,
    newestExtensionDir: () => newest,
  });

  it("uses the recorded install when it is still there", () => {
    const recorded = payload();
    const resolved = resolveBootLaunch(recorded, probe({ [recorded.script]: 1_000 }));
    assert.equal(resolved?.recovered, false);
    assert.equal(resolved?.script, recorded.script);
  });

  it("prefers a newer install — an update can land while VS Code is closed", () => {
    const recorded = payload();
    const fresh = "/ext/opencode2-0.6.99";
    const freshScript = path.join(fresh, "dist", "companion.js");
    const candidates = resolveBootCandidates(
      recorded,
      probe({ [recorded.script]: 1_000, [freshScript]: 2_000 }, fresh),
    );
    assert.equal(candidates[0]?.script, freshScript);
    assert.equal(candidates[0]?.recovered, true);
    // The recorded one stays as a fallback rather than disappearing.
    assert.equal(candidates[1]?.script, recorded.script);
  });

  it("keeps the recorded install first when it is the newer one", () => {
    const recorded = payload();
    const fresh = "/ext/opencode2-0.6.50";
    const freshScript = path.join(fresh, "dist", "companion.js");
    const candidates = resolveBootCandidates(
      recorded,
      probe({ [recorded.script]: 9_000, [freshScript]: 1_000 }, fresh),
    );
    assert.equal(candidates[0]?.script, recorded.script);
    assert.equal(candidates[1]?.script, freshScript);
  });

  it("recovers the newest install when an update removed the recorded one", () => {
    const recorded = payload();
    const fresh = "/ext/opencode2-0.6.99";
    const freshScript = path.join(fresh, "dist", "companion.js");
    const resolved = resolveBootLaunch(recorded, probe({ [freshScript]: 1_000 }, fresh));
    assert.equal(resolved?.recovered, true);
    // All three move together or the tray icon / systray lookup breaks.
    assert.equal(resolved?.script, freshScript);
    assert.equal(resolved?.extensionRoot, fresh);
    assert.equal(resolved?.nodePath, path.join(fresh, "node_modules"));
  });

  it("returns nothing when no install can be launched (fails safe)", () => {
    assert.equal(resolveBootLaunch(payload(), probe({})), undefined);
    assert.deepEqual(resolveBootCandidates(payload(), probe({}, "/ext/other")), []);
  });
});

describe("platform registration", () => {
  it("gates remote windows and Flatpak sandboxes with a plain reason", () => {
    assert.equal(autostartSupport(WIN).supported, true);
    assert.equal(autostartSupport({ ...WIN, platform: "darwin" }).supported, true);
    const remote = autostartSupport({ ...WIN, remote: true });
    assert.equal(remote.supported, false);
    assert.match(remote.reason ?? "", /remote machine/);
    const flatpak = autostartSupport({ ...WIN, platform: "linux", flatpak: true });
    assert.equal(flatpak.supported, false);
    assert.match(flatpak.reason ?? "", /Flatpak/);
  });

  it("registers and unregisters a per-user Windows Run value", () => {
    const calls: string[][] = [];
    const run = (_program: string, args: string[]): { ok: boolean; stdout: string } => {
      calls.push(args);
      return { ok: true, stdout: "OpenCode2Companion  REG_SZ  wscript.exe" };
    };
    const reg = createRegistration(WIN, run, { winRunValue: "OpenCode2Probe" });
    assert.match(reg.read() ?? "", /OpenCode2Companion/);
    calls.length = 0;
    reg.enable(launch);
    assert.deepEqual(calls[0], [
      "add",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "/v",
      "OpenCode2Probe",
      "/t",
      "REG_SZ",
      "/d",
      `wscript.exe //B //Nologo "${launch.entryRef}"`,
      "/f",
    ]);
    calls.length = 0;
    reg.disable();
    assert.deepEqual(calls[0], [
      "delete",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "/v",
      "OpenCode2Probe",
      "/f",
    ]);
  });

  it("reports an absent entry as undefined", () => {
    const reg = createRegistration(WIN, () => ({ ok: false, stdout: "" }));
    assert.equal(reg.read(), undefined);
  });

  it("names the shim on Windows and the boot bundle elsewhere", () => {
    // Regression guard: a login item that named the .js was launched by
    // `wscript` and silently did nothing at every logon.
    const paths = autostartPaths("/home/tester/.opencode2/autostart");
    assert.equal(autostartEntryRef({ platform: "win32" }, paths), paths.vbs);
    assert.match(autostartEntryRef({ platform: "win32" }, paths), /\.vbs$/);
    assert.equal(autostartEntryRef({ platform: "linux" }, paths), paths.boot);
    assert.equal(autostartEntryRef({ platform: "darwin" }, paths), paths.boot);

    const calls: string[][] = [];
    const reg = createRegistration(WIN, (_p, args) => {
      calls.push(args);
      return { ok: true, stdout: "" };
    });
    reg.enable(launch);
    const first = calls[0] ?? [];
    const data = first[first.indexOf("/d") + 1] ?? "";
    assert.match(data, /companion-boot\.vbs"$/);
    assert.doesNotMatch(data, /\.js/);
  });

  it("writes and removes a macOS LaunchAgent", () => {
    const home = tmpDir();
    const reg = createRegistration({ ...WIN, platform: "darwin", home });
    assert.equal(reg.read(), undefined);
    reg.enable(launch);
    assert.match(reg.read() ?? "", /RunAtLoad/);
    reg.disable();
    assert.equal(reg.read(), undefined);
  });

  it("writes and removes a Linux autostart entry", () => {
    const home = tmpDir();
    const reg = createRegistration({ ...WIN, platform: "linux", home });
    reg.enable(launch);
    assert.ok(fs.existsSync(path.join(home, ".config", "autostart", AUTOSTART_DESKTOP_FILE)));
    assert.match(reg.read() ?? "", /Terminal=false/);
    reg.disable();
    assert.equal(reg.read(), undefined);
  });

  it("keeps the login item profile-independent", () => {
    assert.equal(
      autostartDir("/home/tester"),
      path.join("/home/tester", ".opencode2", "autostart"),
    );
  });
});

describe("generated launch files", () => {
  it("renders a window-less Windows shim with the required env", () => {
    const shim = renderWindowsShim(launch);
    // Hidden window style (0) + do not wait (False) = no console flash at login.
    const runLine = shim.split("\r\n").find((line) => line.startsWith("shell.Run")) ?? "";
    assert.match(runLine, /Code\.exe"" ""C:.*companion-boot\.js""", 0, False$/);
    assert.match(shim, /ELECTRON_RUN_AS_NODE/);
    assert.match(shim, /NODE_PATH/);
    // A deleted bundle must be a silent no-op, never an error dialog.
    assert.match(shim, /If Not fso\.FileExists\(.*\) Then WScript\.Quit 0/);
  });

  it("renders a macOS LaunchAgent that does not fight a deliberate quit", () => {
    const plist = renderLaunchAgent(launch);
    assert.match(plist, new RegExp(`<string>${AUTOSTART_LAUNCH_AGENT_LABEL}</string>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<false\/>/);
    assert.match(plist, /<key>NODE_PATH<\/key>/);
  });

  it("renders a Linux entry with the env it cannot otherwise set", () => {
    const desktop = renderDesktopEntry(launch);
    assert.match(desktop, /^Exec=\/usr\/bin\/env ELECTRON_RUN_AS_NODE=1 NODE_PATH=/m);
    assert.match(desktop, /Terminal=false/);
    assert.match(desktop, /Hidden=false/);
  });
});

describe("effective state", () => {
  const support = { supported: true };

  it("reports on / off / broken / unavailable", () => {
    assert.equal(
      autostartStatus({ support, installed: true, wanted: true, registered: true }).state,
      "on",
    );
    assert.equal(
      autostartStatus({ support, installed: true, wanted: false, registered: false }).state,
      "off",
    );
    // Wanted but no entry: a fault, not a quiet "off".
    assert.equal(
      autostartStatus({ support, installed: true, wanted: true, registered: false }).state,
      "broken",
    );
    const unavailable = autostartStatus({
      support: { supported: false, reason: "remote" },
      installed: false,
      wanted: true,
      registered: false,
    });
    assert.equal(unavailable.state, "unavailable");
    assert.equal(unavailable.reason, "remote");
  });

  it("treats a recorded 'disabled' attempt as normal, not a fault", () => {
    const status = autostartStatus({
      support,
      installed: true,
      wanted: true,
      registered: true,
      lastAttempt: { at: 1, ok: false, reason: "disabled" },
    });
    assert.equal(status.state, "on");
  });

  it("surfaces a failed launch in plain language", () => {
    const status = autostartStatus({
      support,
      installed: true,
      wanted: true,
      registered: true,
      lastAttempt: { at: 1, ok: false, reason: "bundle-missing" },
    });
    assert.equal(status.state, "broken");
    assert.match(describeAutostart(status), /Was set to start at login/);
    assert.match(describeAutostart(status), /could not be found/);
  });

  it("says why a login item cannot exist, instead of a checked box that means nothing", () => {
    const status = autostartStatus({
      support,
      installed: true,
      wanted: true,
      registered: true,
      blockedBy: "the companion server is switched off",
    });
    assert.equal(status.state, "off");
    assert.match(describeAutostart(status), /Off — the companion server is switched off/);
    // Which leaves one meaningful action: turn the companion (and the item) back on.
    assert.deepEqual(autostartActions(status), ["on", "remove"]);
  });

  it("offers only actions that mean something", () => {
    const facts = { support, installed: true, wanted: true, registered: true };
    assert.deepEqual(autostartActions(autostartStatus(facts)), ["off", "remove"]);
    assert.deepEqual(
      autostartActions(autostartStatus({ ...facts, wanted: false, registered: false })),
      ["on", "remove"],
    );
    assert.deepEqual(autostartActions(autostartStatus({ ...facts, registered: false })), [
      "retry",
      "remove",
    ]);
    // Nothing installed: "on" is the only meaningful offer.
    assert.deepEqual(
      autostartActions(autostartStatus({ ...facts, installed: false, wanted: false })),
      ["on"],
    );
    assert.deepEqual(
      autostartActions(
        autostartStatus({
          support: { supported: false },
          installed: false,
          wanted: true,
          registered: false,
        }),
      ),
      [],
    );
  });
});

describe("start-at-login dependencies", () => {
  it("wants the login item only when the detached companion will exist", () => {
    assert.deepEqual(resolveAutostartIntent(true, { companionOn: true, backgroundOn: true }), {
      wanted: true,
      clearSetting: false,
    });
  });

  it("clears the setting when the companion is switched off", () => {
    // The bug this exists for: "Quit (disable companion)" left the login item
    // registered, so the next logon started a companion the user had switched
    // off — and the next VS Code window then stopped it again.
    const resolved = resolveAutostartIntent(true, { companionOn: false, backgroundOn: false });
    assert.equal(resolved.wanted, false);
    assert.equal(resolved.clearSetting, true);
    assert.match(resolved.blockedBy ?? "", /companion server is switched off/);
  });

  it("clears the setting when background mode is off", () => {
    const resolved = resolveAutostartIntent(true, { companionOn: true, backgroundOn: false });
    assert.equal(resolved.wanted, false);
    assert.equal(resolved.clearSetting, true);
    assert.match(resolved.blockedBy ?? "", /background mode/);
  });

  it("keeps a switched-off login item switched off", () => {
    assert.deepEqual(resolveAutostartIntent(false, { companionOn: false, backgroundOn: false }), {
      wanted: false,
      clearSetting: false,
    });
  });
});

describe("reconciliation", () => {
  it("enables both the payload and the entry when the setting is on", () => {
    const plan = planAutostart(true, 0, undefined);
    assert.deepEqual(plan, {
      want: true,
      writePayload: true,
      registration: "enable",
      setting: undefined,
      adoptedFromTray: false,
    });
  });

  it("tears the entry down when the setting is off", () => {
    const plan = planAutostart(false, 0, { enabled: true, updatedBy: "extension", updatedAt: 10 });
    assert.equal(plan.want, false);
    assert.equal(plan.registration, "disable");
    assert.equal(plan.setting, undefined);
  });

  it("adopts a tray write newer than the last setting change", () => {
    // The tray cannot write VS Code settings, so it flips the payload; the
    // extension must mirror that into the checkbox instead of undoing it.
    const plan = planAutostart(true, 100, { enabled: false, updatedBy: "tray", updatedAt: 200 });
    assert.equal(plan.want, false);
    assert.equal(plan.setting, false);
    assert.equal(plan.adoptedFromTray, true);
    assert.equal(plan.registration, "disable");
  });

  it("honours the user's own toggle over an older tray write", () => {
    const plan = planAutostart(true, 300, { enabled: false, updatedBy: "tray", updatedAt: 200 });
    assert.equal(plan.want, true);
    assert.equal(plan.setting, undefined);
    assert.equal(plan.adoptedFromTray, false);
    assert.equal(plan.registration, "enable");
  });

  it("ignores an extension-authored payload", () => {
    const plan = planAutostart(true, 0, { enabled: false, updatedBy: "extension", updatedAt: 999 });
    assert.equal(plan.want, true);
    assert.equal(plan.setting, undefined);
  });
});
