/** Build a media data URL from a host speech response. */
export function audioDataUrl(mime: string, base64: string): string {
  const clean = mime.split(";")[0]?.trim() || "audio/mpeg";
  return `data:${clean};base64,${base64}`;
}
