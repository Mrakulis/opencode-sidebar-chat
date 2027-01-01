import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentKind, extensionLabel, lineRangeOf } from "../lib/attachments";
import { loadAttachmentPreview } from "../lib/attachmentPreview";
import { errorMessage } from "../lib/failure";
import { rpc } from "../lib/rpc";
import { truncate } from "../lib/format";
import type { AttachmentPreviewResult } from "../../src/attachmentPreview";

/**
 * One attachment, rendered identically wherever it appears (composer staging,
 * sent user messages, tool output, queued ghosts, inbox).
 *
 * Images show an aspect-correct thumbnail; text/code/binary show a type badge
 * and the name. Clicking opens a `data:`-backed viewer — the webview cannot
 * load `file:` URLs, so the bytes come from the host's bounded
 * `attachment.preview` RPC (see src/attachmentPreview.ts).
 *
 * `preview`/`textPreview` are optional local shortcuts the composer fills from
 * the in-memory File so a just-picked attachment is instant and needs no RPC.
 */
export interface AttachmentFile {
  uri?: string;
  name?: string;
  mime?: string;
  /** Local blob URL for a just-staged image (composer only). */
  preview?: string;
  /** Local text for a just-staged text file (composer only). */
  textPreview?: string;
}

function baseName(uri?: string): string | undefined {
  if (!uri) return undefined;
  const base = uri.split(/[?#]/, 1)[0]!.replace(/\\/g, "/").split("/").pop();
  if (!base) return undefined;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function displayName(file: AttachmentFile): string {
  const base = file.name ?? baseName(file.uri) ?? "attachment";
  const range = lineRangeOf(file.uri);
  return range ? `${base}:${range.start}-${range.end}` : base;
}

function skipNote(reason: string): string {
  switch (reason) {
    case "too-large":
      return "Preview skipped: the file is too large to inline.";
    case "remote":
      return "This attachment is not a local file, so it has no inline preview.";
    case "outside-workspace":
      return "Preview skipped: this file is outside the workspace. Use Open in editor to confirm the path.";
    case "unreadable":
      return "Preview unavailable: the file could not be read.";
    case "folder":
      return "Folder attachment.";
    default:
      return "No preview for this file type.";
  }
}

export function AttachmentChip({
  file,
  size = "sm",
  onRemove,
}: {
  file: AttachmentFile;
  size?: "sm" | "md";
  /** Composer-only: renders the remove button when provided. */
  onRemove?: () => void;
}) {
  const kind = attachmentKind(file);
  const name = displayName(file);
  const sizeClass = size === "md" ? "att-md" : "att-sm";

  const [viewer, setViewer] = useState(false);
  const [resolved, setResolved] = useState<AttachmentPreviewResult | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  /** Sequence guard: load results are tied to the URI that requested them. */
  const loadSeqRef = useRef(0);

  // A reused chip (keyed by index in some callers) may receive a different
  // file: drop the previous file's preview state and invalidate in-flight loads.
  useEffect(() => {
    loadSeqRef.current += 1;
    setResolved(undefined);
    setFailed(undefined);
    setBusy(false);
  }, [file.uri]);

  // Composer blob first, then a data-URI attachment (already inline, no round
  // trip), then the host data URL once it arrives.
  const inlineImage =
    file.preview ??
    (file.uri?.startsWith("data:image/") ? file.uri : undefined) ??
    (resolved?.kind === "image" ? resolved.dataUrl : undefined);

  // Feed images need a thumbnail without waiting for a click; text/binary load
  // lazily only when the viewer opens.
  useEffect(() => {
    if (inlineImage || kind !== "image" || !file.uri) return;
    let live = true;
    void loadAttachmentPreview(file.uri, file.name, file.mime)
      .then((r) => {
        if (live) setResolved(r);
      })
      .catch((e: unknown) => {
        if (live) setFailed(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [inlineImage, kind, file.uri, file.name, file.mime]);

  const load = useCallback(
    (force: boolean) => {
      if (!file.uri) return;
      if (!force && (file.textPreview || resolved)) return;
      const seq = ++loadSeqRef.current;
      setBusy(true);
      setFailed(undefined);
      loadAttachmentPreview(file.uri, file.name, file.mime)
        .then((r) => {
          if (seq !== loadSeqRef.current) return;
          setResolved(r);
        })
        .catch((e: unknown) => {
          if (seq !== loadSeqRef.current) return;
          // Say what happened. "No preview for this file type" used to be
          // printed for a failed round trip too, which reads as a verdict on
          // the file rather than on the transport and hides the reason.
          setFailed(errorMessage(e));
        })
        .finally(() => {
          if (seq === loadSeqRef.current) setBusy(false);
        });
    },
    [file.textPreview, file.uri, file.name, file.mime, resolved],
  );

  const ensureResolved = useCallback(() => load(false), [load]);

  const open = useCallback(() => {
    setViewer(true);
    ensureResolved();
  }, [ensureResolved]);

  const close = useCallback(() => setViewer(false), []);

  useEffect(() => {
    if (!viewer) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setViewer(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewer]);

  const resolvedPath = resolved && "path" in resolved ? resolved.path : undefined;
  const openInEditor = useCallback(() => {
    if (!resolvedPath) return;
    void rpc.call("file.open", { path: resolvedPath }).catch(() => undefined);
  }, [resolvedPath]);

  const text = file.textPreview ?? (resolved?.kind === "text" ? resolved.text : undefined);
  const textTruncated = resolved?.kind === "text" ? resolved.truncated : false;
  const folder = resolved?.kind === "folder";

  // Fallback chip for an image whose bytes never arrive (remote path, too
  // large, unreadable): without it the chip shows the "…" loader forever.
  const badgeBody = (
    <>
      <span className="att-badge" aria-hidden>
        {file.mime === "inode/directory" ? "DIR" : extensionLabel(name)}
      </span>
      <span className="att-name">{truncate(name, size === "md" ? 22 : 26)}</span>
    </>
  );

  const body =
    kind === "image" ? (
      inlineImage ? (
        <img className="att-img" src={inlineImage} alt={name} />
      ) : resolved?.kind === "none" || failed ? (
        badgeBody
      ) : (
        <span className="att-busy" aria-hidden>
          …
        </span>
      )
    ) : (
      badgeBody
    );

  let note: string | undefined;
  if (failed) note = `Preview failed: ${truncate(failed, 120)}`;
  else if (resolved?.kind === "none") note = skipNote(resolved.reason);
  else if (folder) note = skipNote("folder");
  else if (!inlineImage && text === undefined && !file.uri)
    note = "This attachment has no stored file to preview.";
  else if (!inlineImage && text === undefined) note = skipNote("binary");

  return (
    <div className={`att-chip ${sizeClass}`}>
      <button type="button" className="att-open" title={name} onClick={open}>
        {body}
      </button>
      {onRemove && (
        <button type="button" className="att-remove" title="Remove" onClick={onRemove}>
          ×
        </button>
      )}
      {viewer && (
        <div className="att-viewer" role="dialog" aria-modal="true" onClick={close}>
          <div className="att-viewer-card" onClick={(e) => e.stopPropagation()}>
            <div className="att-viewer-head">
              <span className="att-badge" aria-hidden>
                {extensionLabel(name)}
              </span>
              <span className="att-viewer-name" title={name}>
                {name}
              </span>
              {textTruncated && <span className="att-viewer-meta">truncated</span>}
              <button type="button" className="att-viewer-close" title="Close" onClick={close}>
                ✕
              </button>
            </div>
            <div className="att-viewer-body">
              {busy && <div className="att-viewer-note">Loading…</div>}
              {!busy && inlineImage && (
                <img className="att-viewer-img" src={inlineImage} alt={name} />
              )}
              {!busy && !inlineImage && text !== undefined && (
                <pre className="att-viewer-pre">{text}</pre>
              )}
              {!busy && !inlineImage && text === undefined && note && (
                <div className="att-viewer-note">{note}</div>
              )}
            </div>
            {(resolvedPath || failed) && (
              <div className="att-viewer-actions">
                {failed && (
                  <button
                    type="button"
                    className="chip"
                    onClick={() => {
                      setResolved(undefined);
                      load(true);
                    }}
                  >
                    Try again
                  </button>
                )}
                {resolvedPath && (
                  <button type="button" className="chip" onClick={openInEditor}>
                    Open in editor
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
