/**
 * MCP resource content and MCP app-call result shaping, kept vscode-free so
 * the normalisers and the preview document are unit-testable.
 *
 * The MCP app routes (2.5.0, behind `experimental.mcp_apps`) answer content
 * that can be text, blobs or `ui://` HTML. A preview is composed with scripts
 * disabled twice (the host's panel has `enableScripts: false`, and the document
 * carries `script-src 'none'`); HTML parts are embedded in a sandboxed `srcdoc`
 * iframe so their markup cannot escape the preview document.
 */

export type McpResourceContentPart =
  | { type: "text"; uri?: string; text: string; mimeType?: string }
  | { type: "blob"; uri?: string; blob: string; mimeType?: string };

export interface McpResourceContent {
  server: string;
  uri: string;
  contents: McpResourceContentPart[];
}

export interface McpAppCallResult {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `GET/POST .../app/resource` answered `{ data: McpResourceContent }` or bare. */
export function normalizeMcpResourceContent(
  raw: unknown,
  fallback?: { server?: string; uri?: string },
): McpResourceContent | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  const inner = outer.data !== undefined ? asRecord(outer.data) : outer;
  if (!inner) return undefined;
  const partsRaw = Array.isArray(inner.contents) ? inner.contents : [];
  const contents: McpResourceContentPart[] = [];
  for (const entry of partsRaw) {
    const part = asRecord(entry);
    if (!part) continue;
    const uri = typeof part.uri === "string" ? part.uri : undefined;
    const mimeType = typeof part.mimeType === "string" ? part.mimeType : undefined;
    if (part.type === "text" && typeof part.text === "string") {
      contents.push({
        type: "text",
        ...(uri ? { uri } : {}),
        text: part.text,
        ...(mimeType ? { mimeType } : {}),
      });
    } else if (part.type === "blob" && typeof part.blob === "string") {
      contents.push({
        type: "blob",
        ...(uri ? { uri } : {}),
        blob: part.blob,
        ...(mimeType ? { mimeType } : {}),
      });
    }
  }
  const server = typeof inner.server === "string" ? inner.server : (fallback?.server ?? "");
  const uri = typeof inner.uri === "string" ? inner.uri : (fallback?.uri ?? "");
  return { server, uri, contents };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isImageMime(mime: string | undefined): boolean {
  return typeof mime === "string" && /^image\/[a-z0-9.+-]+$/i.test(mime);
}

function renderPart(part: McpResourceContentPart): string {
  if (part.type === "blob") {
    const mime = part.mimeType ?? "application/octet-stream";
    if (isImageMime(mime)) {
      return `<figure class="media"><img alt="${escapeHtml(part.uri ?? "MCP image")}" src="data:${escapeHtml(mime)};base64,${escapeHtml(part.blob)}"></figure>`;
    }
    return `<pre class="binary">[binary ${escapeHtml(mime)} content, ${part.blob.length} base64 characters]</pre>`;
  }
  const mime = (part.mimeType ?? "").toLowerCase();
  if (mime.includes("text/html") || part.uri?.startsWith("ui://")) {
    return `<iframe class="mcp-html" sandbox="" title="${escapeHtml(part.uri ?? "MCP resource preview")}" srcdoc="${escapeHtml(part.text)}"></iframe>`;
  }
  return `<pre class="text">${escapeHtml(part.text)}</pre>`;
}

/** Self-contained preview document for one resource, scripts blocked. */
export function composeMcpResourceHtml(resource: McpResourceContent, title?: string): string {
  const heading = title?.trim() || resource.uri || resource.server || "MCP resource";
  const body = resource.contents.map(renderPart).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'self' data:; script-src 'none'; form-action 'none'; base-uri 'none'" />
<title>${escapeHtml(heading)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: Canvas; color: CanvasText; }
  header { margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid color-mix(in srgb, CanvasText 18%, transparent); }
  h1 { margin: 0 0 4px; font-size: 16px; }
  .meta { font-size: 12px; opacity: 0.72; overflow-wrap: anywhere; }
  .banner { margin: 0 0 12px; padding: 8px 10px; border-radius: 6px; background: color-mix(in srgb, CanvasText 7%, transparent); font-size: 12px; opacity: 0.85; }
  pre { margin: 0 0 12px; padding: 12px; border-radius: 6px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: color-mix(in srgb, CanvasText 6%, transparent); }
  .mcp-html { display: block; width: 100%; min-height: 480px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 6px; background: white; }
  .media { margin: 0 0 12px; }
  .media img { max-width: 100%; height: auto; border-radius: 6px; }
  .binary { opacity: 0.75; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(heading)}</h1>
  <div class="meta">${escapeHtml(resource.server)}${resource.uri ? ` · ${escapeHtml(resource.uri)}` : ""}</div>
</header>
<p class="banner">Read-only MCP resource preview. Scripts are disabled.</p>
${body || `<pre class="text">This resource reported no contents.</pre>`}
</body>
</html>`;
}

export interface McpRouteFailure {
  ok: false;
  unsupported?: true;
  message: string;
}

/** Map a failed MCP app route call to a sentence the drawer can show. */
export function mcpAppFailure(status: number, bodyText: string): McpRouteFailure {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim())
      message = parsed.message.trim();
  } catch {
    const plain = bodyText.trim();
    if (plain && !/^404 page not found$/i.test(plain)) message = plain.slice(0, 300);
  }
  if (status === 404 || status === 405) {
    if (message) return { ok: false, message };
    return {
      ok: false,
      unsupported: true,
      message:
        "MCP resources and app tools need OpenCode 2.5.0 or newer with the experimental.mcp_apps flag enabled.",
    };
  }
  if (status === 403 || status === 503) {
    return {
      ok: false,
      message:
        message ??
        "MCP apps are not enabled on this server. Enable experimental.mcp_apps and reload the configuration.",
    };
  }
  return { ok: false, message: message ?? `The daemon refused that MCP request (HTTP ${status}).` };
}

/** `POST .../app/call` answered `{ data: McpAppCallResult }` or bare. */
export function normalizeMcpAppCallResult(raw: unknown): McpAppCallResult | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  const inner = outer.data !== undefined ? asRecord(outer.data) : outer;
  if (!inner) return undefined;
  const content: Array<Record<string, unknown>> = Array.isArray(inner.content)
    ? inner.content.flatMap((item) => {
        const row = asRecord(item);
        return row ? [row] : [];
      })
    : [];
  return {
    isError: inner.isError === true,
    content,
    ...(inner.structuredContent !== undefined
      ? { structuredContent: inner.structuredContent }
      : {}),
  };
}
