import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectedAuthHeader, parseBasicAuth } from "../src/listenConfig";
import {
  mintPairCode,
  PAIR_PATH,
  PAIR_TOKEN_TTL_MS,
  pairToken,
  pairTokenDeviceId,
  pairTokenForDevice,
  pairUrl,
  parsePairToken,
  verifyPairToken,
} from "../src/pairing";

describe("pairing code", () => {
  it("is high entropy, url-safe and unique", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = mintPairCode();
      // The redeem route answers without a password, so the code is the only
      // thing between a stranger and a token: 32+ url-safe chars, never reused.
      assert.match(code, /^[A-Za-z0-9_-]{32,}$/);
      assert.equal(seen.has(code), false);
      seen.add(code);
    }
  });

  it("builds the exact link shape the app decodes", () => {
    assert.equal(
      pairUrl("http://192.168.1.10:12421", "abc"),
      `http://192.168.1.10:12421${PAIR_PATH}abc`,
    );
    // A trailing slash on the base must not double up.
    assert.equal(
      pairUrl("https://x.opentunnel.xyz/", "abc"),
      `https://x.opentunnel.xyz${PAIR_PATH}abc`,
    );
  });
});

describe("pairing token", () => {
  const now = 1_800_000_000_000;

  it("verifies a fresh token for the same password", () => {
    const token = pairToken("secret", now);
    assert.equal(verifyPairToken(token, "secret", now), true);
    assert.equal(verifyPairToken(token, "secret", now + PAIR_TOKEN_TTL_MS - 1000), true);
  });

  it("expires after the 30-day window", () => {
    const token = pairToken("secret", now);
    assert.equal(verifyPairToken(token, "secret", now + PAIR_TOKEN_TTL_MS + 1000), false);
  });

  it("rejects a wrong password and any tampering", () => {
    const token = pairToken("secret", now);
    assert.equal(verifyPairToken(token, "other", now), false);
    const dot = token.indexOf(".");
    const exp = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    // A longer expiry with the old signature, and a wrong signature.
    assert.equal(verifyPairToken(`${Number(exp) + 9999}.${sig}`, "secret", now), false);
    assert.equal(verifyPairToken(`${exp}.${"0".repeat(sig.length)}`, "secret", now), false);
  });

  it("rejects malformed tokens", () => {
    for (const bad of ["", "abc", "no-dot", "12.", ".sig", "x.sig", "12.zz"]) {
      assert.equal(verifyPairToken(bad, "secret", now), false);
    }
  });

  it("carries a device id in new tokens while still verifying legacy tokens", () => {
    const deviceId = "0123456789abcdef0123456789abcdef";
    const deviceToken = pairTokenForDevice("secret", deviceId, now);
    assert.equal(verifyPairToken(deviceToken, "secret", now), true);
    assert.equal(verifyPairToken(deviceToken, "other", now), false);
    assert.equal(pairTokenDeviceId(deviceToken), deviceId);
    assert.equal(pairTokenDeviceId(pairToken("secret", now)), undefined);
    assert.deepEqual(parsePairToken(deviceToken)?.deviceId, deviceId);
    assert.equal(
      verifyPairToken(
        pairTokenForDevice("secret", deviceId, now),
        "secret",
        now + PAIR_TOKEN_TTL_MS + 1000,
      ),
      false,
    );
  });
});

describe("basic auth parsing", () => {
  it("splits user and password, dots and all", () => {
    assert.deepEqual(parseBasicAuth(expectedAuthHeader("opencode", "123.deadbeef")), {
      username: "opencode",
      password: "123.deadbeef",
    });
  });

  it("returns undefined for anything that is not Basic user:pass", () => {
    assert.equal(parseBasicAuth(undefined), undefined);
    assert.equal(parseBasicAuth("Bearer x"), undefined);
    assert.equal(parseBasicAuth("Basic " + Buffer.from("nocolon").toString("base64")), undefined);
  });
});
