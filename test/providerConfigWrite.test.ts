import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  configModelKey,
  mergeProviderSettings,
  mergeTopLevelCompaction,
  parseConfigText,
  serializeConfig,
  settingsWritePath,
  stripJsonComments,
  stripTrailingCommas,
} from "../src/providerConfigWrite";

describe("stripJsonComments", () => {
  it("removes line and block comments", () => {
    const text = `{
  // a line
  "a": 1, /* inline */
  "b": "http://x/y", // trailing
}`;
    const stripped = stripJsonComments(text);
    assert.ok(!stripped.includes("a line"));
    assert.ok(!stripped.includes("inline"));
    assert.ok(stripped.includes('"http://x/y"'));
  });

  it("leaves comment markers inside strings alone", () => {
    const stripped = stripJsonComments('{"url": "https://a//b", "x": "/*"}');
    assert.equal(stripped, '{"url": "https://a//b", "x": "/*"}');
  });
});

describe("stripTrailingCommas", () => {
  it("drops a comma before a closing brace or bracket", () => {
    assert.equal(stripTrailingCommas('{"a": 1,}'), '{"a": 1}');
    assert.equal(stripTrailingCommas("[1, 2, ]"), "[1, 2 ]");
  });

  it("keeps a comma inside a string", () => {
    assert.equal(stripTrailingCommas('{"a": "x,}"}'), '{"a": "x,}"}');
  });
});

describe("parseConfigText", () => {
  it("parses JSONC with comments and trailing commas", () => {
    const parsed = parseConfigText('{\n  // note\n  "providers": { "a": {}, },\n}');
    assert.deepEqual(parsed, { providers: { a: {} } });
  });

  it("returns an empty object for empty text", () => {
    assert.deepEqual(parseConfigText("   "), {});
  });

  it("returns undefined for malformed text", () => {
    assert.equal(parseConfigText("{ nope"), undefined);
    assert.equal(parseConfigText("[1]"), undefined);
  });

  it("strips a UTF-8 BOM before parsing", () => {
    assert.deepEqual(parseConfigText('\uFEFF{"a": 1}'), { a: 1 });
  });
});

describe("settingsWritePath", () => {
  it("maps a jsonc document to its json sibling", () => {
    assert.equal(
      settingsWritePath("C:/u/.config/opencode/opencode.jsonc"),
      "C:/u/.config/opencode/opencode.json",
    );
  });

  it("leaves a json document alone", () => {
    assert.equal(
      settingsWritePath("C:/u/.config/opencode/opencode.json"),
      "C:/u/.config/opencode/opencode.json",
    );
  });
});

