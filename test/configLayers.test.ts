import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configDocumentInfos, mcpServerEntries, mergeConfigLayers } from "../src/configLayers";

/**
 * The live 2.1.2 `config.get()` payload for one machine (measured 2026-10-21),
 * trimmed to the keys this module reads: two documents, each with its own
 * `mcp.servers`, plus two `type: "directory"` markers that carry no `info`.
 */
const LIVE_DOC_JSON = {
  type: "document",
  path: "C:/Users/me/.config/opencode/opencode.json",
  info: {
    mcp: {
      servers: {
        context7: {
          type: "remote",
          url: "https://mcp.context7.com/mcp",
          disabled: false,
        },
      },
    },
  },
};

const LIVE_DOC_JSONC = {
  type: "document",
  path: "C:/Users/me/.config/opencode/opencode.jsonc",
  info: {
    mcp: {
      servers: {
        "cloudflare-docs": {
          type: "remote",
          url: "https://docs.mcp.cloudflare.com/mcp",
          disabled: false,
        },
      },
    },
  },
};

const LIVE = {
  data: [
    LIVE_DOC_JSON,
    LIVE_DOC_JSONC,
    { type: "directory", path: "C:/Users/me/.config/opencode" },
    { type: "directory", path: "C:/Users/me/.opencode" },
  ],
};

/** The merged, authored config of one server, asserted present. */
const authored = (name: string): Record<string, unknown> => {
  const entry = mcpServerEntries(mergeConfigLayers(LIVE))[name];
  assert.ok(entry, `missing authored config for ${name}`);
  return entry;
};

describe("configDocumentInfos", () => {
  it("reads the info of every document and skips directory markers", () => {
    const infos = configDocumentInfos(LIVE);
    assert.equal(infos.length, 2);
    assert.deepEqual(
      infos.map((info) => info.mcp !== undefined),
      [true, true],
    );
  });

  it("accepts the payload without its {data} wrapper", () => {
    assert.equal(configDocumentInfos(LIVE.data).length, 2);
  });

  it("accepts a bare object, which is the flat shape a merged answer would use", () => {
    const flat = { mcp: { servers: { a: { type: "local", command: ["a"] } } } };
    assert.deepEqual(configDocumentInfos(flat), [flat]);
  });

  it("skips rows with no info and rows typed as something else", () => {
    const payload = [
      { type: "document", path: "p", info: { a: 1 } },
      { type: "document", path: "p" },
      { type: "location", path: "p", info: { b: 2 } },
      null,
      "nope",
    ];
    assert.deepEqual(configDocumentInfos(payload), [{ a: 1 }]);
  });

  it("answers nothing for a payload that is not an object at all", () => {
    assert.deepEqual(configDocumentInfos(undefined), []);
    assert.deepEqual(configDocumentInfos("nope"), []);
  });
});

describe("mergeConfigLayers", () => {
  it("keeps the servers of BOTH documents, which reading the payload flat lost", () => {
    const entries = mcpServerEntries(mergeConfigLayers(LIVE));
    assert.deepEqual(Object.keys(entries).sort(), ["cloudflare-docs", "context7"]);
    assert.equal(authored("context7").url, "https://mcp.context7.com/mcp");
    assert.equal(authored("cloudflare-docs").disabled, false);
  });

  it("merges objects key by key instead of replacing them", () => {
    const merged = mergeConfigLayers([
      { type: "document", info: { mcp: { servers: { a: { url: "one", disabled: true } } } } },
      { type: "document", info: { mcp: { servers: { b: { url: "two" } } } } },
    ]);
    const entries = mcpServerEntries(merged);
    assert.deepEqual(Object.keys(entries).sort(), ["a", "b"]);
    assert.deepEqual(entries.a, { url: "one", disabled: true });
  });

  it("lets the later document win for the same key", () => {
    const merged = mergeConfigLayers([
      { type: "document", info: { mcp: { servers: { a: { url: "one", disabled: true } } } } },
      { type: "document", info: { mcp: { servers: { a: { url: "two" } } } } },
    ]);
    assert.deepEqual(mcpServerEntries(merged).a, { url: "two", disabled: true });
  });

  it("replaces arrays rather than concatenating them", () => {
    const merged = mergeConfigLayers([
      { type: "document", info: { command: ["a", "b"] } },
      { type: "document", info: { command: ["c"] } },
    ]);
    assert.deepEqual(merged.command, ["c"]);
  });

  it("shares no reference with the payload, so a caller cannot write back into it", () => {
    const merged = mergeConfigLayers(LIVE);
    const entry = mcpServerEntries(merged)["context7"];
    assert.ok(entry);
    entry.disabled = true;
    assert.equal(LIVE_DOC_JSON.info.mcp.servers.context7.disabled, false);
  });

  it("answers an empty object for a payload with no document at all", () => {
    assert.deepEqual(mergeConfigLayers([{ type: "directory", path: "p" }]), {});
    assert.deepEqual(mergeConfigLayers(undefined), {});
  });

  it("ignores prototype-polluting keys at every depth", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const payload = JSON.parse(
      '[{"type":"document","info":{"__proto__":{"polluted":true},"safe":1,"nested":{"constructor":{"prototype":{"nestedPolluted":true}},"keep":true},"arr":[{"__proto__":{"arrPolluted":true}}]}}]',
    );
    try {
      const merged = mergeConfigLayers(payload);
      assert.deepEqual(merged, { safe: 1, nested: { keep: true }, arr: [{}] });
      assert.equal(Object.getPrototypeOf(merged), Object.prototype);
      assert.equal(Object.hasOwn(merged, "__proto__"), false);
      assert.equal(Object.hasOwn(proto, "polluted"), false);
      assert.equal(Object.hasOwn(proto, "nestedPolluted"), false);
      assert.equal(Object.hasOwn(proto, "arrPolluted"), false);
    } finally {
      delete proto.polluted;
      delete proto.nestedPolluted;
      delete proto.arrPolluted;
    }
  });
});

describe("mcpServerEntries", () => {
  it("drops entries that are not objects instead of passing them through", () => {
    const merged = mergeConfigLayers({
      mcp: { servers: { good: { type: "local" }, bad: "nope", alsoBad: null, list: [] } },
    });
    assert.deepEqual(Object.keys(mcpServerEntries(merged)), ["good"]);
  });

  it("answers nothing when mcp or servers is missing or mistyped", () => {
    assert.deepEqual(mcpServerEntries({}), {});
    assert.deepEqual(mcpServerEntries({ mcp: { servers: [] } }), {});
    assert.deepEqual(mcpServerEntries({ mcp: "nope" }), {});
  });
});
