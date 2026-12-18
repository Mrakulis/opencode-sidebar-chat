/**
 * Pure helpers for the 2.6.0 speech and transcription surfaces.
 *
 * `model.list` rows carry `type: "speech" | "transcription"`, but the locked
 * 2.1.4 types neither name those fields nor offer a `types` filter. The host
 * spreads the live row and filters here; the webview only sees the small
 * allowlisted option lists.
 */

export interface SpeechModelOption {
  providerID: string;
  id: string;
  name: string;
}

export interface SpeechCatalog {
  speech: SpeechModelOption[];
  transcription: SpeechModelOption[];
}

export interface SpeechModelRef {
  providerID: string;
  id: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Split enabled model.list rows into speech and transcription catalogs. */
export function parseSpeechCatalog(rows: unknown): SpeechCatalog {
  const container = asRecord(rows);
  const list = Array.isArray(rows) ? rows : Array.isArray(container?.data) ? container.data : [];
  const speech: SpeechModelOption[] = [];
  const transcription: SpeechModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const row = asRecord(entry);
    if (!row || row.enabled === false) continue;
    const providerID = stringField(row, "providerID");
    const id = stringField(row, "modelID") ?? stringField(row, "id");
    const type = stringField(row, "type");
    if (!providerID || !id || (type !== "speech" && type !== "transcription")) continue;
    const key = `${providerID}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const option: SpeechModelOption = {
      providerID,
      id,
      name: stringField(row, "name") ?? id,
    };
    if (type === "speech") speech.push(option);
    else transcription.push(option);
  }
  return { speech, transcription };
}

/** The exact requested model, or the first option when none was requested. */
export function resolveSpeechModel(
  options: readonly SpeechModelOption[],
  requested?: SpeechModelRef,
): SpeechModelOption | undefined {
  if (!requested) return options[0];
  return options.find(
    (option) => option.providerID === requested.providerID && option.id === requested.id,
  );
}

/** Parse a webview model reference, rejecting malformed shapes. */
export function parseModelRef(value: unknown): SpeechModelRef | undefined {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value);
  const providerID = record ? stringField(record, "providerID") : undefined;
  const id = record ? stringField(record, "id") : undefined;
  if (!providerID || !id) {
    throw new Error("rpc: model must be { providerID, id } with non-empty strings");
  }
  return { providerID, id };
}

/** Body for POST /api/experimental/generate/speech. */
export function buildSpeechBody(
  model: SpeechModelRef,
  text: string,
  voice?: string,
): Record<string, unknown> {
  const v = voice?.trim();
  return {
    model: { providerID: model.providerID, id: model.id },
    text,
    ...(v ? { voice: v } : {}),
  };
}

function tagSentence(tag: string): string {
  const words = tag
    .replace(/Error$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words || "an error";
}

/** User-facing error sentence from a daemon error response. */
export function speechErrorText(status: number, bodyText: string): string {
  const raw = bodyText.trim();
  if (!raw) return `HTTP ${status}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.slice(0, 400);
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as { message?: unknown; error?: unknown; field?: unknown; _tag?: unknown };
    const field =
      typeof record.field === "string" && record.field.trim()
        ? ` (field: ${record.field.trim()})`
        : "";
    if (typeof record.message === "string" && record.message.trim()) {
      return `${record.message.trim()}${field}`;
    }
    if (typeof record.error === "string" && record.error.trim()) {
      return `${record.error.trim()}${field}`;
    }
    if (typeof record._tag === "string" && record._tag.trim()) {
      return `The speech service reported ${tagSentence(record._tag.trim())}.`;
    }
    return `The speech service refused the request (HTTP ${status}).`;
  }
  return `The speech service refused the request (HTTP ${status}).`;
}
