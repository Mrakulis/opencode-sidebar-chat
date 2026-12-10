/**
 * DOM environment for webview tests.
 *
 * Import this BEFORE any `webview-src` module. `lib/rpc.ts` reads `window` and
 * calls `acquireVsCodeApi()` at import time, so the globals must exist first.
 * Each test file runs in its own process (node:test isolation), so this setup
 * is per file.
 */
import { Window } from "happy-dom";

const win = new Window({ url: "http://localhost/" });
const g = globalThis as unknown as Record<string, unknown>;

/** Assign a global without breaking on Node's getter-only built-ins. */
function define(key: string, value: unknown): void {
  try {
    Object.defineProperty(g, key, { value, configurable: true, writable: true });
  } catch {
    /* read-only host global (e.g. navigator); keep the host's */
  }
}

define("window", win);
define("document", win.document);
define("navigator", win.navigator);
define("location", win.location);
define("HTMLElement", win.HTMLElement);
define("HTMLDivElement", win.HTMLDivElement);
define("Node", win.Node);
define("Event", win.Event);
define("CustomEvent", win.CustomEvent);
define("MessageEvent", win.MessageEvent);
define("getComputedStyle", win.getComputedStyle.bind(win));
define("requestAnimationFrame", win.requestAnimationFrame.bind(win));
define("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
/**
 * happy-dom does not implement `ResizeObserver`, and the feed depends on one for
 * streamed growth. A real webview always has it, so the harness supplies a no-op
 * rather than letting the effect throw; tests that need to drive resizes install
 * their own (see `feedScrollRace.test.ts`).
 */
class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
define("ResizeObserver", NoopResizeObserver);
// React 19 requires this flag for `act` to run without a warning.
define("IS_REACT_ACT_ENVIRONMENT", true);
// The webview bridge is absent under test; a no-op keeps RpcClient's import safe.
define("acquireVsCodeApi", () => ({
  postMessage: () => undefined,
  getState: () => undefined,
  setState: () => undefined,
}));

export {};
