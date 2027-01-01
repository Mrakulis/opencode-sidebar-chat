/**
 * The standalone CLI builds the update service already publishes.
 *
 * The release channel we ask for a version (`cliChannelUrl`) also serves the
 * binaries themselves:
 *
 *   GET https://opencode.ai/update/api/latest/cli/opencode/opencode-linux-x64.tar.gz
 *     -> 302 https://opencode.ai/files/bin/<version>/opencode-linux-x64.tar.gz
 *
 * VERIFIED LIVE 2026-10-27: windows-x64.zip answers 206 with
 * `content-type: application/zip` and redirects to /files/bin/2.2.0/...; the
 * linux tarball does the same with `application/gzip`.
 *
 * This matters because the CLI's own `curl` installer downloads the platform
 * package from `registry.npmjs.org` instead (see `Updater.upgrade` on the v2
 * branch), so where that host is reset the CLI cannot update itself even though
 * opencode.ai is reachable. Downloading from here is the same binary from the
 * same release, without the failing host, and it needs nothing but the `curl`
 * and `tar` every Windows 10+ and POSIX machine already has.
 *
 * Kept free of the `vscode` import so all of it stays unit-testable, and so the
 * companion and probe scripts could reuse it.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Platforms the channel publishes a standalone build for. */
export type ArtifactPlatform = "win32" | "darwin" | "linux";
export type ArtifactArch = "x64" | "arm64";

export interface ArtifactTarget {
  readonly platform: ArtifactPlatform;
  readonly arch: ArtifactArch;
  /** Built without AVX2, for CPUs that cannot be proven to have it. */
  readonly baseline: boolean;
  /** Linux only: musl libc build. */
  readonly musl: boolean;
}

/** What the host says about itself, plus the two facts a probe has to supply. */
export interface ArtifactHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Proved to have AVX2. Anything else takes the baseline build. */
  readonly avx2: boolean;
  /** Linux only: musl libc. */
  readonly musl: boolean;
}

/** The update-service path every artifact hangs off (channel `latest`). */
export const CLI_ARTIFACT_BASE = "https://opencode.ai/update/api/latest/cli/opencode";

/**
 * The same update-service channel answers the release manifest, which carries
 * `metadata.files[<artifact>] = { url, sha256, size }`. Verified live
 * 2027-01-01 for `.../cli/opencode?current=0.0.0`.
 */
export const CLI_ARTIFACT_MANIFEST_URL = `${CLI_ARTIFACT_BASE}?current=0.0.0`;

export interface ArtifactManifestFile {
  sha256: string;
  size?: number;
  url?: string;
}

export type ArtifactManifest = Record<string, ArtifactManifestFile>;

