import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  artifactFileName,
  artifactTarget,
  artifactUrl,
  cliBinaryName,
  cliInstallDir,
  downloadArtifact,
  extractArgv,
  findCliBinary,
  installArtifactCli,
  isCurlOwned,
  isUnderNpmGlobal,
  type CommandRunner,
} from "../src/opencodeDownload";

const target = (over: Partial<Parameters<typeof artifactTarget>[0]>) =>
  artifactTarget({ platform: "linux", arch: "x64", avx2: true, musl: false, ...over });

/**
 * The channel publishes one archive per platform/arch plus the two variants
 * that matter: a baseline build for x64 CPUs without a proven AVX2, and a musl
 * build for Alpine. Getting the name wrong is a 404 at the one moment the user
 * has no CLI at all, so every combination is pinned.
 */
describe("artifactTarget", () => {
  it("takes the baseline build when AVX2 is not proved", () => {
    assert.equal(target({ avx2: false })?.baseline, true);
    assert.equal(artifactFileName(target({ avx2: false })!), "opencode-linux-x64-baseline.tar.gz");
  });

  it("keeps the normal build when AVX2 is proved", () => {
    const name = artifactFileName(target({})!);
    assert.equal(name, "opencode-linux-x64.tar.gz");
  });

  it("never offers a baseline build for arm64, which the channel does not publish", () => {
    const arm = target({ arch: "arm64", avx2: false });
    assert.equal(arm?.baseline, false);
    assert.equal(artifactFileName(arm!), "opencode-linux-arm64.tar.gz");
  });

  it("uses zip on Windows and macOS and tar.gz on Linux", () => {
    assert.equal(
      artifactFileName(target({ platform: "win32", avx2: true })!),
      "opencode-windows-x64.zip",
    );
    assert.equal(
      artifactFileName(target({ platform: "darwin", arch: "arm64" })!),
      "opencode-darwin-arm64.zip",
    );
  });

  it("puts the musl flag after the baseline flag", () => {
    const name = artifactFileName(target({ avx2: false, musl: true })!);
    assert.equal(name, "opencode-linux-x64-baseline-musl.tar.gz");
  });

  it("refuses a platform or arch the channel does not publish", () => {
    assert.equal(target({ platform: "freebsd" }), undefined);
    assert.equal(target({ arch: "ia32" }), undefined);
    assert.equal(target({ arch: "arm" }), undefined);
  });
});

describe("artifactUrl", () => {
  it("asks the update service, which redirects to the published file", () => {
    assert.equal(
      artifactUrl(target({ platform: "win32" })!),
      "https://opencode.ai/update/api/latest/cli/opencode/opencode-windows-x64.zip",
    );
  });
});

describe("extractArgv", () => {
  it("needs -z for the GNU tar Linux ships", () => {
    assert.deepEqual(extractArgv("a.tar.gz", "/tmp/x", "linux"), [
      "-xzf",
      "a.tar.gz",
      "-C",
      "/tmp/x",
    ]);
  });

  it("uses the compression-agnostic form for bsdtar, which reads zip", () => {
    for (const platform of ["darwin", "win32"] as const) {
      assert.deepEqual(extractArgv("a.zip", "dir", platform), ["-xf", "a.zip", "-C", "dir"]);
    }
  });
});

describe("isCurlOwned", () => {
  const home = path.join(os.tmpdir(), "fake-home");

  it("recognises the layout the official installer writes", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const program = path.join(cliInstallDir(home), cliBinaryName(platform));
      assert.equal(isCurlOwned(program, platform, home), true, program);
    }
  });

  it("leaves a package-manager install alone", () => {
    const npmProgram = path.join("/usr/local/lib/node_modules/@opencode/cli/bin", "opencode");
    assert.equal(isCurlOwned(npmProgram, "linux", home), false);
    const brew = path.join("/opt/homebrew/bin", "opencode");
    assert.equal(isCurlOwned(brew, "darwin", home), false);
  });
});

