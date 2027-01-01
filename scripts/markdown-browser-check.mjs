/**
 * Real-browser check for the markdown sanitizer.
 *
 * The unit suite runs under happy-dom, whose DOM traversal differs from a real
 * browser; this script bundles `webview-src/lib/markdown.ts` with esbuild, runs
 * the attack corpus in headless Edge/Chrome, and asserts the rendered output
 * has no scripts, event handlers, dangerous URI schemes or style attributes.
 * Optional tooling: run when a Chromium browser is installed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(import.meta.dirname ?? ".", "..");
const browserCandidates = [
  process.env.OC2_BROWSER,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
].filter(Boolean);
const browser = browserCandidates.find((candidate) => candidate && fs.existsSync(candidate));
if (!browser) {
  console.log("SKIPPED: no Chromium-based browser found (set OC2_BROWSER to override)");
  process.exit(2);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-markdown-browser-"));
try {
  const bundle = path.join(dir, "markdown.js");
  await esbuild.build({
    entryPoints: [path.join(root, "webview-src", "lib", "markdown.ts")],
    bundle: true,
    format: "iife",
    globalName: "OC2Markdown",
    platform: "browser",
    outfile: bundle,
    logLevel: "silent",
  });
  const payloads = [
    "[x](javascript:alert(1))",
    "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "[x](file:///etc/passwd)",
    "[x](java&#x73;cript:alert(1))",
    '<a href="javascript:alert(1)">x</a>',
    '<svg onload="alert(1)"></svg>',
    "<img src=x onerror=alert(1)>",
    '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>">',
    "<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>",
    '<div style="position:fixed;inset:0;z-index:9999">overlay</div>',
    "<script>alert(1)</script>",
    "Open [docs](https://opencode.ai/docs) and **bold**.",
  ];
  const page = path.join(dir, "index.html");
  const html = `<!doctype html><html><body><pre id="out"></pre>
<script src="markdown.js"></script>
<script>
try {
  const payloads = ${JSON.stringify(payloads).replace(/</g, "\\u003c")};
  const results = payloads.map((payload) => ({ payload, html: OC2Markdown.renderMarkdown(payload) }));
  document.getElementById("out").textContent = JSON.stringify(results);
} catch (error) {
  document.getElementById("out").textContent = JSON.stringify([{ payload: "ERROR", html: String(error && error.stack || error) }]);
}
</script></body></html>`;
  fs.writeFileSync(page, html, "utf8");
  const result = spawnSync(
    browser,
    ["--headless=new", "--disable-gpu", "--no-sandbox", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    console.error("browser failed:", result.stderr || result.error?.message || result.stdout);
    process.exit(1);
  }
  const match = /<pre id="out">([\s\S]*?)<\/pre>/.exec(result.stdout);
  if (!match) {
    console.error("could not find the result element in browser output");
    console.error(result.stdout.slice(0, 2000));
    console.error(result.stderr.slice(0, 2000));
    process.exit(1);
  }
  const decode = (text) =>
    text
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  let rows;
  try {
    rows = JSON.parse(decode(match[1] ?? "[]"));
  } catch (error) {
    console.error(`could not parse browser result: ${match[1]?.slice(0, 1000)}`);
    throw error;
  }
  const failures = [];
  for (const row of rows) {
    const out = String(row.html ?? "");
    if (/<script/i.test(out)) failures.push(`script survived: ${row.payload}`);
    if (/\son[a-z]+\s*=/i.test(out)) failures.push(`event handler survived: ${row.payload}`);
    if (/javascript:/i.test(out)) failures.push(`javascript scheme survived: ${row.payload}`);
    if (/file:/i.test(out)) failures.push(`file scheme survived: ${row.payload}`);
    if (/\sstyle\s*=/i.test(out)) failures.push(`style attribute survived: ${row.payload}`);
    if (/<iframe|<object|<embed/i.test(out))
      failures.push(`active element survived: ${row.payload}`);
  }
  const safe = rows.at(-1);
  if (!/href="https:\/\/opencode\.ai\/docs"/.test(safe?.html ?? "")) {
    failures.push("safe https link was removed");
  }
  if (failures.length > 0) {
    console.error("FAIL:");
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
  }
  console.log(`OK: ${rows.length} payloads sanitized in ${path.basename(browser)}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
