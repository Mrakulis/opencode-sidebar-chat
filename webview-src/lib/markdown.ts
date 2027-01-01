import { marked } from "marked";
import DOMPurify from "dompurify";
import { isFileLikeCode } from "./format";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderDiffBlock(text: string): string {
  const lines = text.split(/\r?\n/);
  // marked may add trailing newline; keep structure but avoid extra empty line
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const htmlLines = lines
    .map((l) => {
      const esc = escapeHtml(l);
      let cls: string;
      if (l.startsWith("@@") || l.startsWith("diff ") || l.startsWith("index ")) cls = "meta";
      else if (l.startsWith("+")) cls = "add";
      else if (l.startsWith("-")) cls = "del";
      else cls = "ctx";
      // preserve empty lines so background still renders
      return `<span class="diff-line ${cls}">${esc || " "}</span>`;
    })
    .join("\n");
  return `<pre class="diff md-diff"><code>${htmlLines}</code></pre>`;
}

/**
 * Wrap a rendered <pre> block with a hover copy button. The click is handled
 * by the delegated markdown handler in Feed.tsx (`.md-copy`), which reads the
 * block's textContent, so no code text rides in an HTML attribute.
 */
export function wrapCodeBlock(inner: string): string {
  return `<div class="md-code"><button class="md-copy" type="button" title="Copy code">copy</button>${inner}</div>`;
}

/**
 * Bounded text -> HTML memo; the feed re-renders on every streamed delta.
 * Entries are LRU (a hit refreshes recency) and bounded by total characters so
 * a long transcript's static parts stay cached instead of thrashing a count cap.
 */
const markdownCache = new Map<string, { html: string; chars: number }>();
const MARKDOWN_CACHE_MAX_CHARS = 1_000_000;
let markdownCacheChars = 0;

function readMarkdownCache(text: string): string | undefined {
  const hit = markdownCache.get(text);
  if (hit === undefined) return undefined;
  markdownCache.delete(text);
  markdownCache.set(text, hit);
  return hit.html;
}

function writeMarkdownCache(text: string, html: string): void {
  if (text.length > MARKDOWN_CACHE_MAX_CHARS) return;
  const previous = markdownCache.get(text);
  if (previous) {
    markdownCacheChars -= previous.chars;
    markdownCache.delete(text);
  }
  markdownCache.set(text, { html, chars: text.length });
  markdownCacheChars += text.length;
  while (markdownCacheChars > MARKDOWN_CACHE_MAX_CHARS && markdownCache.size > 1) {
    const oldest = markdownCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = markdownCache.get(oldest);
    markdownCache.delete(oldest);
    if (entry) markdownCacheChars -= entry.chars;
  }
}

let purifier = DOMPurify;

/**
 * Post-sanitizer hardening for attributes that are never needed from markdown.
 * DOMPurify stays the primary sanitizer; this strips style/event/URI-dangerous
 * attributes as a second layer (and protects environments where DOMPurify's DOM
 * traversal behaves differently, e.g. the test DOM harness).
 */
function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

function disarmSanitizedHtml(html: string): string {
  const withoutDangerousTags = html.replace(
    /<\/?(?:script|iframe|object|embed|applet|base|meta|link|form|input|style)\b[^>]*>/gi,
    "",
  );
  const withoutAttrs = withoutDangerousTags
    .replace(
      /\s(?:style|srcdoc|srcset|ping|formaction|action|background|poster|data)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi,
      "",
    )
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, "");
  return withoutAttrs.replace(
    /\s(href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (match, attr: string, dq?: string, sq?: string, bare?: string) => {
      const value = dq ?? sq ?? bare ?? "";
      const compact = decodeHtmlEntities(value)
        .replace(/[\u0000-\u0020]+/g, "")
        .toLowerCase();
      if (/^(?:javascript|vbscript|file):/.test(compact)) return "";
      if (
        compact.startsWith("data:") &&
        !(
          attr.toLowerCase() === "src" &&
          /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$/.test(compact)
        )
      ) {
        return "";
      }
      return match;
    },
  );
}

