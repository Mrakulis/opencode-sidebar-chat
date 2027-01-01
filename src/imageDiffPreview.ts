/**
 * Image diff preview composition. The daemon's diff payloads are text patches,
 * so image changes are compared from the same two sides the native changes
 * viewer uses: the git ref URI on the left and the working-tree file on the
 * right. The host reads both byte streams and composes this script-free (CSP
 * `script-src 'none'`) side-by-side document; missing sides are labelled rather
 * than rendered as broken images.
 */

export interface ImageDiffEntry {
  name: string;
  left?: string;
  right?: string;
  leftLabel?: string;
  rightLabel?: string;
  note?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function imageSide(label: string, dataUrl: string | undefined, missingText: string): string {
  return `<figure><figcaption>${escapeHtml(label)}</figcaption>${
    dataUrl
      ? `<img alt="${escapeHtml(label)}" src="${escapeHtml(dataUrl)}">`
      : `<div class="missing">${escapeHtml(missingText)}</div>`
  }</figure>`;
}

export function composeImageDiffHtml(entries: readonly ImageDiffEntry[], title?: string): string {
  const heading = title?.trim() || "Image diff";
  const sections = entries
    .map((entry) => {
      const leftLabel = entry.leftLabel ?? "Before";
      const rightLabel = entry.rightLabel ?? "After";
      return `<section class="entry">
  <h2>${escapeHtml(entry.name)}</h2>
  ${entry.note ? `<p class="note">${escapeHtml(entry.note)}</p>` : ""}
  <div class="grid">
    ${imageSide(leftLabel, entry.left, "No previous image in the base revision.")}
    ${imageSide(rightLabel, entry.right, "No image in the working tree.")}
  </div>
</section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none'; form-action 'none'; base-uri 'none'" />
<title>${escapeHtml(heading)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: Canvas; color: CanvasText; }
  h1 { margin: 0 0 4px; font-size: 16px; }
  header { margin-bottom: 14px; padding-bottom: 8px; border-bottom: 1px solid color-mix(in srgb, CanvasText 18%, transparent); }
  .meta { font-size: 12px; opacity: 0.72; }
  .entry { margin: 0 0 18px; padding: 12px; border: 1px solid color-mix(in srgb, CanvasText 16%, transparent); border-radius: 8px; }
  .entry h2 { margin: 0 0 8px; font-size: 13px; overflow-wrap: anywhere; }
  .note { margin: 0 0 8px; font-size: 12px; opacity: 0.78; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; align-items: start; }
  figure { margin: 0; min-width: 0; }
  figcaption { margin-bottom: 4px; font-size: 12px; opacity: 0.72; }
  img { display: block; max-width: 100%; height: auto; border-radius: 6px; background: color-mix(in srgb, CanvasText 5%, transparent); }
  .missing { padding: 24px 12px; border: 1px dashed color-mix(in srgb, CanvasText 25%, transparent); border-radius: 6px; font-size: 12px; opacity: 0.72; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(heading)}</h1>
  <div class="meta">Image comparison rendered from the file on disk and its git revision. Scripts are disabled.</div>
</header>
${sections || `<p class="note">No image changes to show.</p>`}
</body>
</html>`;
}
