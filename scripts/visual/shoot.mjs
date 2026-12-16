/*
 * Build the composer harness and shoot it at each breakpoint with headless
 * Edge (or Chrome), twice: idle and busy.
 *
 *   node scripts/visual/shoot.mjs
 *
 * Screenshots land next to this file as `shot-<width>-<state>.png`. Nothing
 * here is part of the extension build; run it after touching the composer's
 * selector row or its responsive rules.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");

await build({
  entryPoints: [path.join(here, "harness.tsx")],
  outfile: path.join(here, "out.js"),
  bundle: true,
  format: "iife",
  target: ["chrome114"],
  jsx: "automatic",
  loader: { ".css": "css" },
  // The showcase images are copied by the real build; the harness only needs
  // the layout, so leave the url() references alone.
  external: ["*.webp", "*.png"],
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});

const BROWSERS = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
];
const browser = BROWSERS.find((candidate) => fs.existsSync(candidate));
if (!browser) {
  console.error("No Edge or Chrome found; install one or add it to BROWSERS.");
  process.exit(1);
}

const widths = (process.env.WIDTHS ?? "900,626,500,430,375,320")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-shot-"));
const page = `file:///${path.join(here, "index.html").replace(/\\/g, "/")}`;

for (const width of widths) {
  for (const busy of [false, true]) {
    const variantTag = process.env.VARIANT ? `-${process.env.VARIANT}` : "";
    const name = `shot-${width}${variantTag}-${busy ? "busy" : "idle"}.png`;
    const out = path.join(here, name);
    execFileSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        "--virtual-time-budget=1500",
        `--user-data-dir=${profile}`,
        `--window-size=${width},220`,
        `--screenshot=${out}`,
        `${page}?w=${width}&busy=${busy ? 1 : 0}${process.env.VARIANT ? `&variant=${process.env.VARIANT}` : ""}`,
      ],
      { cwd: repo, stdio: "ignore" },
    );
    console.log(`wrote ${path.relative(repo, out)}`);
  }
}
fs.rmSync(profile, { recursive: true, force: true });

