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
const CACHE_MAX_CHARS = 16_000_000;
interface CacheEntry {
  promise: Promise<AttachmentPreviewResult>;
  chars: number;
}
const cache = new Map<string, CacheEntry>();
let cacheChars = 0;

function estimatePreviewChars(result: AttachmentPreviewResult): number {
  if (result.kind === "image") return result.dataUrl.length;
  if (result.kind === "text") return result.text.length;
  return 0;
}

function evict(entry: CacheEntry): void {
  cacheChars = Math.max(0, cacheChars - entry.chars);
  entry.chars = 0;
}

export function loadAttachmentPreview(
  uri: string,
  name?: string,
  mime?: string,
): Promise<AttachmentPreviewResult> {
  const hit = cache.get(uri);
  if (hit) {
    // Refresh recency on a hit so an actively viewed attachment is not evicted.
    cache.delete(uri);
    cache.set(uri, hit);
    return hit.promise;
  }
  const entry: CacheEntry = {
    promise: Promise.resolve({ kind: "none", reason: "binary" }),
    chars: 0,
  };
  entry.promise = rpc
    .call<AttachmentPreviewResult>("attachment.preview", { uri, name, mime })
    .then((result) => {
      entry.chars = estimatePreviewChars(result);
      cacheChars += entry.chars;
      evictToBudget();
      return result;
    })
    .catch((e: unknown) => {
      const current = cache.get(uri);
      if (current === entry) {
        cache.delete(uri);
        evict(entry);
      }
      throw e;
    });
  cache.set(uri, entry);
  while (cache.size > CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    if (oldest) evict(oldest);
    cache.delete(oldestKey);
  }
  return entry.promise;
}

function evictToBudget(): void {
  while (cacheChars > CACHE_MAX_CHARS && cache.size > 1) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    if (oldest) evict(oldest);
    cache.delete(oldestKey);
  }
}
