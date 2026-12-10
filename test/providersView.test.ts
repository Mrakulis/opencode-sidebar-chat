import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addableIntegrations,
  connectedIntegrationIds,
  connectedProviders,
  connectionLabels,
  integrationFor,
  isLocalBaseURL,
  mcpIntegrationIds,
  mcpSummary,
  methodTypes,
  searchAddable,
  splitByLocality,
  websearchIds,
  type WireIntegration,
  type WireMcpServer,
  type WireProvider,
} from "../webview-src/lib/providersView";

const it_ = (id: string, name = id, extra: Partial<WireIntegration> = {}): WireIntegration => ({
  id,
  name,
  ...extra,
});

describe("methodTypes", () => {
  it("normalizes object and string methods and de-dupes", () => {
    assert.deepEqual(
      methodTypes(it_("x", "X", { methods: [{ type: "key" }, "key", { type: "oauth" }] })),
      ["key", "oauth"],
    );
  });
  it("is empty when methods are missing", () => {
    assert.deepEqual(methodTypes(it_("x")), []);
  });
});

describe("connectionLabels", () => {
  it("keeps server order, names env entries and carries credential ids", () => {
    const rows = connectionLabels(
      it_("x", "X", {
        connections: [
          { type: "credential", id: "cred_1", label: "default" },
          { type: "env", name: "X_API_KEY" },
        ],
      }),
    );
    assert.deepEqual(rows, [
      { label: "default", kind: "credential", id: "cred_1" },
      { label: "X_API_KEY", kind: "env" },
    ]);
  });

  it("surfaces a needs_auth status with its message and sign-in url", () => {
    const rows = connectionLabels(
      it_("x", "X", {
        connections: [
          {
            type: "credential",
            id: "cred_1",
            label: "expired",
            status: { status: "needs_auth", message: "token expired", url: "https://x/login" },
          },
          { type: "credential", id: "cred_2", label: "fine" },
        ],
      }),
    );
    assert.deepEqual(rows[0], {
      label: "expired",
      kind: "credential",
      id: "cred_1",
      needsAuth: true,
      statusMessage: "token expired",
      statusUrl: "https://x/login",
    });
    assert.equal(rows[1]?.needsAuth, undefined);
  });
});

describe("connectedProviders", () => {
  const providers: WireProvider[] = [
    { id: "groq", name: "Groq", activation: "auto" },
    { id: "opencode", name: "OpenCode Zen", activation: "enabled" },
    { id: "opencode-go", name: "OpenCode Go", activation: "enabled" },
    { id: "zai", name: "Z.AI", activation: "disabled" },
    { id: "anthropic", name: "Anthropic", activation: "auto" },
  ];
  it("drops disabled and orders Zen, Go, then the rest by name", () => {
    assert.deepEqual(
      connectedProviders(providers).map((p) => p.id),
      ["opencode", "opencode-go", "anthropic", "groq"],
    );
  });
});

describe("addableIntegrations", () => {
  const providers: WireProvider[] = [
    { id: "groq", name: "Groq", activation: "auto", integrationID: "groq" },
    { id: "lmstudio", name: "LM Studio", activation: "enabled", integrationID: "lmstudio" },
  ];
  const integrations: WireIntegration[] = [
    it_("groq", "Groq"),
    it_("lmstudio", "LM Studio"),
    it_("anthropic", "Anthropic"),
    it_("exa", "Exa"),
    it_("cloudflare", "cloudflare"),
    it_("mcp_1234", "context7"),
    it_("mystery", "Mystery", { id: "mcp_deadbeef" }),
  ];
  const mcp: WireMcpServer[] = [
    { name: "cloudflare", integrationID: "cloudflare" },
    { name: "context7", integrationID: "mcp_4a5115f0fa99b9e3" },
  ];
  it("keeps only genuinely addable providers", () => {
    assert.deepEqual(
      addableIntegrations(integrations, providers, mcp, [{ id: "exa" }]).map((i) => i.id),
      ["anthropic"],
    );
  });
  it("excludes mcp_-prefixed ids even before mcp.list answers", () => {
    const rows = addableIntegrations(integrations, providers, [], []);
    assert.equal(
      rows.some((i) => i.id.startsWith("mcp_")),
      false,
    );
  });
});

