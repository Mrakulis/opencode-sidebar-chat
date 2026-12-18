import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseProviderDiscovery,
  readProviderDiscovery,
  validateDiscoveryInput,
} from "../src/providerDiscovery";

describe("validateDiscoveryInput", () => {
  it("accepts supported formats and optional valid paths", () => {
    assert.deepEqual(validateDiscoveryInput({ format: "openai" }), { format: "openai" });
    assert.deepEqual(validateDiscoveryInput({ format: "openrouter", path: " /v1/models " }), {
      format: "openrouter",
      path: "/v1/models",
    });
    assert.deepEqual(validateDiscoveryInput({ format: "litellm", path: "" }), {
      format: "litellm",
    });
    assert.equal(validateDiscoveryInput(null), null);
  });

  it("rejects invalid formats and paths", () => {
    assert.throws(() => validateDiscoveryInput({ format: "bogus" }), /format/i);
    assert.throws(() => validateDiscoveryInput({ format: "openai", path: 4 }), /path/i);
    assert.throws(() => validateDiscoveryInput({ format: "openai", path: "v1/models" }), /path/i);
    assert.throws(() => validateDiscoveryInput({ format: "openai", path: "/v1 models" }), /path/i);
    assert.throws(
      () => validateDiscoveryInput({ format: "openai", path: "/v1\\models" }),
      /path/i,
    );
    assert.throws(() => validateDiscoveryInput("openai"), /object|discovery/i);
  });
});

describe("readProviderDiscovery", () => {
  it("reads the V2 providers entry first and falls back to the legacy entry", () => {
    assert.deepEqual(
      readProviderDiscovery(
        { providers: { acme: { discovery: { format: "openai", path: "/v1/models" } } } },
        "acme",
      ),
      { format: "openai", path: "/v1/models" },
    );
    assert.deepEqual(
      readProviderDiscovery({ provider: { acme: { discovery: { format: "litellm" } } } }, "acme"),
      { format: "litellm" },
    );
    assert.equal(
      parseProviderDiscovery({ format: "nope" }),
      undefined,
      "unknown formats are ignored on read",
    );
  });
});
