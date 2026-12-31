// Dual-target build: extension host (node/cjs) + webview (browser/iife).
import { build, context } from "esbuild";
import { copyFileSync, mkdirSync, watchFile } from "node:fs";
import { dirname } from "node:path";

const watch = process.argv.includes("--watch");

const /** @type {import("esbuild").BuildOptions} */ extensionOptions = {
    entryPoints: ["src/extension.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    external: ["vscode"],
    outfile: "dist/extension.js",
    sourcemap: true,
    logLevel: "info",
  };

// Detached companion host: plain node, NO `vscode` external — it runs outside
// the extension host entirely and must be self-contained. `systray` stays
// external because its precompiled Go tray binary cannot be bundled by
// esbuild; it is resolved from node_modules at runtime and copied out of the
// (read-only) install directory into global storage on first use.
const /** @type {import("esbuild").BuildOptions} */ companionOptions = {
    entryPoints: ["src/companionMain.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    external: ["systray"],
    outfile: "dist/companion.js",
    sourcemap: true,
    logLevel: "info",
  };

// Login-time boot bundle: copied into `~/.opencode2/autostart/companion-boot.js`
// by the extension and executed by the OS login entry. Stdlib-only by design
// (see src/companionBoot.ts) — it must run from a stable path that survives
// extension updates, so it can never live in the version-stamped install dir.
const /** @type {import("esbuild").BuildOptions} */ bootOptions = {
    entryPoints: ["src/companionBoot.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile: "dist/companionBoot.js",
    sourcemap: false,
    logLevel: "info",
  };

const /** @type {import("esbuild").BuildOptions} */ webviewOptions = {
    entryPoints: ["webview-src/main.tsx"],
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: "media/webview/main.js",
    sourcemap: false,
    minify: true,
    // The promo screenshots are referenced by a relative url() in styles.css
    // and supplied next to main.css by copyAssets(), so leave the token as-is
    // instead of asking esbuild to resolve and rewrite it.
    external: ["*.webp"],
    logLevel: "info",
  };

// The `/btw` side-question editor tab is its own small React entry so it does
// not boot the full chat app in a scratchpad panel. It shares styles.css.
const /** @type {import("esbuild").BuildOptions} */ btwPanelOptions = {
    entryPoints: ["webview-src/btw.tsx"],
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: "media/webview/btw.js",
    sourcemap: false,
    minify: true,
    logLevel: "info",
  };

function copyAssets() {
  mkdirSync(dirname("media/webview/main.css"), { recursive: true });
  copyFileSync("webview-src/styles.css", "media/webview/main.css");
  // xterm ships its own stylesheet and CSS is not part of the esbuild graph,
  // so it is copied next to ours and linked from the webview HTML.
  copyFileSync("node_modules/@xterm/xterm/css/xterm.css", "media/webview/xterm.css");
  // Companion app screenshots for the promo drawer. Like the CSS they are not
  // part of the esbuild graph, so they are copied next to main.css and
  // referenced by a relative url() in styles.css, which therefore resolves
  // against media/webview/.
  copyFileSync("resources/companion/phone.webp", "media/webview/companion-phone.webp");
  copyFileSync("resources/companion/tablet.webp", "media/webview/companion-tablet.webp");
}

try {
  if (watch) {
    const [ext, web, btw, comp, boot] = await Promise.all([
      context(extensionOptions),
      context(webviewOptions),
      context(btwPanelOptions),
      context(companionOptions),
      context(bootOptions),
    ]);
    copyAssets();
    await Promise.all([ext.watch(), web.watch(), btw.watch(), comp.watch(), boot.watch()]);
    // CSS isn't part of the esbuild graph — re-copy on change or the
    // webview goes stale during --watch.
    watchFile("webview-src/styles.css", () => {
      try {
        copyAssets();
      } catch (error) {
        console.error(error);
      }
    });
    for (const shot of ["resources/companion/phone.webp", "resources/companion/tablet.webp"]) {
      watchFile(shot, () => {
        try {
          copyAssets();
        } catch (error) {
          console.error(error);
        }
      });
    }
    console.log("[esbuild] watching extension + webview...");
  } else {
    await Promise.all([
      build(extensionOptions),
      build(webviewOptions),
      build(btwPanelOptions),
      build(companionOptions),
      build(bootOptions),
    ]);
    copyAssets();
    console.log("[esbuild] build complete");
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
