/**
 * Side threads (OpenCode 2.7.0, `session.side`, behind the `side_threads`
 * experimental flag): persistent follow-up conversations forked from a
 * session's context. The three routes live under
 * `/api/experimental/session/{id}/side` (POST create, GET list) and
 * `/api/experimental/session/{id}/side/metadata` (GET).
 *
 * Pure normalisers so both the wrapped (`{ data }`) and bare response shapes
 * are pinned by tests, and an older daemon (404/405) or a flag-off daemon
 * (403/503) reads as "not available here" instead of a crash.
 */

export interface SideThreadSummary {
  id: string;
  title?: string;
  directory?: string;
  created?: number;
  updated?: number;
}

export interface SideThreadMetadata {
  mainSessionID: string;
  agent?: string;
  model?: { id?: string; providerID?: string };
}

export interface SideThreadFailure {
  ok: false;
  unsupported?: true;
  message: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A session row, whether the route wraps it in `{ data }` or answers bare. */
function rowOf(value: unknown): Record<string, unknown> | undefined {
  const object = asRecord(value);
  if (!object) return undefined;
  const wrapped = asRecord(object.data);
  if (wrapped) return wrapped;
  return object;
}

export function normalizeSideThread(value: unknown): SideThreadSummary | undefined {
  const row = rowOf(value);
  if (!row) return undefined;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) return undefined;
  const summary: SideThreadSummary = { id };
  if (typeof row.title === "string" && row.title.trim()) summary.title = row.title.trim();
  const location = asRecord(row.location);
  if (location && typeof location.directory === "string" && location.directory) {
    summary.directory = location.directory;
  }
  const time = asRecord(row.time);
  if (time) {
    if (typeof time.created === "number" && Number.isFinite(time.created)) {
      summary.created = time.created;
    }
    if (typeof time.updated === "number" && Number.isFinite(time.updated)) {
      summary.updated = time.updated;
    }
  }
  return summary;
}

/** `GET .../side`: newest first, bare array or `{ data: [...] }`. */
export function normalizeSideList(raw: unknown): SideThreadSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.data)
      ? (asRecord(raw)?.data as unknown[])
      : [];
  return list.flatMap((entry) => {
    const row = normalizeSideThread(entry);
    return row ? [row] : [];
  });
}

/**
 * `GET .../side/metadata`: the main session of a side thread, or null for an
 * ordinary session or fork. An absent route also reads as null.
 */
export function normalizeSideMetadata(raw: unknown): SideThreadMetadata | null {
  const outer = asRecord(raw);
  if (!outer) return null;
  // `{ data: null }` is a valid "not a side thread" answer.
  const inner = "data" in outer ? outer.data : outer;
  if (inner === null) return null;
  const row = asRecord(inner);
  if (!row) return null;
  const mainSessionID = typeof row.mainSessionID === "string" ? row.mainSessionID.trim() : "";
  if (!mainSessionID) return null;
  const metadata: SideThreadMetadata = { mainSessionID };
  if (typeof row.agent === "string" && row.agent.trim()) metadata.agent = row.agent.trim();
  const model = asRecord(row.model);
  if (model) {
    const id = typeof model.id === "string" ? model.id : undefined;
    const providerID = typeof model.providerID === "string" ? model.providerID : undefined;
    if (id || providerID)
      metadata.model = { ...(id ? { id } : {}), ...(providerID ? { providerID } : {}) };
  }
  return metadata;
}

function errorMessageFromBody(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    const nested = asRecord(parsed.error);
    if (nested && typeof nested.message === "string" && nested.message.trim()) {
      return nested.message.trim();
    }
  } catch {
    const plain = bodyText.trim();
    if (plain && !/^404 page not found$/i.test(plain)) return plain.slice(0, 300);
  }
  return undefined;
}

/** Map a failed create response to the sentence the panel shows. */
export function sideCreateFailure(status: number, bodyText: string): SideThreadFailure {
  const message = errorMessageFromBody(bodyText);
  if (status === 404 || status === 405) {
    if (message) return { ok: false, message };
    return {
      ok: false,
      unsupported: true,
      message: "Side threads need OpenCode 2.7.0 or newer (with the side_threads flag enabled).",
    };
  }
  if (status === 403 || status === 503) {
    return {
      ok: false,
      message:
        message ??
        "Side threads are not enabled on this server. Enable the side_threads flag and reload the configuration.",
    };
  }
  return { ok: false, message: message ?? `The daemon refused that side thread (HTTP ${status}).` };
}

export const SIDE_THREADS_UNAVAILABLE =
  "Side threads are not available on this server. They need OpenCode 2.7.0 or newer with the side_threads flag enabled.";
