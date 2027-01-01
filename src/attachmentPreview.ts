/**
 * Attachment preview planning: the pure decisions behind the host's
 * `attachment.preview` RPC. Kept vscode-free so plain node tests can load it
 * (same pattern as `src/directory.ts` and `src/diffPatch.ts`).
 *
 * Why the host does this at all: the webview cannot load a `file:` URL — its
 * CSP allows only the webview resource root and `data:` — so an attachment saved
 * to a temp file renders as a broken image. The host reads a bounded slice and
 * hands back either an inline `data:` image or text. Every cap here exists so a
 * single preview can never blow up the postMessage channel.
 */

/** Inline image cap: base64 inflates ~4/3, so ~5.3MB crosses the bridge. */
export const PREVIEW_IMAGE_MAX_BYTES = 4_000_000;
/** Text cap: enough for a source file, small enough to render in a <pre>. */
export const PREVIEW_TEXT_MAX_BYTES = 64_000;

/** Why a preview was skipped (surfaced so the chip can offer "open instead"). */
export type AttachmentPreviewSkip =
  "remote" | "too-large" | "binary" | "unreadable" | "outside-workspace";

/** Wire result of `attachment.preview` (host -> webview). */
export type AttachmentPreviewResult =
  | { kind: "image"; dataUrl: string; path: string }
  | { kind: "text"; text: string; truncated: boolean; path: string }
  | { kind: "folder"; path: string }
  | { kind: "none"; reason: AttachmentPreviewSkip; path?: string };

/** What the host should do before it touches disk. */
export type AttachmentPreviewPlan =
  | { kind: "image"; mime: string }
  | { kind: "text" }
  | { kind: "folder" }
  | { kind: "none"; reason: AttachmentPreviewSkip };

/** Image extensions the host can inline (svg renders as an image, not text). */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
};

/**
 * Recognized text/source extensions, used when the OS mime is empty or generic.
 * Mirrors `webview-src/lib/attachments.ts` so host and UI agree on what is text.
 */
const TEXT_EXT_RE =
  /\.(svg|md|markdown|csv|tsv|log|txt|xml|yaml|yml|toml|ini|cfg|env|js|mjs|cjs|ts|tsx|jsx|py|java|kt|kts|go|rs|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|ps1|sql|json)$/i;

/** Lowercased extension without the dot; "" for dotfiles and extension-less names. */
export function extensionOf(name: string): string {
  const base = (name.split(/[?#]/, 1)[0] ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * The image mime to inline, or undefined when the file is not an image.
 * Prefers an explicit `image/*` mime, falls back to the extension.
 */
export function imageMimeFor(name: string, mime?: string): string | undefined {
  const m = (mime ?? "").trim().toLowerCase();
  if (m.startsWith("image/")) return m;
  return IMAGE_MIME_BY_EXT[extensionOf(name)];
}

/** True when the host should read this file's bytes as UTF-8 text. */
export function isTextPreviewable(name: string, mime?: string): boolean {
  const m = (mime ?? "").trim().toLowerCase();
  if (m) {
    if (m.startsWith("text/")) return true;
    if (m === "application/json" || m === "application/xml" || m === "application/yaml")
      return true;
    // An explicit binary/image/audio/video mime wins over the extension.
    if (m.startsWith("image/") || m.startsWith("audio/") || m.startsWith("video/")) return false;
    if (m === "application/pdf") return false;
  }
  const ext = extensionOf(name);
  // No extension and no discriminating mime (e.g. "Makefile") is text to V2.
  if (!ext) return m === "" || m === "application/octet-stream";
  return TEXT_EXT_RE.test(name);
}

/**
 * The hash of a daemon media reference (`/api/experimental/media/{hash}`, 2.2.0,
 * opt-in `experimental.media_blob`) or undefined for any other URI. A tool's
 * `file` content can hand the webview one of these instead of a data URL or a
 * host path; the webview has no daemon auth, so the host resolves it by fetching
 * the bytes itself and inlining them like any other local attachment.
 */
export function mediaHashFromUri(uri: string): string | undefined {
  if (typeof uri !== "string") return undefined;
  const raw = uri.trim();
  if (!raw) return undefined;
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      pathname = new URL(raw).pathname;
    } catch {
      return undefined;
    }
  }
  const prefix = "/api/experimental/media/";
  const at = pathname.indexOf(prefix);
  if (at < 0) return undefined;
  const rest = (pathname.slice(at + prefix.length).split(/[?#]/, 1)[0] ?? "").replace(/\/+$/, "");
  if (!rest || rest.includes("/")) return undefined;
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

/**
 * Decide how to preview a file before reading it. `size` comes from stat, so a
 * huge image is rejected without ever being read into memory.
 */
export function planAttachmentPreview(input: {
  size: number;
  isDirectory?: boolean;
  mime?: string;
  name?: string;
}): AttachmentPreviewPlan {
  if (input.isDirectory) return { kind: "folder" };
  const name = input.name ?? "";
  const imageMime = imageMimeFor(name, input.mime);
  if (imageMime) {
    if (input.size > PREVIEW_IMAGE_MAX_BYTES) return { kind: "none", reason: "too-large" };
    return { kind: "image", mime: imageMime };
  }
  if (isTextPreviewable(name, input.mime)) return { kind: "text" };
  return { kind: "none", reason: "binary" };
}