describe("mergeProviderSettings", () => {
  it("writes provider settings under providers.<id>.settings", () => {
    const next = mergeProviderSettings(
      {},
      "anthropic",
      { chunkTimeout: 600000, transport: "websocket" },
      {},
    );
    assert.deepEqual(next, {
      providers: { anthropic: { settings: { chunkTimeout: 600000, transport: "websocket" } } },
    });
  });

  it("wraps compaction in its discriminated object", () => {
    const next = mergeProviderSettings({}, "openai", { compaction: "native" }, {});
    const providers = next.providers as Record<string, { settings?: unknown }>;
    assert.deepEqual(providers.openai?.settings, { compaction: { type: "native" } });
  });

  it("clears a key with null and leaves a key with undefined alone", () => {
    const base = { providers: { a: { settings: { timeout: 1, encoding: "gzip" } } } };
    const next = mergeProviderSettings(base, "a", { timeout: null, encoding: undefined }, {});
    const providers = next.providers as Record<string, { settings?: unknown }>;
    assert.deepEqual(providers.a?.settings, { encoding: "gzip" });
  });

  it("drops an empty settings object instead of leaving {}", () => {
    const base = { providers: { a: { settings: { timeout: 1 } } } };
    const next = mergeProviderSettings(base, "a", { timeout: null }, {});
    assert.deepEqual(next, { providers: { a: {} } });
  });

  it("keeps unrelated config keys and other providers", () => {
    const base = {
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: { x: { type: "remote" } } },
      providers: { b: { settings: { encoding: "zstd" } } },
    };
    const next = mergeProviderSettings(base, "a", { timeout: 5 }, {});
    assert.equal(next.$schema, "https://opencode.ai/config.json");
    assert.deepEqual(next.mcp, { servers: { x: { type: "remote" } } });
    assert.deepEqual((next.providers as Record<string, unknown>).b, {
      settings: { encoding: "zstd" },
    });
  });

  it("merges model settings under providers.<id>.models.<model>.settings", () => {
    const next = mergeProviderSettings({}, "openai", {}, { "gpt-4.1": { compaction: "summary" } });
    assert.deepEqual(next, {
      providers: {
        openai: { models: { "gpt-4.1": { settings: { compaction: { type: "summary" } } } } },
      },
    });
  });

  it("does not mutate the input config", () => {
    const base: Record<string, unknown> = { providers: { a: { settings: { timeout: 1 } } } };
    mergeProviderSettings(base, "a", { timeout: 2 }, {});
    assert.deepEqual(base, { providers: { a: { settings: { timeout: 1 } } } });
  });

  it("extends a legacy provider entry through its options, not settings", () => {
    const base = {
      provider: {
        lmstudio: {
          name: "LM Studio",
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "http://127.0.0.1:1234/v1" },
        },
      },
    };
    const next = mergeProviderSettings(base, "lmstudio", { chunkTimeout: 600000 }, {});
    const legacy = next.provider as Record<string, { options?: unknown }>;
    assert.deepEqual(legacy.lmstudio?.options, {
      baseURL: "http://127.0.0.1:1234/v1",
      chunkTimeout: 600000,
    });
    assert.equal(next.providers, undefined);
  });

  it("extends legacy model settings through options too", () => {
    const base = { provider: { a: { options: { baseURL: "http://x" } } } };
    const next = mergeProviderSettings(base, "a", {}, { m1: { encoding: "gzip" } });
    const legacy = next.provider as Record<
      string,
      { models?: Record<string, { options?: unknown }> }
    >;
    assert.deepEqual(legacy.a?.models?.m1?.options, { encoding: "gzip" });
  });

  it("writes discovery at the provider entry root, clears with null, and leaves it when undefined", () => {
    const base = {
      providers: { acme: { settings: { timeout: 1000 }, discovery: { format: "openai" } } },
    };
    assert.deepEqual(mergeProviderSettings(base, "acme", {}, {}, { format: "litellm" }), {
      providers: { acme: { settings: { timeout: 1000 }, discovery: { format: "litellm" } } },
    });
    assert.deepEqual(mergeProviderSettings(base, "acme", {}, {}, null), {
      providers: { acme: { settings: { timeout: 1000 } } },
    });
    assert.deepEqual(mergeProviderSettings(base, "acme", { timeout: 2000 }, {}), {
      providers: { acme: { settings: { timeout: 2000 }, discovery: { format: "openai" } } },
    });
  });

  it("prefers a V2 entry when both keys define the same provider", () => {
    const base = {
      provider: { a: { options: { baseURL: "http://x" } } },
      providers: { a: { settings: { transport: "http" } } },
    };
    const next = mergeProviderSettings(base, "a", { timeout: 5 }, {});
    const v2 = next.providers as Record<string, { settings?: unknown }>;
    assert.deepEqual(v2.a?.settings, { transport: "http", timeout: 5 });
  });

  it("uses the V2 key when the legacy map does not contain the provider", () => {
    const base = { provider: { other: { options: { baseURL: "http://x" } } } };
    const next = mergeProviderSettings(base, "a", { timeout: 5 }, {});
    const v2 = next.providers as Record<string, { settings?: unknown }>;
    assert.deepEqual(v2.a?.settings, { timeout: 5 });
    assert.deepEqual(base.provider, { other: { options: { baseURL: "http://x" } } });
  });
});

describe("configModelKey", () => {
  it("strips the provider prefix", () => {
    assert.equal(
      configModelKey("openrouter", "openrouter/anthropic/claude-sonnet-4"),
      "anthropic/claude-sonnet-4",
    );
  });

  it("leaves an unprefixed id alone", () => {
    assert.equal(configModelKey("openai", "gpt-5.2"), "gpt-5.2");
  });
});

