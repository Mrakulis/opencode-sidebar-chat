import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chooseUpdateOrder,
  cliChannelUrl,
  cliInstallProgress,
  CLI_UPDATE_INTERVAL_MS,
  compareVersions,
  decideCliPresence,
  decideCliUpdate,
  fetchChannelRelease,
  installCommandsFor,
  isCurlInstallerBlocked,
  isNetworkFailure,
  MIN_CLI_VERSION,
  networkFailureMessage,
  npmInstallCommand,
  parseVersion,
  shouldCheckCliUpdate,
  stripAnsi,
  upgradeArgsFor,
} from "../src/cliUpdate";

describe("parseVersion", () => {
  it("reads the CLI's own output format", () => {
    assert.equal(parseVersion("opencode v2.0.1"), "2.0.1");
    assert.equal(parseVersion("opencode v2.0.4\n"), "2.0.4");
  });
  it("reads bare, prerelease and prefixed versions", () => {
    assert.equal(parseVersion("2.0.4"), "2.0.4");
    assert.equal(parseVersion("0.0.0-beta-19059"), "0.0.0-beta-19059");
    assert.equal(parseVersion("v1.18.31"), "1.18.31");
  });
  it("returns undefined when there is no version to read", () => {
    assert.equal(parseVersion(undefined), undefined);
    assert.equal(parseVersion(""), undefined);
    assert.equal(parseVersion("not installed"), undefined);
  });
});

describe("compareVersions", () => {
  it("orders releases numerically", () => {
    assert.equal(compareVersions("2.0.1", "2.0.4"), -1);
    assert.equal(compareVersions("2.0.4", "2.0.1"), 1);
    assert.equal(compareVersions("2.0.4", "2.0.4"), 0);
    assert.equal(compareVersions("2.10.0", "2.9.9"), 1);
  });
  it("sorts a prerelease below its release", () => {
    assert.equal(compareVersions("2.0.0-beta.1", "2.0.0"), -1);
    assert.equal(compareVersions("2.0.0", "2.0.0-beta.1"), 1);
  });
  it("orders prerelease identifiers per semver", () => {
    assert.equal(compareVersions("2.0.0-beta.1", "2.0.0-beta.2"), -1);
    assert.equal(compareVersions("2.0.0-beta.2", "2.0.0-beta.10"), -1);
    assert.equal(compareVersions("2.0.0-alpha", "2.0.0-beta"), -1);
  });
  it("treats the pre-GA beta line as older than GA", () => {
    assert.equal(compareVersions("0.0.0-beta-19059", "2.0.4"), -1);
  });
  it("treats an unparseable version as older than a real one", () => {
    assert.equal(compareVersions("garbage", "2.0.4"), -1);
    assert.equal(compareVersions("garbage", "also garbage"), 0);
  });
});

describe("decideCliUpdate", () => {
  it("reports an available update", () => {
    assert.deepEqual(decideCliUpdate({ installed: "opencode v2.0.1", latest: "2.0.4" }), {
      kind: "update-available",
      installed: "2.0.1",
      latest: "2.0.4",
    });
  });
  it("reports up to date, including a local build ahead of npm", () => {
    assert.equal(decideCliUpdate({ installed: "2.0.4", latest: "2.0.4" }).kind, "up-to-date");
    assert.equal(decideCliUpdate({ installed: "2.1.0", latest: "2.0.4" }).kind, "up-to-date");
  });
  it("flags the pre-GA beta line as out of date", () => {
    assert.equal(
      decideCliUpdate({ installed: "0.0.0-beta-19059", latest: "2.0.4" }).kind,
      "update-available",
    );
  });
  it("reports unknown rather than guessing", () => {
    assert.deepEqual(decideCliUpdate({ latest: "2.0.4" }), {
      kind: "unknown",
      reason: "no-installed",
    });
    assert.deepEqual(decideCliUpdate({ installed: "2.0.1" }), {
      kind: "unknown",
      reason: "no-latest",
    });
  });
});

describe("decideCliPresence", () => {
  it("requires the supported major", () => {
    assert.equal(MIN_CLI_VERSION, "2.0.0");
    assert.deepEqual(decideCliPresence(undefined), { kind: "missing" });
    assert.deepEqual(decideCliPresence("not installed"), { kind: "missing" });
    assert.deepEqual(decideCliPresence("opencode v1.18.31"), {
      kind: "unsupported",
      installed: "1.18.31",
    });
    assert.deepEqual(decideCliPresence("0.0.0-beta-19059"), {
      kind: "unsupported",
      installed: "0.0.0-beta-19059",
    });
    assert.deepEqual(decideCliPresence("opencode v2.0.1"), { kind: "ok", installed: "2.0.1" });
    assert.deepEqual(decideCliPresence("2.10.0"), { kind: "ok", installed: "2.10.0" });
  });
  it("treats the exact minimum as supported", () => {
    assert.equal(decideCliPresence("2.0.0").kind, "ok");
  });
});