/** Parse the `metadata.files` map from the release manifest answer. */
export function parseArtifactManifest(raw: unknown): ArtifactManifest | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const metadata = (raw as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object") return undefined;
  const files = (metadata as { files?: unknown }).files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return undefined;
  const out: ArtifactManifest = {};
  for (const [name, value] of Object.entries(files as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as { sha256?: unknown; size?: unknown; url?: unknown };
    if (typeof record.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(record.sha256)) continue;
    out[name] = {
      sha256: record.sha256.toLowerCase(),
      ...(typeof record.size === "number" ? { size: record.size } : {}),
      ...(typeof record.url === "string" ? { url: record.url } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function curlProgram(platform: NodeJS.Platform): string {
  return platform === "win32" ? "curl.exe" : "curl";
}

/** Fetch the release manifest through curl (proxy/TLS handling matches the download). */
async function fetchArtifactManifest(
  runner: CommandRunner,
  platform: NodeJS.Platform,
  url: string,
): Promise<{ ok: true; files: ArtifactManifest } | { ok: false; detail: string }> {
  const result = await runner(
    curlProgram(platform),
    ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-redirs", "5", url],
    60_000,
  );
  if (!result.ok) {
    return { ok: false, detail: result.detail || "release manifest request failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output ?? "");
  } catch {
    return { ok: false, detail: "release manifest was not valid JSON" };
  }
  const files = parseArtifactManifest(parsed);
  if (!files) return { ok: false, detail: "release manifest carried no artifact checksums" };
  return { ok: true, files };
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/**
 * Which artifact this machine needs, or undefined when the channel publishes
 * nothing for it (32-bit, riscv, anything exotic).
 *
 * Baseline is chosen whenever AVX2 cannot be *proved*, matching the official
 * installer: a baseline binary runs everywhere, while a plain x64 build on a
 * pre-AVX2 CPU dies with SIGILL. The channel only publishes baseline variants
 * for x64, so arm64 never carries the flag.
 */
export function artifactTarget(host: ArtifactHost): ArtifactTarget | undefined {
  const platform = host.platform;
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") return undefined;
  const arch = host.arch === "arm64" ? "arm64" : host.arch === "x64" ? "x64" : undefined;
  if (!arch) return undefined;
  return {
    platform,
    arch,
    baseline: arch === "x64" && !host.avx2,
    musl: platform === "linux" && host.musl,
  };
}

/** Archive name as the channel publishes it, e.g. `opencode-linux-x64-baseline.tar.gz`. */
export function artifactFileName(target: ArtifactTarget): string {
  const extension = target.platform === "linux" ? "tar.gz" : "zip";
  const suffix = `${target.baseline ? "-baseline" : ""}${target.musl ? "-musl" : ""}`;
  // The channel names the Windows build "windows", not Node's "win32".
  const platform = target.platform === "win32" ? "windows" : target.platform;
  return `opencode-${platform}-${target.arch}${suffix}.${extension}`;
}

export function artifactUrl(target: ArtifactTarget): string {
  return `${CLI_ARTIFACT_BASE}/${artifactFileName(target)}`;
}

/** Where the official installer puts it, and therefore where we put it too. */
export function cliInstallDir(home: string = os.homedir()): string {
  return path.join(home, ".opencode", "bin");
}

export function cliBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "opencode.exe" : "opencode";
}

/**
 * Is this the binary the official installer owns?
 *
 * The CLI answers the same question by comparing `process.execPath` with
 * `~/.opencode/bin/opencode`, which is what makes it pick its `curl` method
 * (and therefore the npm registry download that can fail). Only that layout is
 * ours to replace: an npm, pnpm, bun, yarn or Homebrew install belongs to its
 * package manager, and overwriting it would desynchronise the package database.
 */
export function isCurlOwned(
  program: string,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): boolean {
  const expected = path.join(cliInstallDir(home), cliBinaryName(platform));
  return path.resolve(program) === path.resolve(expected);
}

/**
 * Extraction argv for the archive we downloaded.
 *
 * `.tar.gz` is what Linux gets, and GNU tar needs `-z`. Windows and macOS ship
 * bsdtar, which reads zip natively and needs no compression flag.
 */
export function extractArgv(
  archive: string,
  directory: string,
  platform: NodeJS.Platform,
): string[] {
  return platform === "linux"
    ? ["-xzf", archive, "-C", directory]
    : ["-xf", archive, "-C", directory];
}

/** List argv, run before extraction so traversal entries can be refused. */
export function listArgv(archive: string, platform: NodeJS.Platform): string[] {
  return platform === "linux" ? ["-tzf", archive] : ["-tf", archive];
}

/** Reject absolute, drive-letter, UNC and `..` archive member paths. */
export function isSafeArchiveEntry(entry: string): boolean {
  const value = entry.trim();
  if (!value || value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.replace(/\\/g, "/").split("/");
  return !segments.some((segment) => segment === "..");
}

export interface CommandResult {
  ok: boolean;
  /** Failure text (stderr trimmed to the last few lines), empty on success. */
  detail: string;
  /** stdout on success, used by the probes that answer with a value. */
  output?: string;
}

/** Runs one argv to completion; injectable so tests never spawn a process. */
export type CommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandResult>;

export const defaultCommandRunner: CommandRunner = (program, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      program,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, detail: "", output: stdout.toString() });
        const lines = `${stderr.toString()}\n${stdout.toString()}`
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(-3);
        resolve({
          ok: false,
          detail: lines.length > 0 ? lines.join(" | ") : error.message,
          output: stdout.toString(),
        });
      },
    );
  });

/** Download one artifact into an existing directory. */
export function downloadArtifact(
  input: { url: string; destination: string; runner?: CommandRunner; timeoutMs?: number },
  platform: NodeJS.Platform = process.platform,
): Promise<CommandResult> {
  const url = input.url.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.resolve({ ok: false, detail: "invalid download URL" });
  }
  if (parsed.protocol !== "https:") {
    return Promise.resolve({ ok: false, detail: "download URL must use https" });
  }
  const run = input.runner ?? defaultCommandRunner;
  // -f fails on an HTTP error instead of saving an error page as the archive,
  // -L follows the /files/bin redirect, -sS keeps the output quiet but the
  // error readable, and --retry 2 rides out a single reset. Pin curl to HTTPS
  // on the initial request and every redirect, and cap redirect hops.
  return run(
    platform === "win32" ? "curl.exe" : "curl",
    [
      "-fsSL",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--max-redirs",
      "5",
      "--retry",
      "2",
      "-o",
      input.destination,
      url,
    ],
    input.timeoutMs ?? 300_000,
  );
}

/**
 * Is this binary the copy npm's global prefix owns?
 *
 * Used only on the failure path, where the CLI cannot reach its own update
 * service (its Bun `fetch` reset while curl and Node both worked) and npm is the
 * one tool that can still install the release, using whatever registry or mirror
 * the user configured. The check is deliberately narrow: the program must live
 * under `<npm prefix>/node_modules/@opencode/cli` (or the pre-GA
 * `@opencode-ai/cli`), so a pnpm, bun, yarn or Homebrew install is never
 * shadowed by a second npm copy.
 */
export function isUnderNpmGlobal(
  program: string,
  prefix: string | undefined,
  platform: NodeJS.Platform = process.platform,
  extraPaths: readonly string[] = [],
): boolean {
  if (!prefix) return false;
  const normal = (value: string): string =>
    platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const candidates = [program, ...extraPaths]
    .filter((value) => typeof value === "string" && path.isAbsolute(value))
    .map(normal);
  for (const name of [path.join("@opencode", "cli"), path.join("@opencode-ai", "cli")]) {
    // POSIX npm prefixes put globals under `<prefix>/lib/node_modules`; Windows
    // and older layouts use `<prefix>/node_modules` directly.
    const roots = [
      path.join(prefix, "node_modules", name),
      path.join(prefix, "lib", "node_modules", name),
    ];
    for (const rootPath of roots) {
      const root = normal(rootPath);
      for (const resolved of candidates) {
        const relative = path.relative(root, resolved);
        if (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** The CLI inside an extracted archive, whichever layout the channel used. */
export function findCliBinary(root: string, name: string): string | undefined {
  const found: string[] = [];
  const walk = (directory: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name === name) found.push(full);
    }
  };
  walk(root, 0);
  // Shallowest wins, so a top-level binary beats anything nested in a leftover
  // directory of the same name.
  found.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  return found[0];
}

/** Replace the destination with `source`, which is a copy for cross-device moves. */
function placeBinary(source: string, destination: string, platform: NodeJS.Platform): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = `${destination}.${process.pid}.tmp`;
  fs.copyFileSync(source, temp);
  if (platform !== "win32") fs.chmodSync(temp, 0o755);
  try {
    fs.renameSync(temp, destination);
  } catch {
    // Windows refuses a rename onto a running image. Rename the existing
    // binary aside first, so a failed retry never leaves the user with no CLI.
    const backup = `${destination}.${process.pid}.old`;
    try {
      fs.rmSync(backup, { force: true });
      fs.renameSync(destination, backup);
    } catch {
      /* destination may be missing */
    }
    try {
      fs.renameSync(temp, destination);
      try {
        fs.rmSync(backup, { force: true });
      } catch {
        /* best effort */
      }
    } catch (error) {
      try {
        if (fs.existsSync(backup)) fs.renameSync(backup, destination);
      } catch {
        /* keep the original error */
      }
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        /* best effort */
      }
      throw error;
    }
  }
}

export interface ArtifactInstallResult {
  ok: boolean;
  detail: string;
  /** Where the binary landed. */
  binary?: string;
  version?: string;
}

export interface InstallArtifactOptions {
  platform?: NodeJS.Platform;
  host?: Partial<ArtifactHost>;
  home?: string;
  runner?: CommandRunner;
  /** Proves AVX2, so the plain build can be used. Defaults to "not proved". */
  probeAvx2?: () => Promise<boolean>;
  /** Linux only: proves musl. */
  probeMusl?: () => Promise<boolean>;
  /** Runs `<binary> --version` to prove the download is usable. */
  probeVersion?: (binary: string) => Promise<string | undefined>;
  /** Overrides the channel URL, so a probe can point at a local archive. */
  url?: string;
  /** Overrides the release manifest (tests/probes), as the raw JSON value or parsed files. */
  manifest?: unknown;
  /** Overrides the manifest URL. */
  manifestUrl?: string;
}

/** Prove AVX2 the way the official installer does, on each platform. */
export async function hostHasAvx2(
  platform: NodeJS.Platform,
  runner: CommandRunner = defaultCommandRunner,
): Promise<boolean> {
  if (platform === "linux") {
    try {
      return /\bavx2\b/.test(fs.readFileSync("/proc/cpuinfo", "utf8"));
    } catch {
      return false;
    }
  }
  if (platform === "darwin") {
    const result = await runner("sysctl", ["-n", "hw.optional.avx2_0"], 5_000);
    return result.ok && /^1\b/.test((result.output ?? "").trim());
  }
  if (platform === "win32") {
    const command =
      "(Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern bool IsProcessorFeaturePresent(int ProcessorFeature);' -Name Kernel32 -Namespace Win32 -PassThru)::IsProcessorFeaturePresent(40)";
    for (const program of ["powershell.exe", "pwsh.exe"]) {
      const result = await runner(
        program,
        ["-NoProfile", "-NonInteractive", "-Command", command],
        15_000,
      );
      if (!result.ok) continue;
      return /true/i.test(result.output ?? "");
    }
    return false;
  }
  return false;
}

/** Linux only: is this a musl host? Both checks the installer makes, minus ldd. */
export async function hostUsesMusl(
  platform: NodeJS.Platform,
  runner: CommandRunner = defaultCommandRunner,
): Promise<boolean> {
  if (platform !== "linux") return false;
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
  } catch {
    /* unreadable: fall through to ldd */
  }
  const result = await runner("ldd", ["--version"], 5_000);
  return /musl/i.test(`${result.output ?? ""}\n${result.detail}`);
}

/**
 * Download, extract and install a standalone CLI build.
 *
 * Only ever used for a machine with no package manager, or to repair an install
 * the official installer owns. Both cases end up at `~/.opencode/bin`, which is
 * where that installer puts the binary, so the CLI keeps detecting `curl` as its
 * method and nothing ends up with two copies.
 */
export async function installArtifactCli(
  options: InstallArtifactOptions = {},
): Promise<ArtifactInstallResult> {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? defaultCommandRunner;
  const home = options.home ?? os.homedir();
  const avx2 = options.probeAvx2 ? await options.probeAvx2() : await hostHasAvx2(platform, runner);
  const musl = options.probeMusl ? await options.probeMusl() : await hostUsesMusl(platform, runner);
  const target = artifactTarget({
    platform,
    arch: options.host?.arch ?? process.arch,
    avx2,
    musl,
  });
  if (!target) {
    return {
      ok: false,
      detail: `no standalone build is published for ${platform}/${process.arch}`,
    };
  }
  const fileName = artifactFileName(target);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "opencode2-download-"));
  const archive = path.join(directory, fileName);
  try {
    let manifest: ArtifactManifest | undefined;
    if (options.manifest !== undefined) {
      manifest = parseArtifactManifest(options.manifest);
      if (!manifest) {
        return { ok: false, detail: "could not read the release manifest checksums" };
      }
    } else {
      const fetched = await fetchArtifactManifest(
        runner,
        platform,
        options.manifestUrl ?? CLI_ARTIFACT_MANIFEST_URL,
      );
      if (!fetched.ok) {
        return { ok: false, detail: `could not verify the download: ${fetched.detail}` };
      }
      manifest = fetched.files;
    }
    const expected = manifest[fileName];
    if (!expected) {
      return {
        ok: false,
        detail: `the release channel published no checksum for ${fileName}`,
      };
    }
    const download = await downloadArtifact(
      { url: options.url ?? artifactUrl(target), destination: archive, runner },
      platform,
    );
    if (!download.ok) return { ok: false, detail: download.detail };
    const actualSize = fs.statSync(archive).size;
    const actualHash = await sha256File(archive);
    if (actualHash !== expected.sha256) {
      return { ok: false, detail: "downloaded archive failed checksum verification" };
    }
    if (expected.size !== undefined && actualSize !== expected.size) {
      return { ok: false, detail: "downloaded archive size did not match the release manifest" };
    }
    const listing = await runner("tar", listArgv(archive, platform), 60_000);
    if (!listing.ok) {
      return { ok: false, detail: `could not unpack the download: ${listing.detail}` };
    }
    const entries = (listing.output ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (entries.some((entry) => !isSafeArchiveEntry(entry))) {
      return { ok: false, detail: "refusing an archive with an unsafe entry path" };
    }
    const extract = await runner("tar", extractArgv(archive, directory, platform), 120_000);
    if (!extract.ok)
      return { ok: false, detail: `could not unpack the download: ${extract.detail}` };
    const name = cliBinaryName(platform);
    const extracted = findCliBinary(directory, name);
    if (!extracted) return { ok: false, detail: `the download did not contain ${name}` };
    const binary = path.join(cliInstallDir(home), name);
    try {
      placeBinary(extracted, binary, platform);
    } catch (error) {
      return {
        ok: false,
        detail: `could not write ${binary}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const version = options.probeVersion
      ? await options.probeVersion(binary).catch(() => undefined)
      : undefined;
    return { ok: true, detail: `installed ${artifactFileName(target)}`, binary, version };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
