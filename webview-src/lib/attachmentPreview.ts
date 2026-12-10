import { rpc } from "./rpc";
import type { AttachmentPreviewResult } from "../../src/attachmentPreview";

/**
 * Lazy, de-duplicated attachment preview loader.
 *
 * The webview cannot load `file:` URLs (its CSP allows only the webview
 * resource root and `data:`), so previews are fetched from the host's bounded
 * `attachment.preview` RPC. Each URI is requested at most once: a chip that is
 * re-rendered, scrolled past twice, or opened in both the feed and the viewer
 * shares one round trip. Failed loads are evicted so a transient error can be
 * retried on the next open.
 */

const CACHE_MAX = 64;
const cache = new Map<string, Promise<AttachmentPreviewResult>>();

export function loadAttachmentPreview(
  uri: string,
  name?: string,
  mime?: string,
): Promise<AttachmentPreviewResult> {
  const hit = cache.get(uri);
  if (hit) return hit;
  const pending = rpc
    .call<AttachmentPreviewResult>("attachment.preview", { uri, name, mime })
    .catch((e: unknown) => {
      cache.delete(uri);
      throw e;
    });
  cache.set(uri, pending);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return pending;
}
