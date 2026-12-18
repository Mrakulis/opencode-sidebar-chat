/**
 * Pure normalization for the 2.6.0 session asset index
 * (`GET /api/experimental/session/{id}/asset`).
 *
 * The locked client has no `SessionAsset*` types and the route is experimental
 * and off by default. The host allowlists every field before it crosses the RPC
 * boundary, and validates query filters rather than passing webview strings on.
 */

import * as os from "node:os";
import * as path from "node:path";

export const ASSET_TYPES = ["image", "video", "audio", "document"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const ASSET_SOURCES = ["user", "tool", "generated", "reply", "written"] as const;
export type AssetSource = (typeof ASSET_SOURCES)[number];

export interface SessionAssetRow {
  id: string;
  messageID: string;
  callID?: string;
  source: AssetSource;
  type: AssetType;
  mime: string;
  name?: string;
  key: string;
  blobID?: string;
  path?: string;
  environmentID?: string;
  bytes?: number;
  size?: { width: number; height: number };
  durationMs?: number;
  text?: string;
  time: { created: number; updated: number };
}

export interface SessionAssetCounts {
  image: number;
  video: number;
  audio: number;
  document: number;
}

export interface NormalizedAssetList {
  rows: SessionAssetRow[];
  cursor?: string;
  counts?: SessionAssetCounts;
}

type Row = Record<string, unknown>;

function asRecord(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isType(value: string): value is AssetType {
  return (ASSET_TYPES as readonly string[]).includes(value);
}

function isSource(value: string): value is AssetSource {
  return (ASSET_SOURCES as readonly string[]).includes(value);
}

function normalizeRow(value: unknown): SessionAssetRow | undefined {
  const row = asRecord(value);
  if (!row) return undefined;
  const id = str(row.id);
  const messageID = str(row.messageID);
  const source = str(row.source);
  const type = str(row.type);
  const mime = str(row.mime);
  const key = str(row.key);
  const time = asRecord(row.time);
  const created = finite(time?.created);
  const updated = finite(time?.updated);
  if (!id || !messageID || !source || !isSource(source) || !type || !isType(type)) {
    return undefined;
  }
  if (!mime || !key || created === undefined || updated === undefined) return undefined;
  const out: SessionAssetRow = {
    id,
    messageID,
    source,
    type,
    mime,
    key,
    time: { created, updated },
  };
  const callID = str(row.callID);
  if (callID) out.callID = callID;
  const name = str(row.name);
  if (name) out.name = name;
  const blobID = str(row.blobID);
  if (blobID) out.blobID = blobID;
  const assetPath = str(row.path);
  if (assetPath) out.path = assetPath;
  const environmentID = str(row.environmentID);
  if (environmentID) out.environmentID = environmentID;
  const bytes = finite(row.bytes);
  if (bytes !== undefined) out.bytes = bytes;
  const size = asRecord(row.size);
  const width = finite(size?.width);
  const height = finite(size?.height);
  if (width !== undefined && height !== undefined) out.size = { width, height };
  const durationMs = finite(row.durationMs);
  if (durationMs !== undefined) out.durationMs = durationMs;
  const text = str(row.text);
  if (text) out.text = text;
  return out;
}

function normalizeCounts(value: unknown): SessionAssetCounts | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const image = finite(record.image);
  const video = finite(record.video);
  const audio = finite(record.audio);
  const document = finite(record.document);
  if (image === undefined || video === undefined || audio === undefined || document === undefined) {
    return undefined;
  }
  return { image, video, audio, document };
}

/** Normalize the route's answer (bare or nested `{data}` envelope). */
export function normalizeSessionAssets(raw: unknown): NormalizedAssetList {
  const record = asRecord(raw);
  const wrapped = record && asRecord(record.data);
  const container = wrapped ?? record;
  if (!container) return { rows: [] };
  const list = container.data;
  if (!Array.isArray(list)) return { rows: [] };
  const rows: SessionAssetRow[] = [];
  for (const entry of list) {
    const row = normalizeRow(entry);
    if (row) rows.push(row);
  }
  const cursorRecord = asRecord(container.cursor);
  const cursor = str(cursorRecord?.next);
  const counts = normalizeCounts(container.counts);
  return {
    rows,
    ...(cursor ? { cursor } : {}),
    ...(counts ? { counts } : {}),
  };
}

export type AssetListResult =
  | ({ available: true } & NormalizedAssetList)
  | { available: false; reason: "disabled" | "unsupported"; message?: string };

/**
 * Turn the asset list route's status/body into the RPC result. A 200 body that
 * is not JSON is an error, never an empty success: rendering "no assets" for an
 * unreadable response hides the failure.
 */
export function parseAssetListResponse(status: number, bodyText: string): AssetListResult {
  if (status >= 200 && status < 300) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new Error("The daemon returned an unreadable asset list.");
    }
    return { available: true, ...normalizeSessionAssets(parsed) };
  }
  let message: string | undefined;
  let service: string | undefined;
  try {
    const body = JSON.parse(bodyText) as { message?: unknown; service?: unknown };
    if (typeof body.message === "string" && body.message.trim()) message = body.message.trim();
    if (typeof body.service === "string") service = body.service;
  } catch {
    /* non-JSON error */
  }
  if (
    status === 503 &&
    (service === "session_asset" || /session assets/i.test(message ?? ""))
  ) {
    return {
      available: false,
      reason: "disabled",
      message: message ?? "Session assets are off on this daemon.",
    };
  }
  if (status === 404) return { available: false, reason: "unsupported" };
  throw new Error(message ?? `daemon answered HTTP ${status}`);
}

export interface AssetListParams {
  sessionID: string;
  type?: AssetType;
  source?: AssetSource;
  limit?: number;
  cursor?: string;
}

/** Validate RPC list params; invalid filters are dropped, a missing id throws. */
export function parseAssetListParams(params: unknown): AssetListParams {
  const p = asRecord(params);
  const sessionID = str(p?.sessionID)?.trim();
  if (!sessionID) throw new Error("rpc: assets.list requires 'sessionID'");
  const out: AssetListParams = { sessionID };
  const type = str(p?.type);
  if (type && isType(type)) out.type = type;
  const source = str(p?.source);
  if (source && isSource(source)) out.source = source;
  const limit = finite(p?.limit);
  if (limit !== undefined && limit > 0) out.limit = Math.min(Math.max(1, Math.floor(limit)), 200);
  const cursor = str(p?.cursor);
  if (cursor) out.cursor = cursor;
  return out;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "application/zip": ".zip",
};

/** Safe leaf filename for the asset download cache; never contains separators. */
export function safeAssetFilename(name: string | undefined, mime: string): string {
  const raw = (name ?? "").trim().split(/[\\/]/).pop() ?? "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  const fallbackExt = MIME_EXTENSIONS[mime.split(";")[0]?.trim().toLowerCase() ?? ""] ?? ".bin";
  if (!cleaned) return `asset${fallbackExt}`;
  if (/\.[A-Za-z0-9]{1,8}$/.test(cleaned)) return cleaned;
  return `${cleaned}${fallbackExt}`;
}

export function assetCacheDir(tmpdir: string = os.tmpdir()): string {
  return path.join(tmpdir, "opencode-asset-cache");
}
