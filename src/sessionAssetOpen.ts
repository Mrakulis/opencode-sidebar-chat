/**
 * Host-side asset opening flow for `assets.open`: resolve the row, then either
 * materialise a blob into the cache or open a local path. The IO is injected so
 * every branch is unit-testable without VS Code or a daemon.
 */

import * as path from "node:path";
import { safeAssetFilename, type SessionAssetRow } from "./sessionAssets";

export interface AssetOpenDeps {
  findAsset(sessionID: string, assetID: string): Promise<SessionAssetRow | undefined>;
  cacheDir(): string;
  exists(filePath: string): Promise<boolean>;
  downloadBlob(
    row: SessionAssetRow & { blobID: string },
    dest: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  statFile(filePath: string): Promise<{ isFile(): boolean } | undefined>;
  openFile(filePath: string): Promise<void>;
}

export interface AssetOpenResult {
  opened: boolean;
  via?: "blob" | "path";
  reason?: "not-found" | "missing-file" | "no-local-content" | "blob-unavailable";
  message?: string;
}

export async function openSessionAsset(
  params: { sessionID: string; assetID: string },
  deps: AssetOpenDeps,
): Promise<AssetOpenResult> {
  const row = await deps.findAsset(params.sessionID, params.assetID);
  if (!row) return { opened: false, reason: "not-found" };
  if (row.blobID) {
    const safeBlob = row.blobID.replace(/[^A-Za-z0-9_-]/g, "_");
    const destDir = path.join(deps.cacheDir(), safeBlob);
    const dest = path.join(destDir, safeAssetFilename(row.name ?? row.path, row.mime));
    let exists = false;
    try {
      exists = await deps.exists(dest);
    } catch {
      exists = false;
    }
    if (!exists) {
      const result = await deps.downloadBlob({ ...row, blobID: row.blobID }, dest);
      if (!result.ok) {
        return { opened: false, reason: "blob-unavailable", message: result.message };
      }
    }
    await deps.openFile(dest);
    return { opened: true, via: "blob" };
  }
  if (row.path && row.environmentID === "local") {
    const stats = await deps.statFile(row.path).catch(() => undefined);
    if (!stats) return { opened: false, reason: "missing-file" };
    if (!stats.isFile()) return { opened: false, reason: "no-local-content" };
    await deps.openFile(row.path);
    return { opened: true, via: "path" };
  }
  return { opened: false, reason: "no-local-content" };
}
