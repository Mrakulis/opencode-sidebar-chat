/**
 * Session inbox helpers.
 *
 * The V2 session inbox is a union of `user | synthetic | compaction | move`.
 * Only user items are genuine follow-ups. Keep this module browser-safe: it is
 * imported by both React and node tests and must not depend on VS Code.
 */

export type FollowUpDelivery = "steer" | "queue";

export interface FollowUpMention {
  start: number;
  end: number;
  text: string;
}

export interface FollowUpFile {
  uri: string;
  name?: string;
  mime?: string;
  description?: string;
  mention?: FollowUpMention;
}

export interface FollowUpAgent {
  name: string;
  mention?: FollowUpMention;
}

export interface FollowUpSkill {
  id: string;
  mention?: FollowUpMention;
}

export interface FollowUpItem {
  id: string;
  type?: string;
  delivery: FollowUpDelivery;
  /** Text shown to the user, normally metadata.displayText when present. */
  text: string;
  /** Model-visible prompt text, including hidden notes appended after displayText. */
  modelText: string;
  files: FollowUpFile[];
  agents: FollowUpAgent[];
  skills: FollowUpSkill[];
  metadata?: Record<string, unknown>;
  /** Server admission time when supplied; used only as a stable display fallback. */
  time?: number;
}

/** Normalize the server's delivery string for the two supported modes. */
export function inboxDelivery(value: unknown): FollowUpDelivery {
  return value === "steer" ? "steer" : "queue";
}

/** True when an `inbox.list` row is a real pending user follow-up. */
export function isUserInboxItem(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const type = (row as { type?: unknown }).type;
  // Older servers may omit `type`; treat a missing type as a user message.
  return type === undefined || type === null || type === "user";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function mention(value: unknown): FollowUpMention | undefined {
  const row = record(value);
  if (
    !row ||
    typeof row.start !== "number" ||
    !Number.isFinite(row.start) ||
    typeof row.end !== "number" ||
    !Number.isFinite(row.end) ||
    typeof row.text !== "string"
  )
    return undefined;
  return { start: row.start, end: row.end, text: row.text };
}

function dataUri(data: unknown, mime: unknown): string | undefined {
  if (typeof data !== "string" || data.length === 0) return undefined;
  if (data.startsWith("data:")) return data;
  return `data:${typeof mime === "string" && mime ? mime : "application/octet-stream"};base64,${data}`;
}

function file(value: unknown): FollowUpFile | undefined {
  const row = record(value);
  if (!row) return undefined;
  const source = record(row.source);
  const uri =
    typeof row.uri === "string"
      ? row.uri
      : source?.type === "uri" && typeof source.uri === "string"
        ? source.uri
        : source?.type === "inline"
          ? dataUri(row.data, row.mime)
          : undefined;
  if (!uri) return undefined;
  return {
    uri,
    ...(typeof row.name === "string" ? { name: row.name } : {}),
    ...(typeof row.mime === "string" ? { mime: row.mime } : {}),
    ...(typeof row.description === "string" ? { description: row.description } : {}),
    ...(mention(row.mention) ? { mention: mention(row.mention) } : {}),
  };
}

function files(value: unknown): FollowUpFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = file(entry);
    return parsed ? [parsed] : [];
  });
}

function agents(value: unknown): FollowUpAgent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = record(entry);
    if (!row || typeof row.name !== "string") return [];
    const at = mention(row.mention);
    return [{ name: row.name, ...(at ? { mention: at } : {}) }];
  });
}

function skills(value: unknown): FollowUpSkill[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = record(entry);
    if (!row || typeof row.id !== "string") return [];
    const at = mention(row.mention);
    return [{ id: row.id, ...(at ? { mention: at } : {}) }];
  });
}

/** Normalize one raw user inbox row into the shape every inbox surface uses. */
export function toFollowUpItem(value: unknown): FollowUpItem | undefined {
  if (!isUserInboxItem(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id.length === 0) return undefined;
  const payload = record(row.payload) ?? {};
  const metadata = record(payload.metadata);
  const modelText = typeof payload.text === "string" ? payload.text : "";
  const display = typeof metadata?.displayText === "string" ? metadata.displayText : modelText;
  const created = record(row.time)?.created;
  return {
    id: row.id,
    type: typeof row.type === "string" ? row.type : undefined,
    delivery: inboxDelivery(row.delivery),
    text: display,
    modelText,
    files: files(payload.files),
    agents: agents(payload.agents),
    skills: skills(payload.skills),
    ...(metadata ? { metadata } : {}),
    ...(typeof created === "number" && Number.isFinite(created) ? { time: created } : {}),
  };
}

/** Normalize a list response while preserving server admission order. */
export function toFollowUpItems(value: unknown): FollowUpItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const item = toFollowUpItem(row);
    return item ? [item] : [];
  });
}

function relocateMention(
  at: FollowUpMention | undefined,
  text: string,
): FollowUpMention | undefined {
  if (!at) return undefined;
  const start = text.indexOf(at.text);
  if (start < 0) return undefined;
  return { start, end: start + at.text.length, text: at.text };
}

export interface EditedFollowUp {
  text: string;
  files: FollowUpFile[];
  agents: FollowUpAgent[];
  skills: FollowUpSkill[];
  metadata?: Record<string, unknown>;
}

/**
 * Build the model-visible replacement payload from edited display text/files.
 * Hidden review-note suffixes, metadata, and still-present structured mentions
 * survive the edit. The caller supplies the host-safe URI form of attachments.
 */
export function buildEditedFollowUp(
  original: FollowUpItem,
  text: string,
  editedFiles: FollowUpFile[],
): EditedFollowUp {
  const notes =
    original.text && original.modelText.startsWith(original.text)
      ? original.modelText.slice(original.text.length)
      : "";
  return {
    text: text + notes,
    files: editedFiles.map((entry) => {
      const at = relocateMention(entry.mention, text);
      return { ...entry, ...(at ? { mention: at } : { mention: undefined }) };
    }),
    agents: original.agents.flatMap((entry) => {
      const at = relocateMention(entry.mention, text);
      return at ? [{ name: entry.name, mention: at }] : [];
    }),
    skills: original.skills.flatMap((entry) => {
      const at = relocateMention(entry.mention, text);
      return at ? [{ id: entry.id, mention: at }] : [];
    }),
    ...(original.metadata
      ? { metadata: { ...original.metadata, displayText: text } }
      : { metadata: { displayText: text } }),
  };
}
