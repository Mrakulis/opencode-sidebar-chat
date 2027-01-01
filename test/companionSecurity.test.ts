import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTH_BLOCK_MS,
  AUTH_MAX_FAILURES,
  AuthThrottle,
  corsDecision,
  isWeakCompanionPassword,
  MIN_COMPANION_PASSWORD_LENGTH,
  validateCorsEntries,
} from "../src/companionSecurity";

describe("AuthThrottle", () => {
  it("allows guesses until the limit, then blocks the source for a window", () => {
    const throttle = new AuthThrottle({ maxFailures: 3, windowMs: 10_000, blockMs: 5_000 });
    const now = 1_000_000;
    assert.equal(throttle.fail("1.2.3.4", now), 0);
    assert.equal(throttle.fail("1.2.3.4", now + 1), 0);
    assert.equal(throttle.retryAfterMs("1.2.3.4", now + 2), 0);
    assert.equal(throttle.fail("1.2.3.4", now + 2), 5_000);
    assert.equal(throttle.retryAfterMs("1.2.3.4", now + 2), 5_000);
    assert.equal(throttle.retryAfterMs("1.2.3.4", now + 2 + 5_000), 0);
  });

  it("tracks sources independently and clears on success", () => {
    const throttle = new AuthThrottle({ maxFailures: 2, windowMs: 10_000, blockMs: 5_000 });
    const now = 5_000;
    throttle.fail("a", now);
    throttle.fail("a", now);
    assert.ok(throttle.retryAfterMs("a", now) > 0);
    assert.equal(throttle.retryAfterMs("b", now), 0);
    throttle.fail("b", now);
    throttle.succeed("b");
    assert.equal(throttle.retryAfterMs("b", now), 0);
    throttle.succeed("a");
    assert.equal(throttle.retryAfterMs("a", now), 0);
  });

  it("forgets failures outside the window and bounds tracked keys", () => {
    const throttle = new AuthThrottle({
      maxFailures: 2,
      windowMs: 1_000,
      blockMs: 5_000,
      maxKeys: 3,
    });
    throttle.fail("old", 0);
    assert.equal(throttle.retryAfterMs("old", 2_000), 0);
    for (const key of ["a", "b", "c", "d", "e"]) throttle.fail(key, 10_000);
    assert.ok(throttle.size <= 3);
  });

  it("uses defaults that slow online guessing down", () => {
    assert.ok(AUTH_MAX_FAILURES >= 5);
    assert.ok(AUTH_BLOCK_MS >= 60_000);
  });
});

describe("corsDecision", () => {
  it("reflects an explicitly listed origin with credentials", () => {
    const policy = corsDecision(["http://localhost:5173"], "http://localhost:5173", true);
    assert.equal(policy.allowed, true);
    assert.equal(policy.reflectOrigin, "http://localhost:5173");
    assert.equal(policy.credentials, true);
    assert.equal(policy.wildcard, false);
  });

  it("never reflects a wildcard with credentials", () => {
    const withPassword = corsDecision(["*"], "https://evil.example", true);
    assert.equal(withPassword.allowed, true);
    assert.equal(withPassword.wildcard, true);
    assert.equal(withPassword.credentials, false);
    assert.equal(withPassword.reflectOrigin, undefined);
  });

  it("ignores a wildcard when no password protects the API", () => {
    const policy = corsDecision(["*"], "https://evil.example", false);
    assert.equal(policy.allowed, false);
  });

  it("rejects unlisted origins and missing origins", () => {
    assert.equal(
      corsDecision(["http://localhost:5173"], "https://evil.example", true).allowed,
      false,
    );
    assert.equal(corsDecision(["*"], undefined, true).allowed, false);
    assert.equal(corsDecision([], "http://localhost:5173", true).allowed, false);
  });
});

describe("validateCorsEntries", () => {
  it("accepts exact origins and normalizes a trailing slash", () => {
    const result = validateCorsEntries([" http://localhost:5173 ", "https://app.example/"]);
    assert.deepEqual(result, {
      ok: true,
      values: ["http://localhost:5173", "https://app.example"],
    });
  });

  it("rejects wildcards, paths, and non-http schemes", () => {
    for (const entries of [["*"], ["http://localhost:5173/app"], ["file:///tmp"], ["not a url"]]) {
      const result = validateCorsEntries(entries);
      assert.equal(result.ok, false, JSON.stringify(entries));
    }
  });
});

describe("isWeakCompanionPassword", () => {
  it("flags non-empty passwords shorter than the recommended minimum", () => {
    assert.equal(isWeakCompanionPassword(""), false);
    assert.equal(isWeakCompanionPassword("short"), true);
    assert.equal(isWeakCompanionPassword("x".repeat(MIN_COMPANION_PASSWORD_LENGTH)), false);
  });
});
