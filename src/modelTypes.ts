/**
 * Which kinds of model the chat picker may offer.
 *
 * `ModelInfo.type` is absent from the locked 2.1.4 types and arrives on the live
 * row the adapter spreads. The generated union ends with `(string & {})`, so the
 * rule is to exclude the known non-chat kinds and keep unknown future kinds
 * visible rather than keeping only `"chat"`.
 */

export const KNOWN_NON_CHAT_MODEL_TYPES: ReadonlySet<string> = new Set([
  "decision",
  "image",
  "video",
  "realtime",
  "embedding",
  "transcription",
  "speech",
]);

export function isChatModel(model: { type?: string }): boolean {
  return model.type === undefined || !KNOWN_NON_CHAT_MODEL_TYPES.has(model.type);
}
