/**
 * Companion scan-to-pair: the pure, vscode-free half.
 *
 * The app scans a QR that encodes `<url>/opencode2/pair/<code>`; redeeming that
 * code returns a 30-day token the app then uses verbatim as its Basic password
 * (`<username>:<token>`). Everything here is stateless except the code itself,
 * which the companion holds in memory for its short life.
 *
 * The token is an HMAC over its own expiry keyed by the companion password, so
 * it needs no storage and a password change invalidates every paired device.
 * The code is high entropy because the redeem route answers WITHOUT a password:
 * on a public tunnel URL the code is the only thing between a stranger and a
 * token.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { PAIR_PATH, pairUrl } from "./pairingUrl";

/** Re-exported so the pairing module keeps one import surface for its callers. */
export { PAIR_PATH, pairUrl };

/** A code is single-use and short-lived; 5 minutes is the agreed window. */
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;

/** A redeemed token lives for 30 days, matching upstream's pairing token. */
export const PAIR_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 24 random bytes -> 32 base64url characters, per the agreed 32+ minimum. */
const CODE_BYTES = 24;

/** A fresh, single-use pairing code. */
export function mintPairCode(): string {
  return randomBytes(CODE_BYTES).toString("base64url");
}

/** Legacy token format `<exp>.<hmac>` kept for already paired devices. */
export function pairToken(password: string, nowMs: number): string {
  const exp = Math.floor((nowMs + PAIR_TOKEN_TTL_MS) / 1000);
  return `${exp}.${sign(password, String(exp))}`;
}

/**
 * A revocable pairing token for one device.
 *
 * Format `<exp>.<deviceId>.<hmac>`: the HMAC covers `exp.deviceId` keyed by the
 * companion password, and the server checks that `deviceId` is still in its
 * paired-device registry. Revoking the device makes the token stop working
 * without changing the master password.
 */
export function pairTokenForDevice(password: string, deviceId: string, nowMs: number): string {
  const exp = Math.floor((nowMs + PAIR_TOKEN_TTL_MS) / 1000);
  return `${exp}.${deviceId}.${sign(password, `${exp}.${deviceId}`)}`;
}

export interface ParsedPairToken {
  expPart: string;
  deviceId?: string;
  signature: string;
}

/** Split a pair token into its parts; undefined when malformed. */
export function parsePairToken(token: string): ParsedPairToken | undefined {
  const parts = token.split(".");
  if (parts.length === 2) {
    const [expPart = "", signature = ""] = parts;
    if (!/^\d{1,12}$/.test(expPart) || !/^[0-9a-f]{64}$/.test(signature)) return undefined;
    return { expPart, signature };
  }
  if (parts.length === 3) {
    const [expPart = "", deviceId = "", signature = ""] = parts;
    if (
      !/^\d{1,12}$/.test(expPart) ||
      !/^[0-9a-f]{32}$/.test(deviceId) ||
      !/^[0-9a-f]{64}$/.test(signature)
    ) {
      return undefined;
    }
    return { expPart, deviceId, signature };
  }
  return undefined;
}

/** The device id carried by a new-format token, or undefined for legacy tokens. */
export function pairTokenDeviceId(token: string): string | undefined {
  return parsePairToken(token)?.deviceId;
}

/** True when `token` is a well-formed, unexpired token for `password`. */
export function verifyPairToken(token: string, password: string, nowMs: number): boolean {
  const parsed = parsePairToken(token);
  if (!parsed) return false;
  if (Number(parsed.expPart) * 1000 <= nowMs) return false;
  const expected = parsed.deviceId
    ? sign(password, `${parsed.expPart}.${parsed.deviceId}`)
    : sign(password, parsed.expPart);
  const a = Buffer.from(parsed.signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 24 random bytes -> 32 base64url characters, per the agreed 32+ minimum. */
function sign(password: string, value: string): string {
  return createHmac("sha256", password).update(value).digest("hex");
}