/** Markdown -> sanitized HTML. Code blocks keep plain <pre><code> styling. */
export function renderMarkdown(text: string): string {
  const cached = readMarkdownCache(text);
  if (cached !== undefined) return cached;
  const renderer = new marked.Renderer();
  const origCode = renderer.code.bind(renderer) as (...args: unknown[]) => string;
  (renderer as unknown as { code: (...args: unknown[]) => string }).code = (
    ...args: unknown[]
  ): string => {
    let codeText = "";
    let lang: string | undefined;
    let tokenObj: unknown = null;
    if (
      args.length === 1 &&
      typeof args[0] === "object" &&
      args[0] !== null &&
      "text" in (args[0] as Record<string, unknown>)
    ) {
      tokenObj = args[0];
      const t = tokenObj as { text?: unknown; lang?: unknown };
      codeText = typeof t.text === "string" ? t.text : "";
      lang = typeof t.lang === "string" ? t.lang : undefined;
    } else {
      codeText = typeof args[0] === "string" ? (args[0] as string) : "";
      lang = typeof args[1] === "string" ? (args[1] as string) : undefined;
    }
    const normalized = (lang ?? "").trim().toLowerCase();
    if (normalized === "diff" || normalized === "patch") {
      return wrapCodeBlock(renderDiffBlock(codeText));
    }
    if (tokenObj) return wrapCodeBlock(origCode(tokenObj));
    return wrapCodeBlock(origCode(codeText, lang, !!args[2]));
  };
  // Annotate file-like inline `code` so only those look clickable (Feed handleFileClick checks same pattern)
  const origCodespan = renderer.codespan.bind(renderer) as (...args: unknown[]) => string;
  (renderer as unknown as { codespan: (...args: unknown[]) => string }).codespan = (
    ...args: unknown[]
  ): string => {
    let txt = "";
    if (
      args.length === 1 &&
      typeof args[0] === "object" &&
      args[0] !== null &&
      "text" in (args[0] as Record<string, unknown>)
    ) {
      const t = (args[0] as { text?: unknown }).text;
      txt = typeof t === "string" ? t : "";
    } else if (typeof args[0] === "string") {
      txt = args[0] as string;
    }
    const base = origCodespan(...args);
    if (isFileLikeCode(txt)) {
      // inject file-link class: <code> -> <code class="file-link">
      return base.replace("<code>", '<code class="file-link">');
    }
    return base;
  };
  // External links should be identifiable; ensure target is preserved for a11y
  const origLink = renderer.link.bind(renderer) as (...args: unknown[]) => string;
  (renderer as unknown as { link: (...args: unknown[]) => string }).link = (
    ...args: unknown[]
  ): string => {
    const base = origLink(...args);
    // If href is http(s)/mailto/vscode, ensure target blank is present (sanitizer allows it)
    // marked already escapes href; just inject target if missing
    if (
      /href="https?:\/\//i.test(base) ||
      /href="mailto:/i.test(base) ||
      /href="vscode:/i.test(base)
    ) {
      if (!/target=/.test(base)) return base.replace("<a ", '<a target="_blank" rel="noopener" ');
    }
    return base;
  };

  const html = marked.parse(text, {
    async: false,
    gfm: true,
    breaks: true,
    renderer,
  }) as string;
  if (!purifier.isSupported && typeof window !== "undefined") {
    // Module evaluated before a DOM existed (tests / SSR): bind it to window now.
    purifier = (DOMPurify as unknown as (root: unknown) => typeof DOMPurify)(window);
  }
  const sanitized = purifier.sanitize(html, {
    FORBID_TAGS: ["style", "input", "form"],
    // Markdown never needs author-supplied inline styles, and allowing them
    // lets a message paint a full-viewport overlay over the transcript.
    FORBID_ATTR: ["style"],
    ADD_ATTR: ["target", "class", "type"],
  });
  const safe = disarmSanitizedHtml(sanitized);
  writeMarkdownCache(text, safe);
  return safe;
}