describe("searchAddable", () => {
  const rows = [it_("anthropic", "Anthropic"), it_("anyscale", "Anyscale")];
  it("returns nothing for an empty query", () => {
    assert.deepEqual(searchAddable(rows, "   "), []);
  });
  it("matches id or name, case-insensitively", () => {
    assert.deepEqual(
      searchAddable(rows, "ANTH").map((i) => i.id),
      ["anthropic"],
    );
    assert.deepEqual(
      searchAddable(rows, "scale").map((i) => i.id),
      ["anyscale"],
    );
  });
  it("honors the limit", () => {
    assert.equal(searchAddable(rows, "a", 1).length, 1);
  });
});

describe("integrationFor", () => {
  it("prefers integrationID then falls back to id", () => {
    const p: WireProvider = { id: "lmstudio", name: "LM Studio", integrationID: "lmstudio" };
    assert.equal(integrationFor(p, [it_("lmstudio")])?.id, "lmstudio");
    const q: WireProvider = { id: "anthropic", name: "Anthropic" };
    assert.equal(integrationFor(q, [it_("anthropic")])?.id, "anthropic");
  });
});

describe("isLocalBaseURL", () => {
  it("accepts loopback only", () => {
    assert.equal(isLocalBaseURL("http://127.0.0.1:1234/v1"), true);
    assert.equal(isLocalBaseURL("http://localhost:1234/v1"), true);
    assert.equal(isLocalBaseURL("https://openrouter.ai/api/v1"), false);
    assert.equal(isLocalBaseURL(undefined), false);
    assert.equal(isLocalBaseURL("not a url"), false);
  });
});

describe("splitByLocality", () => {
  const rows: Array<{ id: string; baseURL?: string }> = [
    { id: "lmstudio", baseURL: "http://127.0.0.1:1234/v1" },
    { id: "ollama", baseURL: "http://localhost:11434/v1" },
    { id: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
    { id: "groq" },
  ];
  it("splits on the base URL, not a hardcoded id list", () => {
    const { local, remote } = splitByLocality(rows);
    assert.deepEqual(
      local.map((r) => r.id),
      ["lmstudio", "ollama"],
    );
    assert.deepEqual(
      remote.map((r) => r.id),
      ["openrouter", "groq"],
    );
  });
  it("treats a provider with no base URL as remote", () => {
    assert.deepEqual(splitByLocality([{ baseURL: undefined }]).local, []);
  });
});

describe("mcp ids and summary", () => {
  const servers: WireMcpServer[] = [
    { name: "a", status: { status: "connected" }, integrationID: "mcp_a" },
    { name: "b", status: { status: "needs_auth" }, integrationID: "mcp_b" },
    { name: "c", status: { status: "disabled" } },
  ];
  it("collects integration ids", () => {
    assert.deepEqual([...mcpIntegrationIds(servers)], ["mcp_a", "mcp_b"]);
  });
  it("counts connected and needs_auth", () => {
    assert.deepEqual(mcpSummary(servers), { connected: 1, needsAuth: 1, total: 3 });
  });
});

describe("connectedIntegrationIds", () => {
  it("includes both integrationID and id", () => {
    const ids = connectedIntegrationIds([
      { id: "lmstudio", name: "LM Studio", integrationID: "lmstudio" },
      { id: "anthropic", name: "Anthropic" },
    ]);
    assert.deepEqual([...ids].sort(), ["anthropic", "lmstudio"]);
  });
});

describe("websearchIds", () => {
  it("collects present ids", () => {
    assert.deepEqual([...websearchIds([{ id: "exa" }, { name: "no id" }])], ["exa"]);
  });
});
