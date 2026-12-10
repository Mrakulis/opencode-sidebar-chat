/**
 * Normalizer for environment-secret summaries (2.5.1 `GET
 * /api/experimental/secret`), measured live by
 * `scripts/context-routes-probe.mjs`: the list answers `{ data:
 * EnvSecretSummary[] }`, and a summary carries name/scope and NO value.
 *
 * Only allowlisted fields are copied row by row, so a value field could not
 * cross into the webview even if a future daemon started sending one, the
 * same discipline `apiAdapter` applies to credential secrets. Accepts the
 * `{data}` envelope or a bare array: builds differ on the envelope and the
 * list code normalizes both elsewhere too.
 */

export type SecretScope = "global" | "project";

export interface SecretRow {
  id?: string;
  name: string;
  scope: SecretScope;
  projectID?: string;
  timeCreated?: number;
  timeUpdated?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function timeField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Secret summaries with no name dropped; an unknown scope reads as global. */
export function secretRows(raw: unknown): SecretRow[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.data)
      ? (asRecord(raw) as { data: unknown[] }).data
      : [];
  const rows: SecretRow[] = [];
  for (const entry of list) {
    const r = asRecord(entry);
    const name = typeof r?.name === "string" && r.name.length > 0 ? r.name : undefined;
    if (!name) continue;
    rows.push({
      ...(typeof r?.id === "string" && r.id.length > 0 ? { id: r.id } : {}),
      name,
      scope: r?.scope === "project" ? "project" : "global",
      ...(typeof r?.projectID === "string" && r.projectID.length > 0
        ? { projectID: r.projectID }
        : {}),
      ...(timeField(r?.timeCreated) !== undefined
        ? { timeCreated: timeField(r?.timeCreated) }
        : {}),
      ...(timeField(r?.timeUpdated) !== undefined
        ? { timeUpdated: timeField(r?.timeUpdated) }
        : {}),
    });
  }
  return rows;
}