describe("serializeConfig", () => {
  it("round-trips through parseConfigText", () => {
    const config = { providers: { a: { settings: { transport: "http" } } } };
    assert.deepEqual(parseConfigText(serializeConfig(config)), config);
  });
});

describe("prompt-cache and warming patches", () => {
  it("merges cache.ttl without dropping a sibling cache key", () => {
    const merged = mergeProviderSettings(
      { providers: { a: { settings: { cache: { keep: 1 } } } } },
      "a",
      { cache: { ttl: "5m" } },
      {},
    );
    const settings = (merged.providers as Record<string, { settings: Record<string, unknown> }>).a
      ?.settings;
    assert.deepEqual(settings?.cache, { keep: 1, ttl: "5m" });
  });

  it("clears one cache field with null and the whole key with null", () => {
    const one = mergeProviderSettings(
      { providers: { a: { settings: { cache: { ttl: "5m", keep: 1 } } } } },
      "a",
      { cache: { ttl: null } },
      {},
    );
    const afterOne = (one.providers as Record<string, { settings: Record<string, unknown> }>).a
      ?.settings;
    assert.deepEqual(afterOne?.cache, { keep: 1 });

    const all = mergeProviderSettings(
      { providers: { a: { settings: { cache: { ttl: "5m" } } } } },
      "a",
      { cache: null },
      {},
    );
    const afterAll = (all.providers as Record<string, { settings: Record<string, unknown> }>).a
      ?.settings;
    assert.equal(afterAll?.cache, undefined);
  });

  it("writes warming as a boolean and as an interval object", () => {
    const off = mergeProviderSettings({}, "a", { warming: false }, {});
    assert.equal(
      (off.providers as Record<string, { settings: Record<string, unknown> }>).a?.settings.warming,
      false,
    );
    const auto = mergeProviderSettings({}, "a", { warming: { interval: "auto" } }, {});
    assert.deepEqual(
      (auto.providers as Record<string, { settings: Record<string, unknown> }>).a?.settings.warming,
      { interval: "auto" },
    );
  });

  it("drops a warming object once its last field is cleared", () => {
    const merged = mergeProviderSettings(
      { providers: { a: { settings: { warming: { interval: "auto" } } } } },
      "a",
      { warming: { interval: null } },
      {},
    );
    // Nothing is left to store, so the whole `settings` key goes rather than an
    // empty object the daemon would have to interpret.
    const entry = (merged.providers as Record<string, { settings?: Record<string, unknown> }>).a;
    assert.equal(entry?.settings, undefined);
  });
});

describe("mergeTopLevelCompaction", () => {
  it("creates the top-level compaction object without touching other keys", () => {
    const merged = mergeTopLevelCompaction({ theme: "dark" }, { buffer: "20%" });
    assert.deepEqual(merged, { theme: "dark", compaction: { buffer: "20%" } });
  });

  it("merges into an existing compaction object, keeping sibling keys", () => {
    const merged = mergeTopLevelCompaction(
      { compaction: { auto: false, buffer: 5000 } },
      { buffer: "10%", background: false },
    );
    assert.deepEqual(merged, { compaction: { auto: false, buffer: "10%", background: false } });
  });

  it("accepts a token-count buffer as well as a percentage", () => {
    const merged = mergeTopLevelCompaction({}, { buffer: 20000 });
    assert.deepEqual(merged, { compaction: { buffer: 20000 } });
  });

  it("clears one field with null and removes the object once it is empty", () => {
    const cleared = mergeTopLevelCompaction(
      { compaction: { buffer: "20%", auto: false } },
      { buffer: null },
    );
    assert.deepEqual(cleared, { compaction: { auto: false } });
    const emptied = mergeTopLevelCompaction({ compaction: { buffer: "20%" } }, { buffer: null });
    assert.deepEqual(emptied, {});
  });

  it("leaves undefined alone and does not mutate the input", () => {
    const base = { compaction: { buffer: 100 } };
    const merged = mergeTopLevelCompaction(base, { background: true });
    assert.deepEqual(base, { compaction: { buffer: 100 } });
    assert.deepEqual(merged, { compaction: { buffer: 100, background: true } });
    assert.deepEqual(mergeTopLevelCompaction(base, {}), base);
  });
});
