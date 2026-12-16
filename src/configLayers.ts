/**
 * Reading `config.get()` as the daemon's LAYERED config.
 *
 * `config.get()` answers one entry per config DOCUMENT, not a merged object.
 * Measured live on the 2.1.2 daemon (2026-10-21): four rows for one machine,
 * two `{type:"document", path, info}` rows, each carrying its own
 * `info.mcp.servers`, and two `{type:"directory"}` location markers with no
 * `info`. Reading that payload as a flat object therefore always answers `{}`,
 * which is what silently broke the MCP drawer's config prefill (`mcp.serverConfig`
 * reported "No authored config found" for every server) and its Code Mode
 * toggle (`mcp.codemode`'s read returned `{}`, its write threw `Unknown MCP
 * server`).
 *
 * The merge below is what the daemon's layering amounts to for the keys we
 * read. Measured: servers authored in two documents are BOTH visible, so plain
 * objects merge key by key. Not measured: which document wins for the same key
 * authored twice, so the later document read wins rather than an invented
 * authority order (upstream's own rule for policies is that broader config is
 * applied last, which would need a per-document authority this module does not
 * have).
 *
 * Pure and `vscode`-free so it is unit-testable under plain node.
 */

/** True for a JSON object that is not an array and not null. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keys that can mutate a prototype instead of creating an own property. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The `info` of every config DOCUMENT in a `config.get()` payload, in the order
 * the daemon returned them.
 *
 * Accepts the per-document list (with or without its `{data}` wrapper) and also
 * a bare object, which is what a build that answers a single merged document
 * would send, so a shape change does not read as "no config".
 */
export function configDocumentInfos(payload: unknown): Array<Record<string, unknown>> {
  const unwrapped = isPlainObject(payload) && "data" in payload ? payload.data : payload;
  if (Array.isArray(unwrapped)) {
    const out: Array<Record<string, unknown>> = [];
    for (const row of unwrapped) {
      if (!isPlainObject(row)) continue;
      // `type: "directory"` rows are location markers, not authored config.
      if (row.type !== undefined && row.type !== "document") continue;
      if (isPlainObject(row.info)) out.push(row.info);
    }
    return out;
  }
  return isPlainObject(unwrapped) ? [unwrapped] : [];
}

/** Deep copy, so the merged result shares no reference with the payload. */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = cloneValue(nested);
    }
    return out;
  }
  return value;
}

function mergeInto(base: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(next)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const previous = base[key];
    if (isPlainObject(previous) && isPlainObject(value)) mergeInto(previous, value);
    else base[key] = cloneValue(value);
  }
}

/** The config documents merged into one object: objects merge, scalars replace. */
export function mergeConfigLayers(payload: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const info of configDocumentInfos(payload)) mergeInto(out, info);
  return out;
}

/**
 * `mcp.servers` out of merged layers: server name -> authored config. Entries
 * that are not objects are dropped rather than passed through as if they were
 * config.
 */
export function mcpServerEntries(
  layers: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const servers = (layers.mcp as { servers?: unknown } | undefined)?.servers;
  if (!isPlainObject(servers)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (isPlainObject(entry)) out[name] = entry;
  }
  return out;
}
