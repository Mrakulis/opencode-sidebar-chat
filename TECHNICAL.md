# Technical guide

This file covers architecture, build, packaging, pruning, and verification. User-facing behaviour lives in [README.md](README.md), and released changes live in [CHANGELOG.md](CHANGELOG.md).

## Architecture

- **Extension host (`src/`)**: activation, commands, the sidebar view, RPC handlers (`src/rpc.ts`), and the service controller (`src/controller.ts`). All server and file-system I/O stays in the host.
- **API adapter (`src/apiAdapter.ts`)**: wraps `@opencode/client` (`2.x`) so upstream churn stays in one module. Connection uses `Service.discover()` with our own hidden spawn of `<cli> serve --service` on Windows, never `Service.ensure()`.
- **Webview (`webview-src/`)**: React 19 UI built as a browser IIFE. It never makes HTTP calls; it talks to the host only through postMessage RPC typed in `src/protocol.ts`. Theme tokens are the `--oc2-*` custom properties in `webview-src/styles.css`.
- **Events and state**: `/api/event` is a lossy SSE stream. After every reconnect the client re-syncs from REST before applying live events. Routing lives in `webview-src/lib/events.ts`; delta accumulation in `webview-src/lib/deltas.ts`.
- **Companion server**: the optional HTTP server for remote clients. `src/companionCore.ts` holds the shared vscode-free server (auth, host and origin checks, SSE proxy, file and terminal routes, voice routes). `src/extensionServer.ts` runs it in-process; `src/companionMain.ts` runs the detached host built to `dist/companion.js`. `src/companionHost.ts` and `src/companionTray.ts` supervise the detached host and its tray. `src/companionBoot.ts` builds the stdlib-only login shim `dist/companionBoot.js`.
- **Voice**: `resources/voice/index.html` is served by the companion and runs the provider session in a browser tab. `src/voiceService.ts`, `src/companionVoiceRoutes.ts`, and `src/voice.ts` own the page lifecycle, routes, and token checks.

## Repository layout

| Path             | Role                                                             |
| ---------------- | ---------------------------------------------------------------- |
| `src/`           | Extension host code, companion server, adapter, and protocol     |
| `webview-src/`   | React webview source, styles, and pure helpers                   |
| `resources/`     | Extension icons, tray icons, and the voice page                  |
| `test/`          | Unit and component tests (`node:test` with `tsx`)                |
| `scripts/`       | Build, packaging, audit, release, and live probe tooling         |
| `dist/`          | Generated extension and companion bundles (ignored, never edit)  |
| `media/webview/` | Generated webview JS/CSS and copied assets (ignored, never edit) |
| `vsix/`          | Local packaged extension artifacts (ignored)                     |

## Build

`npm run build` runs `esbuild.mjs`, which produces:

- `dist/extension.js` plus source map for the VS Code extension host (`src/extension.ts`)
- `dist/companion.js` plus source map for the detached companion host (`src/companionMain.ts`)
- `dist/companionBoot.js` for the login-time boot shim (`src/companionBoot.ts`)
- `media/webview/main.js` and `media/webview/main.css`, plus copied `xterm.css` and companion screenshots

`npm run watch` runs the same build in watch mode.

`npm run typecheck` checks the host, webview, and test TypeScript projects. `tsx.env` sets `TSX_TSCONFIG_PATH=tsconfig.test.json` so `tsx` compiles tests with the test project's JSX settings.

## Packaging and pruning

`npm run package` runs these steps:

1. Ensures `vsix/` exists.
2. Runs `npm run build`.
3. Runs `node scripts/prune-systray.mjs`.
4. Runs `node scripts/gen-third-party-notices.mjs`, regenerating `THIRD-PARTY-NOTICES`.
5. Packages with `npx --yes @vscode/vsce package -o vsix/opencode2-vscode-gui-<version>.vsix`.
6. Runs `node scripts/prune-vsix.mjs`.

### `scripts/prune-systray.mjs`

The `systray` dependency ships debug and release Go tray binaries for every platform plus TypeScript sources, tests, editor config, and source maps. Only the release binaries and `lib/` are needed at runtime. This script deletes the rest from `node_modules/systray` before `vsce` builds the VSIX, cutting several megabytes from the package.

It also computes the transitive runtime dependency closure of `systray` and fails if `.vscodeignore` does not re-include every package in that closure. Those dependencies are loaded by the detached companion host outside esbuild, so a missing one would fail silently at startup. Run `node scripts/prune-systray.mjs --dry-run` to preview removals. `npm install` restores pruned files.

### `scripts/prune-vsix.mjs`

`vsix/` accumulates builds over time. This script keeps only the newest five files that match `opencode2-vscode-gui-<major>.<minor>.<patch>.vsix` and deletes older matching files. Files with other names are left alone, so unrelated files in `vsix/` are not touched. Set `OC2_KEEP_VSIX` to change the retention count. If `vsix/` does not exist, the script logs that and skips.

Pruning is local to `vsix/` only. There is no external copy or sync step.

### `.vscodeignore`

The VSIX ships the compiled bundles (`dist/`, `media/webview/`), resources, manifest, `README.md`, `CHANGELOG.md`, `LICENSE`, `THIRD-PARTY-NOTICES`, and the runtime `systray` dependency closure. Source, tests, scripts, internal docs, config files, and most markdown files stay out of the package.

## Verification

Run the relevant gate before committing:

- `npm run typecheck`: all three TypeScript projects
- `npm test`: unit and component tests through `node --env-file=tsx.env --import tsx --test`
- `npm run build`: all four esbuild bundles (`dist/extension.js`, `dist/companion.js`, `dist/companionBoot.js`, and the webview `media/webview/main.js` + `main.css`)
- `npm run audit`: consistency checks for the RPC surface, CSS classes, settings, commands, theme tokens, and public changelog wording. If the local internal changelog is absent, the changelog version parity check is skipped cleanly.
- `npm run format`: Prettier

## Development scripts

`scripts/` is excluded from the VSIX. Most `*-probe.mjs` files are live checks against an OpenCode daemon or the companion server and are not part of unit tests. Packaging helpers include `gen-third-party-notices.mjs`, `prune-systray.mjs`, `prune-vsix.mjs`, and `generate-tray-icons.ps1`. `gen-third-party-notices.mjs` resolves the shipped package closure from `node_modules` (bundled dependencies plus the verbatim `systray` closure) and writes the full license text of each package to `THIRD-PARTY-NOTICES`; `npm run audit` runs it with `--check` so the file cannot go stale. The visual harness under `scripts/visual/` renders webview components for review and writes ignored screenshots and build outputs.

## Compatibility rules

- Keep the extension ID and the `opencode2.*` settings prefix; users' settings and keybindings depend on them.
- Keep all session directories canonicalized through `canonicalizeDirectory()` before sending them to the server.
- New sessions require a validated model from the catalog.
- Do not reintroduce `Service.ensure()`; its spawn opens a console window on Windows.
- Retries are server-side. Clients observe status and offer manual retry only.
- User-facing text and public docs use plain punctuation, with no em dashes.
