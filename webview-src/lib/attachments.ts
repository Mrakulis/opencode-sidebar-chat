/**
 * Shared attachment helpers for the composer `+` button and feed rendering.
 * Kept vscode-free so plain node tests can load it (same pattern as
 * webview-src/lib/failure.ts and src/listenConfig.ts).
 *
 * The V2 `session.prompt` file input is `{uri, name?, description?, mention?}`
 * with no mime field — the server sniffs content from disk. V2 only forwards
 * UTF-8 text, directories, and PNG/JPEG/GIF/WebP images to the model; PDF,
 * audio, video, and other binaries are dropped from the request (docs:
 * Attachments -> Formats). The client therefore advertises supported types and
 * flags the ones that will never reach the model.
 */

/** Per-file upload cap: base64 inflates ~4/3 and the host rpc caps at ~11MB raw. */
export const MAX_ATTACH_BYTES = 10_000_000;

/** Image mimes V2 actually forwards to the model (docs: Attachments -> Formats). */
const MODEL_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** Extensions V2 treats as model-visible images. */
const MODEL_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

/**
 * Recognized text/source extensions, used when the OS mime is empty or
 * generic (`application/octet-stream`). V2 treats SVG as text.
 */
const TEXT_EXT_RE =
  /\.(svg|md|markdown|csv|tsv|log|txt|xml|yaml|yml|toml|ini|cfg|env|js|mjs|cjs|ts|tsx|jsx|py|java|kt|kts|go|rs|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|bash|zsh|ps1|sql|json)$/i;

/**
 * Advisory `accept` for the hidden file picker. V2 only forwards text,
 * directories, and PNG/JPEG/GIF/WebP images to the model, so the picker
 * advertises exactly those; explicit code extensions cover files whose OS
 * reports an empty/generic mime. The picker still offers "All files" —
 * `addFiles` enforces the size cap and `isModelVisibleAttachment` flags the
 * rest instead of silently losing them.
 */
export const ATTACH_ACCEPT =
  "image/png,image/jpeg,image/gif,image/webp,text/*,application/json,.md,.csv,.log,.xml,.yaml,.yml,.toml,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.java,.kt,.go,.rs,.rb,.php,.c,.cpp,.h,.hpp,.cs,.swift,.sh,.ps1,.sql,.svg";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;

/**
 * True when an attachment should render as an inline image thumbnail.
 * Prefers an explicit mime; falls back to the file extension for paths
 * whose mime is empty or generic.
 */
export function isImageAttachment(file: { mime?: string; name?: string; uri?: string }): boolean {
  const mime = (file.mime ?? "").trim().toLowerCase();
  if (mime) return mime.startsWith("image/");
  return IMAGE_EXT_RE.test(file.name ?? file.uri ?? "");
}

/**
 * True when V2 will actually pass this attachment's content to the model:
 * text/code, a directory, or a PNG/JPEG/GIF/WebP image. PDF, audio, video, and
 * other binaries are silently dropped server-side, so the composer warns
 * rather than letting the user believe the model saw them.
 */
export function isModelVisibleAttachment(file: {
  mime?: string;
  name?: string;
  uri?: string;
}): boolean {
  const mime = (file.mime ?? "").trim().toLowerCase();
  if (mime) {
    if ((MODEL_IMAGE_MIMES as readonly string[]).includes(mime)) return true;
    if (mime.startsWith("text/")) return true;
    if (mime === "application/json") return true;
    // Any other explicit image/audio/video/PDF mime is not model-visible.
    if (mime.startsWith("image/")) return false;
    if (mime.startsWith("audio/") || mime.startsWith("video/")) return false;
    if (mime === "application/pdf") return false;
    // Unknown/octet-stream: fall through to the extension heuristic.
  }
  const target = file.name ?? file.uri ?? "";
  if (MODEL_IMAGE_EXT_RE.test(target)) return true;
  if (TEXT_EXT_RE.test(target)) return true;
  // No mime and no recognizable extension (e.g. "Makefile") is text to V2;
  // an unrecognized binary with an explicit non-text mime is not.
  return mime === "";
}

/**
 * True when an attachment should be previewable as text in the viewer. Mirrors
 * the host's `isTextPreviewable` (src/attachmentPreview.ts): an explicit
 * text/json mime wins, an explicit binary mime loses, and the extension list
 * covers files whose OS mime is empty or generic. SVG is treated as an image
 * for display (see `isImageAttachment`), so it never reaches this branch.
 */
export function isTextualAttachment(file: { mime?: string; name?: string; uri?: string }): boolean {
  const mime = (file.mime ?? "").trim().toLowerCase();
  if (mime) {
    if (mime.startsWith("text/")) return true;
    if (mime === "application/json" || mime === "application/xml") return true;
    if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/"))
      return false;
    if (mime === "application/pdf") return false;
  }
  const target = file.name ?? file.uri ?? "";
  if (TEXT_EXT_RE.test(target)) return true;
  // Extension-less with no discriminating mime (e.g. "Makefile") is text.
  return mime === "";
}

/** How the UI previews an attachment: inline image, text, or an opaque binary. */
export type AttachmentKind = "image" | "text" | "binary";

export function attachmentKind(file: {
  mime?: string;
  name?: string;
  uri?: string;
}): AttachmentKind {
  if (isImageAttachment(file)) return "image";
  if (isTextualAttachment(file)) return "text";
  return "binary";
}

/**
 * Short uppercase badge for a file chip ("TS", "PNG", "PDF", "FILE"). Uses the
 * last path segment so a full `file://` URI works as well as a bare name.
 */
export function extensionLabel(nameOrUri: string): string {
  const base = (nameOrUri.split(/[?#]/, 1)[0] ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  let ext = "";
  if (dot > 0) ext = base.slice(dot + 1);
  else if (dot === 0 && base.length > 1) ext = base.slice(1);
  ext = ext.toUpperCase();
  if (!ext) return "FILE";
  return ext.length > 4 ? ext.slice(0, 4) : ext;
}

/**
 * One-based inclusive line range carried in a `file:` attachment query
 * (`file:///path/server.ts?start=20&end=60`), if the URI has one. The server
 * parses these; the schema does not type them, so the client reads them back
 * only to label the chip.
 */
export function lineRangeOf(uri?: string): { start: number; end: number } | undefined {
  if (!uri) return undefined;
  const q = uri.indexOf("?");
  if (q < 0) return undefined;
  const query = uri.slice(q + 1).split("#", 1)[0] ?? "";
  const params = new URLSearchParams(query);
  const start = Number(params.get("start"));
  const end = Number(params.get("end"));
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start <= 0 || end < start) return undefined;
  return { start, end };
}
