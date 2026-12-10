/**
 * The pairing link's shape, without any crypto.
 *
 * Split from `./pairing` because the webview builds the same link for the QR
 * code: importing `pairing.ts` there would drag `node:crypto` into the browser
 * bundle. One implementation, two hosts.
 */

/** Path prefix the app decodes (`<url>/opencode2/pair/<code>`). */
export const PAIR_PATH = "/opencode2/pair/";

/** The URL a QR encodes for a chosen dial address. */
export function pairUrl(base: string, code: string): string {
  return `${base.replace(/\/+$/, "")}${PAIR_PATH}${code}`;
}
