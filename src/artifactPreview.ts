/**
 * Artifact preview composition (2.2.4's static artifacts), deliberately
 * vscode-free so the document it builds is unit-testable.
 *
 * Two facts shape this module:
 *
 * 1. **The host fetches, the platform renders.** `artifacts.get` answers
 *    `{ info, files }` where `files` is a `{[path]: text}` map, so the bytes in
 *    hand are text and the artifact's own credentials never reach a renderer.
 * 2. **An artifact is not one document.** It is a set of files with an entry
 *    point, so a preview has to inline the stylesheets it can resolve rather
 *    than assume a directory on disk exists to serve siblings from.
 *
 * What this module does NOT do: run the artifact's JavaScript. Static artifacts
 * are HTML/CSS/JS, and a preview that executes arbitrary shipped JS inside the
 * extension's own webview is a privilege decision nobody asked for. Scripts are
 * blocked twice - `enableScripts: false` on the panel and `script-src 'none'` in
 * the document - and the banner says so, so a blank-looking artifact is
 * explained instead of mysterious.
 */

/** One artifact as the list route reports it. */
export interface ArtifactInfoLike {
  id: string;
  provider?: string;
  sessionID?: string;
  title?: string;
  entry?: string;
  url?: string;
}

/** The composed preview document and what it managed to inline. */
export interface ArtifactDocument {
  html: string;
  /** Entry file used, when one was found. */
  entry?: string;
  /** How many files the artifact carries. */
  fileCount: number;
  /** Stylesheets inlined into the document. */
  inlined: string[];
  /** Stylesheets referenced but absent from the file map. */
  missing: string[];
}

/** Normalize a map key so `./a.css`, `a.css` and `/a.css` agree. */
function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

/** A copy of the file map with normalized keys, last writer winning. */
export function normalizeFiles(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) {
    const key = normalizePath(path);
    if (!key || typeof text !== "string") continue;
    out[key] = text;
  }
  return out;
}

/**
 * The document to show: the declared entry if it exists, else `index.html`,
 * else the first HTML file. `undefined` means the artifact has no HTML at all
 * (a JS-only or binary artifact), which the caller hands to a browser instead.
 */
export function pickArtifactEntry(
  files: Record<string, string>,
  declared?: string,
): string | undefined {
  const keys = Object.keys(files);
  if (keys.length === 0) return undefined;
  const byLower = new Map(keys.map((key) => [key.toLowerCase(), key]));
  const wanted = declared ? normalizePath(declared) : "";
  if (wanted) {
    const exact = files[wanted] !== undefined ? wanted : byLower.get(wanted.toLowerCase());
    // Only an HTML entry can be previewed as a document; a declared JS/CSS
    // entry falls through to index.html or the first HTML file (and none means
    // the caller hands the artifact to a browser).
    if (exact && /\.html?$/i.test(exact)) return exact;
  }
  const index = byLower.get("index.html") ?? byLower.get("index.htm");
  if (index) return index;
  return keys.find((key) => /\.html?$/i.test(key));
}

/** Escape text for the banner, which is the only server-derived string we emit. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Inline every `<link rel="stylesheet">` whose target is one of the artifact's
 * own files. A tag whose target is missing is left alone and reported, because
 * silently dropping it would make a styled artifact look broken for no visible
 * reason.
 */
function inlineStylesheets(
  html: string,
  files: Record<string, string>,
  baseDir: string,
): { html: string; inlined: string[]; missing: string[] } {
  const inlined: string[] = [];
  const missing: string[] = [];
  const byLower = new Map(Object.keys(files).map((key) => [key.toLowerCase(), key]));
  const resolve = (href: string): string | undefined => {
    const cleaned = normalizePath(href.split(/[?#]/)[0] ?? "");
    if (!cleaned) return undefined;
    const candidates = baseDir ? [normalizePath(`${baseDir}/${cleaned}`), cleaned] : [cleaned];
    for (const candidate of candidates) {
      const hit = files[candidate] !== undefined ? candidate : byLower.get(candidate.toLowerCase());
      if (hit) return hit;
    }
    return undefined;
  };
  const out = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const target = href?.[2] ?? href?.[3] ?? href?.[4] ?? "";
    if (!target) return tag;
    if (/^(https?:|data:|opencode-artifact:)/i.test(target)) return tag;
    const file = resolve(target);
    if (!file) {
      missing.push(target);
      return tag;
    }
    inlined.push(file);
    return `<style data-artifact-file="${escapeHtml(file)}">\n${files[file] ?? ""}\n</style>`;
  });
  return { html: out, inlined, missing };
}

/** Directory of a path, in normalized form (`a/b/c.html` -> `a/b`). */
function dirname(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

/**
 * Compose a self-contained HTML document for a static artifact.
 *
 * Scripts are refused by policy, not by the browser: `script-src 'none'` and the
 * panel's `enableScripts: false` both apply, so this only has to say so in the
 * banner. Everything else (CSS, inline data images) renders.
 */
export function composeArtifactHtml(
  files: Record<string, string>,
  entry: string,
  title: string,
): ArtifactDocument {
  const normalized = normalizeFiles(files);
  const resolvedEntry = pickArtifactEntry(normalized, entry);
  const fileCount = Object.keys(normalized).length;
  if (!resolvedEntry) {
    return {
      html: "",
      fileCount,
      inlined: [],
      missing: [],
    };
  }
  const source = normalized[resolvedEntry] ?? "";
  const { html, inlined, missing } = inlineStylesheets(source, normalized, dirname(resolvedEntry));
  const banner = [
    `<div id="oc2-artifact-banner">`,
    `<strong>${escapeHtml(title)}</strong>`,
    `<span>preview · ${fileCount} file${fileCount === 1 ? "" : "s"} · scripts disabled · `,
    `open in a browser for the full artifact</span>`,
    `</div>`,
  ].join("");
  const bannerStyle = `<style>
#oc2-artifact-banner{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;
display:flex;gap:.6em;align-items:baseline;flex-wrap:wrap;
font:12px/1.5 var(--vscode-font-family,system-ui),system-ui,sans-serif;
padding:6px 10px;background:rgba(20,20,20,.88);color:#e8e8e8;
border-top:1px solid rgba(255,255,255,.16);backdrop-filter:blur(4px)}
#oc2-artifact-banner strong{font-weight:600}
#oc2-artifact-banner span{opacity:.85}
body{padding-bottom:44px}
</style>`;
  // CSP first in <head>: the document is untrusted HTML from the daemon, so the
  // policy must be in place before anything it references is considered.
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; script-src 'none'; form-action 'none'; base-uri 'none'">`;
  const headOpen = /<head\b[^>]*>/i.exec(html);
  let composed: string;
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    composed = `${html.slice(0, at)}${policy}${bannerStyle}${html.slice(at)}`;
  } else {
    // No <head>: put the policy before the body content, which is still early
    // enough for the parser to apply it.
    const bodyOpen = /<body\b[^>]*>/i.exec(html);
    const at = bodyOpen ? bodyOpen.index + bodyOpen[0].length : 0;
    composed = `${html.slice(0, at)}${policy}${bannerStyle}${html.slice(at)}`;
  }
  const bannerAt = composed.toLowerCase().lastIndexOf("</body>");
  composed =
    bannerAt >= 0
      ? `${composed.slice(0, bannerAt)}${banner}${composed.slice(bannerAt)}`
      : `${composed}${banner}`;
  return { html: composed, entry: resolvedEntry, fileCount, inlined, missing };
}
