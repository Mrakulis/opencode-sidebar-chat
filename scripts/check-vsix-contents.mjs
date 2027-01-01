/**
 * Assert what the packaged VSIX actually contains.
 *
 * `.vscodeignore` is the intent; this script is the check. It reads the newest
 * (or a passed) `.vsix` ZIP central directory and fails when an entry is
 * outside the expected extension layout or looks like a secret/log/source map.
 * Runs at the end of `npm run package` before pruning old builds.
 *
 * No zip dependency: a VSIX is a standard ZIP, so the central directory is read
 * directly.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const projectRoot = path.resolve(import.meta.dirname ?? ".", "..");

function listZipEntries(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a ZIP archive (no end-of-central-directory record)");
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (offset === 0xffffffff) throw new Error("ZIP64 archives are not handled here");
  const names = [];
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`invalid central directory entry at offset ${offset}`);
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    names.push(buf.toString("utf8", offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function dependencyClosure(root, start = "systray") {
  const seen = new Set();
  const queue = [start];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const manifest = path.join(root, "node_modules", name, "package.json");
    if (!fs.existsSync(manifest)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
      for (const dep of Object.keys(parsed.dependencies ?? {})) queue.push(dep);
    } catch {
      /* an unreadable manifest is caught by prune-systray's own check */
    }
  }
  return seen;
}

function newestVsix(dir) {
  if (!fs.existsSync(dir)) return undefined;
  const rows = fs
    .readdirSync(dir)
    .filter((name) => /^opencode2-vscode-gui-\d+\.\d+\.\d+\.vsix$/.test(name))
    .map((name) => ({
      name,
      mtime: fs.statSync(path.join(dir, name)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);
  return rows[0] ? path.join(dir, rows[0].name) : undefined;
}

const target = process.argv[2] ?? newestVsix(path.join(projectRoot, "vsix"));
if (!target) {
  console.error("[check-vsix] no VSIX found to inspect");
  process.exit(1);
}

const allowedRootDocs = new Set([
  "package.json",
  "readme.md",
  "changelog.md",
  "license.txt",
  "third-party-notices",
]);
const allowedPrefixes = ["dist/", "media/", "resources/"];
const secretLike =
  /(^|\/)(\.env(\..*)?|\.git|\.github|\.npmrc|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx|crt|cer|log|map))$/i;

function isAllowed(entry, closure) {
  const clean = entry.replace(/\/+$/, "");
  if (!clean) return false;
  if (clean === "extension.vsixmanifest" || clean === "[Content_Types].xml") return true;
  if (!clean.startsWith("extension/")) return false;
  const rest = clean.slice("extension/".length);
  const lower = rest.toLowerCase();
  if (allowedRootDocs.has(lower)) return true;
  if (allowedPrefixes.some((prefix) => rest.startsWith(prefix))) return true;
  if (rest.startsWith("node_modules/")) {
    const parts = rest.slice("node_modules/".length).split("/");
    const pkg = parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
    return !!pkg && closure.has(pkg);
  }
  return false;
}

const entries = listZipEntries(target);
const closure = dependencyClosure(projectRoot);
const problems = [];
for (const entry of entries) {
  if (!isAllowed(entry, closure)) problems.push(`unexpected entry: ${entry}`);
  if (secretLike.test(entry.replace(/\/+$/, ""))) problems.push(`secret/log-like entry: ${entry}`);
}

if (problems.length > 0) {
  console.error(`[check-vsix] FAIL ${path.basename(target)}`);
  for (const problem of problems.slice(0, 50)) console.error(`  ${problem}`);
  if (problems.length > 50) console.error(`  ... and ${problems.length - 50} more`);
  process.exit(1);
}
console.log(`[check-vsix] OK ${path.basename(target)} (${entries.length} entries)`);
