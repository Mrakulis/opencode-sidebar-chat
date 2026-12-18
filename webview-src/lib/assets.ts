/** Pure display helpers for the Session assets drawer. */

export interface AssetDisplayRow {
  id: string;
  name?: string;
  path?: string;
  key: string;
}

export function assetDisplayName(row: AssetDisplayRow): string {
  const name = row.name?.trim();
  if (name) return name;
  const path = row.path?.trim();
  if (path) {
    const leaf = path.split(/[\\/]/).filter(Boolean).pop();
    if (leaf) return leaf;
  }
  return row.key || row.id;
}

export function formatAssetBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function assetSourceLabel(source: string | undefined): string {
  return source && source.trim() ? source : "asset";
}