describe("findCliBinary", () => {
  it("finds the binary at whatever depth the archive used", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-find-"));
    fs.mkdirSync(path.join(root, "package", "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "package", "bin", "opencode"), "");
    assert.equal(findCliBinary(root, "opencode"), path.join(root, "package", "bin", "opencode"));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("prefers the shallowest match", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-find-"));
    fs.mkdirSync(path.join(root, "deep", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(root, "deep", "deeper", "opencode"), "");
    fs.writeFileSync(path.join(root, "opencode"), "");
    assert.equal(findCliBinary(root, "opencode"), path.join(root, "opencode"));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("answers undefined when the archive has no binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-find-"));
    assert.equal(findCliBinary(root, "opencode"), undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("isUnderNpmGlobal", () => {
  const prefix = path.join(path.parse(os.tmpdir()).root, "npm-global");

  it("recognises the package directory npm installs it into", () => {
    for (const name of ["@opencode/cli", "@opencode-ai/cli"]) {
      const program = path.join(prefix, "node_modules", name, "bin", "opencode.exe");
      assert.equal(isUnderNpmGlobal(program, prefix), true, program);
    }
  });

  it("leaves other package managers and layouts alone", () => {
    const pnpm = path.join(
      os.tmpdir(),
      "pnpm-store",
      "node_modules",
      "@opencode",
      "cli",
      "bin",
      "opencode",
    );
    assert.equal(isUnderNpmGlobal(pnpm, prefix), false);
    const binShim = path.join(prefix, "opencode.exe");
    assert.equal(isUnderNpmGlobal(binShim, prefix), false);
    const sibling = path.join(prefix, "node_modules", "@opencode", "cli-other", "bin", "opencode");
    assert.equal(isUnderNpmGlobal(sibling, prefix), false);
  });

  it("answers false when npm has no prefix", () => {
    assert.equal(
      isUnderNpmGlobal(path.join(prefix, "node_modules", "@opencode", "cli", "bin"), undefined),
      false,
    );
  });
});

describe("installArtifactCli", () => {
  const FAKE_ARCHIVE = Buffer.from("fake archive bytes");
  const FAKE_DIGEST = createHash("sha256").update(FAKE_ARCHIVE).digest("hex");

  function manifestFiles(
    digest = FAKE_DIGEST,
    size = FAKE_ARCHIVE.length,
  ): Record<string, unknown> {
    const files: Record<string, unknown> = {};
    for (const platform of ["linux", "darwin", "win32"] as const) {
      for (const arch of ["x64", "arm64"] as const) {
        for (const baseline of [false, true]) {
          for (const musl of [false, true]) {
            const target = artifactTarget({
              platform,
              arch,
              avx2: !baseline,
              musl,
            });
            if (!target) continue;
            files[artifactFileName(target)] = { sha256: digest, size };
          }
        }
      }
    }
    return files;
  }

  function manifestOutput(input: {
    manifestSha256?: string;
    manifestFail?: boolean;
    manifestSize?: number;
  }): { ok: boolean; detail: string; output?: string } {
    if (input.manifestFail) return { ok: false, detail: "curl: (6) Could not resolve host" };
    return {
      ok: true,
      detail: "",
      output: JSON.stringify({
        metadata: { files: manifestFiles(input.manifestSha256, input.manifestSize) },
      }),
    };
  }

  /** A runner that "downloads" bytes and "unpacks" the layout we expect. */
  function fakeRunner(input: {
    platform: NodeJS.Platform;
    layout?: "package" | "flat" | "none";
    download?: { ok: boolean; detail: string };
    extract?: { ok: boolean; detail: string };
    manifestSha256?: string;
    manifestFail?: boolean;
    manifestSize?: number;
    calls: string[][];
  }): CommandRunner {
    return async (program, args) => {
      input.calls.push([program, ...args]);
      if (program === "curl" || program === "curl.exe") {
        if (!args.includes("-o")) return manifestOutput(input);
        if (!input.download) {
          const destination = args[args.indexOf("-o") + 1];
          if (destination) fs.writeFileSync(destination, FAKE_ARCHIVE);
        }
        return input.download ?? { ok: true, detail: "" };
      }
      if (program === "tar") {
        // The pre-extraction listing answers entries; extraction creates files.
        if (args[0]?.startsWith("-t")) return { ok: true, detail: "", output: "" };
        if (input.extract) return input.extract;
        const directory = args[args.indexOf("-C") + 1];
        if (input.layout !== "none" && directory) {
          const name = cliBinaryName(input.platform);
          const nested = input.layout === "flat" ? "" : path.join("package", "bin");
          fs.mkdirSync(path.join(directory, nested), { recursive: true });
          fs.writeFileSync(path.join(directory, nested, name), "binary");
        }
        return { ok: true, detail: "" };
      }
      return { ok: true, detail: "" };
    };
  }

  function home(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "oc-home-"));
  }

  it("installs into the official installer's directory", async () => {
    const calls: string[][] = [];
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      probeVersion: async () => "2.2.0",
      runner: fakeRunner({ platform: "linux", calls }),
    });
    assert.ok(result.ok);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.version, "2.2.0");
    const binary = path.join(dir, ".opencode", "bin", "opencode");
    assert.equal(result.binary, binary);
    assert.equal(fs.readFileSync(binary, "utf8"), "binary");
    // The manifest and then the build are both fetched from the update service.
    assert.ok(
      calls.some((call) => call[0] === "curl" && !call.includes("-o")),
      "manifest curl ran",
    );
    const curl = calls.find((call) => call[0] === "curl" && call.includes("-o"));
    assert.ok(curl, "download curl ran");
    assert.ok(
      curl.some((arg) =>
        arg.includes("opencode.ai/update/api/latest/cli/opencode/opencode-linux-x64.tar.gz"),
      ),
      curl.join(" "),
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("handles a flat archive too, so the published layout is not a guess", async () => {
    const calls: string[][] = [];
    const dir = home();
    const result = await installArtifactCli({
      platform: "darwin",
      home: dir,
      host: { arch: "arm64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({ platform: "darwin", layout: "flat", calls }),
    });
    const binary = path.join(dir, ".opencode", "bin", "opencode");
    assert.equal(result.ok, true, result.detail);
    assert.equal(fs.readFileSync(binary, "utf8"), "binary");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes opencode.exe on Windows", async () => {
    const calls: string[][] = [];
    const dir = home();
    const result = await installArtifactCli({
      platform: "win32",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => false,
      probeMusl: async () => false,
      runner: fakeRunner({ platform: "win32", calls }),
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.binary, path.join(dir, ".opencode", "bin", "opencode.exe"));
    // No proven AVX2, so the baseline zip, which runs on every x64 CPU.
    const download = calls.find(
      (call) => (call[0] === "curl" || call[0] === "curl.exe") && call.includes("-o"),
    );
    assert.ok(
      download?.some((arg) => arg.endsWith("opencode-windows-x64-baseline.zip")),
      download?.join(" "),
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports a reset download instead of pretending it installed", async () => {
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({
        platform: "linux",
        calls: [],
        download: { ok: false, detail: "curl: (35) Recv failure: Connection reset by peer" },
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /Connection reset by peer/);
    assert.equal(fs.existsSync(path.join(dir, ".opencode", "bin", "opencode")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses archive entries that escape the extraction directory", async () => {
    const calls: string[][] = [];
    const dir = home();
    const runner: CommandRunner = async (program, args) => {
      calls.push([program, ...args]);
      if (program === "curl") {
        if (!args.includes("-o")) return manifestOutput({});
        const destination = args[args.indexOf("-o") + 1];
        if (destination) fs.writeFileSync(destination, FAKE_ARCHIVE);
        return { ok: true, detail: "" };
      }
      if (program === "tar" && args[0]?.startsWith("-t"))
        return { ok: true, detail: "", output: "../evil\npackage/bin/opencode\n" };
      return { ok: true, detail: "" };
    };
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner,
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /unsafe entry path/);
    assert.equal(
      calls.some((call) => call[0] === "tar" && call[1]?.startsWith("-x")),
      false,
      "extraction must not run after an unsafe listing",
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a downloaded archive whose checksum does not match the manifest", async () => {
    const calls: string[][] = [];
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({
        platform: "linux",
        calls,
        manifestSha256: "0".repeat(64),
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /checksum/);
    assert.equal(
      calls.some((call) => call[0] === "tar" && call[1]?.startsWith("-x")),
      false,
      "extraction must not run after a checksum mismatch",
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed when the release manifest cannot be fetched", async () => {
    const calls: string[][] = [];
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({ platform: "linux", calls, manifestFail: true }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /verify the download|manifest/i);
    assert.equal(
      calls.some((call) => call[0] === "curl" && call.includes("-o")),
      false,
      "download must not start without a checksum manifest",
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a non-https download URL", async () => {
    const result = await downloadArtifact({
      url: "http://example.invalid/opencode.tar.gz",
      destination: "unused",
      runner: async () => ({ ok: true, detail: "" }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /https/i);
  });

  it("reports an archive that cannot be unpacked", async () => {
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({
        platform: "linux",
        calls: [],
        extract: { ok: false, detail: "tar: not a valid gzip" },
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /could not unpack/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports an archive with no binary in it", async () => {
    const dir = home();
    const result = await installArtifactCli({
      platform: "linux",
      home: dir,
      host: { arch: "x64" },
      probeAvx2: async () => true,
      probeMusl: async () => false,
      runner: fakeRunner({ platform: "linux", layout: "none", calls: [] }),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /did not contain opencode/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