describe("installCommandsFor", () => {
  it("pins the exact release for the npm fallback, as the CLI's own updater does", () => {
    assert.equal(npmInstallCommand("2.2.0"), "npm install -g --force @opencode/cli@2.2.0");
    assert.throws(() => npmInstallCommand("2.2.0; touch /tmp/x"), /invalid version/);
  });

  it("orders the managers we agreed on", () => {
    const plan = installCommandsFor("darwin", ["brew", "npm", "curl", "pnpm", "yarn", "bun"]);
    assert.deepEqual(
      plan.map((o) => o.manager),
      ["npm", "bun", "pnpm", "yarn", "brew", "curl"],
    );
  });
  it("uses the released package for every Node manager", () => {
    const plan = installCommandsFor("linux", ["npm", "bun", "pnpm", "yarn"]);
    assert.deepEqual(
      plan.map((o) => o.command),
      [
        "npm install -g @opencode/cli@latest",
        "bun install -g --trust @opencode/cli@latest",
        "pnpm add -g --allow-build=@opencode/cli @opencode/cli@latest",
        "yarn global add @opencode/cli@latest",
      ],
    );
  });
  it("never offers brew or curl on Windows, and adds WinGet when present", () => {
    const plan = installCommandsFor("win32", [
      "npm",
      "bun",
      "pnpm",
      "yarn",
      "winget",
      "brew",
      "curl",
    ]);
    assert.deepEqual(
      plan.map((o) => o.manager),
      ["npm", "bun", "pnpm", "yarn", "winget"],
    );
    // The install script is a POSIX bash script; WinGet is the Windows method.
    assert.equal(
      plan.some((o) => o.command.includes("curl")),
      false,
    );
    assert.match(
      plan.find((o) => o.manager === "winget")?.command ?? "",
      /winget install --id Anomaly\.OpenCode --exact/,
    );
  });
  it("offers Vite+ wherever it is installed, on either platform", () => {
    for (const platform of ["win32", "linux"] as const) {
      const plan = installCommandsFor(platform, ["vp"]);
      assert.deepEqual(plan, [
        { manager: "vp", label: "Vite+", command: "vp install -g @opencode/cli" },
      ]);
    }
  });
  it("skips managers that are not on PATH", () => {
    const plan = installCommandsFor("linux", ["npm"]);
    assert.deepEqual(
      plan.map((o) => o.manager),
      ["npm"],
    );
  });
});

describe("failure classification", () => {
  it("recognises the download failures that a different host fixes", () => {
    // The exact wording measured on Linux on 2026-10-27 through the CLI's own
    // installer, which fetches from registry.npmjs.org.
    assert.equal(
      isNetworkFailure(
        "exited with code 1: curl: (35) Recv failure: Connection reset by peer | The OpenCode installer failed",
      ),
      true,
    );
    assert.equal(
      isNetworkFailure("curl: (28) Operation timed out after 300001 milliseconds"),
      true,
    );
    assert.equal(isNetworkFailure("npm ERR! code ECONNRESET"), true);
    assert.equal(isNetworkFailure("getaddrinfo ENOTFOUND registry.npmjs.org"), true);
  });

  it("leaves the failures that are about the machine alone", () => {
    assert.equal(isNetworkFailure("exited with code 1: npm ERR! code EPERM"), false);
    assert.equal(isNetworkFailure("exited with code 1: no space left on device"), false);
    assert.equal(isNetworkFailure("could not detect the installation method"), false);
  });

  it("treats a curl-owned install on Windows needing Git Bash as repairable", () => {
    assert.equal(isCurlInstallerBlocked("Git Bash is required to update OpenCode"), true);
    assert.equal(isCurlInstallerBlocked("npm ERR! code EPERM"), false);
  });

  it("names the network as the cause without blaming one host", () => {
    const message = networkFailureMessage("curl: (35) Recv failure: Connection reset by peer");
    assert.match(message, /network or proxy problem/);
    assert.match(message, /Connection reset by peer/);
    // Both the channel lookup and the npm registry can be the failing host, so
    // the message must not claim which one.
    assert.ok(!message.includes("registry.npmjs.org"), message);
  });
});

describe("shouldCheckCliUpdate", () => {
  const HOUR = 60 * 60 * 1000;
  it("checks when there is no recorded check", () => {
    assert.equal(shouldCheckCliUpdate(undefined, 1_000_000), true);
  });
  it("skips inside the interval and checks after it", () => {
    const now = 10 * HOUR;
    assert.equal(shouldCheckCliUpdate(now - CLI_UPDATE_INTERVAL_MS / 2, now), false);
    assert.equal(shouldCheckCliUpdate(now - CLI_UPDATE_INTERVAL_MS, now), true);
    assert.equal(shouldCheckCliUpdate(now - 2 * CLI_UPDATE_INTERVAL_MS, now), true);
  });
  it("is a four-hour window, because releases move fast", () => {
    assert.equal(CLI_UPDATE_INTERVAL_MS, 4 * 60 * 60 * 1000);
  });
  it("re-checks when the clock jumped backwards", () => {
    assert.equal(shouldCheckCliUpdate(9 * HOUR, 1 * HOUR), true);
  });
});

