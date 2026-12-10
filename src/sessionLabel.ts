/**
 * Human label for a session in notifications: `"<title> • <folder>"`.
 *
 * Port of the Android companion's `core/notify/SessionLabel.kt` (v0.6.65):
 * agent finished/failed + permission toasts previously defaulted to a bare
 * session id, which is useless with several sessions running. The title and
 * `location.directory` come from the `session.get` lookup the caller already
 * performs — these helpers only format. The short session id remains the
 * fallback for untitled sessions only.
 *
 * Vscode-free so node tests can import it (same pattern as listenConfig.ts).
 */

/** Last path segment of a session directory, tolerant of `\` separators and trailing slashes. */
export function folderLeaf(directory: string | undefined | null): string | undefined {
  const trimmed = directory?.trim().replace(/[/\\]+$/, "");
  if (!trimmed) return undefined;
  const leaf = trimmed.split("/").pop()?.split("\\").pop()?.trim();
  return leaf ? leaf : undefined;
}

/** Short session id for fallback display (matches UsageDrawer's 8-char convention). */
export function shortSessionId(sessionID: string | undefined | null): string {
  return sessionID?.slice(0, 8) ?? "";
}

export function sessionLabel(
  title: string | undefined | null,
  directory: string | undefined | null,
  fallbackId: string | undefined | null,
): string {
  const name = title?.trim() ? (title as string).trim() : shortSessionId(fallbackId);
  const folder = folderLeaf(directory);
  if (name && folder) return `${name} • ${folder}`;
  if (name) return name;
  return folder ?? "";
}