describe("upgradeArgsFor", () => {
  it("runs the CLI's own upgrade with no target, so the CLI resolves the release", () => {
    assert.deepEqual(upgradeArgsFor(), ["upgrade"]);
  });
  it("never passes --method or a version, because the CLI owns both choices", () => {
    const args = upgradeArgsFor();
    assert.equal(args.includes("--method"), false);
    assert.equal(args.length, 1);
  });
});

describe("stripAnsi", () => {
  it("removes the colour codes a captured CLI upgrade writes", () => {
    assert.equal(stripAnsi("\u001B[34m●\u001B[39m  Using method: npm"), "●  Using method: npm");
  });
  it("removes carriage returns and OSC sequences", () => {
    assert.equal(stripAnsi("Upgrading...\rUpgrade failed"), "Upgrading...Upgrade failed");
    assert.equal(stripAnsi("\u001B]8;;https://example.com\u0007link"), "link");
  });
});

describe("cliInstallProgress", () => {
  it("keeps waiting until npm replaces the binary", () => {
    // Nothing resolved yet, or the same build is still there: npm is mid-flight.
    assert.equal(cliInstallProgress(undefined, undefined), "keep-waiting");
    assert.equal(cliInstallProgress({ version: "2.0.6" }, undefined), "keep-waiting");
    assert.equal(cliInstallProgress({ version: "2.0.6" }, { version: "2.0.6" }), "keep-waiting");
    // An unreadable version is not evidence that anything changed.
    assert.equal(cliInstallProgress({}, { version: "2.0.6" }), "keep-waiting");
    assert.equal(cliInstallProgress({ version: "2.0.6" }, {}), "keep-waiting");
  });
  it("reports the first-ever resolve as a fresh install", () => {
    assert.equal(cliInstallProgress(undefined, { version: "2.0.6" }), "fresh");
    assert.equal(cliInstallProgress(undefined, {}), "fresh");
  });
  it("reports a version change as an update, never a fresh install", () => {
    assert.equal(cliInstallProgress({ version: "2.0.6" }, { version: "2.0.7" }), "updated");
  });
});

describe("chooseUpdateOrder", () => {
  it("installs directly when nothing is locked", () => {
    assert.equal(
      chooseUpdateOrder({ locked: false, ownsDaemon: false, runningSessions: 0 }),
      "direct",
    );
  });
  it("stops first only when the lock is ours to release and nothing runs", () => {
    assert.equal(
      chooseUpdateOrder({ locked: true, ownsDaemon: true, runningSessions: 0 }),
      "stop-first",
    );
  });
  it("blocks rather than stopping someone else's service", () => {
    assert.equal(
      chooseUpdateOrder({ locked: true, ownsDaemon: false, runningSessions: 0 }),
      "blocked",
    );
  });
  it("blocks rather than killing a live run", () => {
    assert.equal(
      chooseUpdateOrder({ locked: true, ownsDaemon: true, runningSessions: 1 }),
      "blocked",
    );
  });
});

describe("cliChannelUrl", () => {
  it("asks the release channel, not a registry dist-tag", () => {
    assert.equal(
      cliChannelUrl("2.0.11"),
      "https://opencode.ai/update/api/latest/cli/npm?current=2.0.11",
    );
  });
});

describe("fetchChannelRelease", () => {
  it("reads the version the channel reports", async () => {
    let asked: string | undefined;
    const version = await fetchChannelRelease(async (u) => {
      asked = u;
      return {
        channel: "latest",
        name: "cli",
        distribution: "npm",
        version: "2.0.12",
        metadata: { package: "@opencode/cli" },
      };
    }, "2.0.11");
    assert.equal(version, "2.0.12");
    assert.equal(asked, cliChannelUrl("2.0.11"));
  });
  it("does not need the package the channel names", async () => {
    // The CLI resolves the package for itself now, so requiring this field could
    // only reject an answer we are able to act on.
    assert.equal(
      await fetchChannelRelease(async () => ({ version: "2.0.12" }), "2.0.11"),
      "2.0.12",
    );
  });
  it("returns undefined on a network error or an unexpected body", async () => {
    const offline = async (): Promise<unknown> => {
      throw new Error("offline");
    };
    assert.equal(await fetchChannelRelease(offline, "2.0.11"), undefined);
    assert.equal(await fetchChannelRelease(async () => ({}), "2.0.11"), undefined);
    assert.equal(await fetchChannelRelease(async () => null, "2.0.11"), undefined);
    assert.equal(await fetchChannelRelease(async () => ({ version: 42 }), "2.0.11"), undefined);
    assert.equal(await fetchChannelRelease(async () => ({ version: "" }), "2.0.11"), undefined);
  });
});
