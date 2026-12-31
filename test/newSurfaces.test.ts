import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeMcpResourceHtml,
  mcpAppFailure,
  normalizeMcpAppCallResult,
  normalizeMcpResourceContent,
} from "../src/mcpResourcePreview";
import { composeImageDiffHtml } from "../src/imageDiffPreview";
import { formatLatency, formatThroughput, modelTimings } from "../webview-src/lib/modelTimings";
import { normalizeGoalState, parseGoalChangedEvent, parseGoalRpcOutput } from "../src/goalState";
import {
  mergeProviderSettings,
  readModelCapabilities,
  validateModelCapabilitiesPatch,
} from "../src/providerConfigWrite";

describe("MCP resource preview", () => {
  it("normalises wrapped and bare resource content and ignores malformed parts", () => {
    assert.deepEqual(
      normalizeMcpResourceContent(
        {
          data: {
            server: "docs",
            uri: "ui://chart",
            contents: [
              { type: "text", text: "<b>hi</b>", mimeType: "text/html" },
              { type: "blob", blob: "AAAA", mimeType: "image/png" },
              { type: "text", text: 7 },
              null,
            ],
          },
        },
        { server: "fallback", uri: "fallback" },
      ),
      {
        server: "docs",
        uri: "ui://chart",
        contents: [
          { type: "text", text: "<b>hi</b>", mimeType: "text/html" },
          { type: "blob", blob: "AAAA", mimeType: "image/png" },
        ],
      },
    );
    assert.deepEqual(
      normalizeMcpResourceContent(
        { contents: [{ type: "text", text: "plain" }] },
        {
          server: "s",
          uri: "u",
        },
      ),
      { server: "s", uri: "u", contents: [{ type: "text", text: "plain" }] },
    );
    assert.equal(normalizeMcpResourceContent(null), undefined);
  });

  it("composes a script-free preview with HTML in a sandboxed frame and images inline", () => {
    const html = composeMcpResourceHtml(
      {
        server: "docs",
        uri: "ui://page",
        contents: [
          { type: "text", text: '<script>alert("x")</script>', mimeType: "text/html" },
          { type: "blob", blob: "AAAA", mimeType: "image/png" },
          { type: "text", text: "<plain>" },
        ],
      },
      "Docs <page>",
    );
    assert.match(html, /script-src 'none'/);
    assert.match(html, /<iframe class="mcp-html" sandbox=""/);
    assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
    assert.match(html, /data:image\/png;base64,AAAA/);
    assert.match(html, /&lt;plain&gt;/);
    assert.match(html, /Docs &lt;page&gt;/);
  });

  it("maps MCP route failures to readable messages and keeps typed ones", () => {
    const missing = mcpAppFailure(404, "404 page not found");
    assert.equal(missing.ok, false);
    assert.match(missing.message, /2\.5\.0/);
    assert.match(missing.message, /mcp_apps/);
    assert.equal(
      mcpAppFailure(403, JSON.stringify({ message: "MCP apps are off" })).message,
      "MCP apps are off",
    );
    assert.match(mcpAppFailure(500, "").message, /HTTP 500/);
  });

  it("normalises an app call result", () => {
    assert.deepEqual(
      normalizeMcpAppCallResult({
        data: {
          isError: false,
          content: [{ type: "text", text: "ok" }],
          structuredContent: { n: 1 },
        },
      }),
      { isError: false, content: [{ type: "text", text: "ok" }], structuredContent: { n: 1 } },
    );
    assert.deepEqual(normalizeMcpAppCallResult({ isError: true }), { isError: true, content: [] });
    assert.equal(normalizeMcpAppCallResult("nope"), undefined);
  });
});

describe("image diff preview", () => {
  it("composes a side-by-side document with escaped names and labelled missing sides", () => {
    const html = composeImageDiffHtml(
      [
        {
          name: "assets/logo <v2>.png",
          left: "data:image/png;base64,AAA",
          rightLabel: "After (working tree)",
        },
        { name: "assets/new.png", right: "data:image/png;base64,BBB", note: "Added" },
      ],
      "Working changes",
    );
    assert.match(html, /script-src 'none'/);
    assert.match(html, /assets\/logo &lt;v2&gt;\.png/);
    assert.match(html, /data:image\/png;base64,AAA/);
    assert.match(html, /No image in the working tree\./);
    assert.match(html, /No previous image in the base revision\./);
    assert.match(html, /data:image\/png;base64,BBB/);
    assert.match(html, /Added/);
    assert.match(html, /Working changes/);
  });
});

describe("model timings", () => {
  it("aggregates transcript timestamps per model and ignores incomplete steps", () => {
    const rows = modelTimings([
      {
        type: "assistant",
        model: { providerID: "openai", id: "gpt-5" },
        time: { created: 1000, firstToken: 1500, completed: 2500 },
        tokens: { output: 200 },
      },
      {
        type: "assistant",
        model: { providerID: "openai", id: "gpt-5" },
        time: { created: 3000, firstToken: 3200, completed: 4200 },
        tokens: { output: 100 },
      },
      {
        type: "assistant",
        model: { providerID: "anthropic", id: "claude" },
        time: { created: 5000, completed: 6000 },
      },
      { type: "assistant", model: { providerID: "x", id: "y" }, time: { created: 1 } },
      { type: "user", time: { created: 1 } },
    ]);
    assert.equal(rows.length, 2);
    const openai = rows.find((row) => row.model === "openai/gpt-5");
    assert.ok(openai);
    assert.equal(openai.steps, 2);
    assert.equal(openai.avgStepMs, 1350);
    assert.equal(openai.avgFirstTokenMs, 350);
    assert.equal(Math.round(openai.outputTokensPerSec ?? 0), 150);
    const claude = rows.find((row) => row.model === "anthropic/claude");
    assert.ok(claude);
    assert.equal(claude.avgFirstTokenMs, undefined);
    assert.equal(claude.avgStepMs, 1000);
  });

  it("formats latency and throughput with a clear n/a", () => {
    assert.equal(formatLatency(undefined), "n/a");
    assert.equal(formatLatency(250), "250 ms");
    assert.equal(formatLatency(1500), "1.5 s");
    assert.equal(formatThroughput(undefined), "n/a");
    assert.equal(formatThroughput(12.34), "12 tok/s");
    assert.equal(formatThroughput(4.56), "4.6 tok/s");
  });
});

describe("goal state", () => {
  it("normalises goal states and rejects malformed rows", () => {
    assert.deepEqual(
      normalizeGoalState({
        id: "g1",
        objective: "Ship it",
        status: "active",
        reason: " next step ",
        rounds: 2,
        maxRounds: 50,
        stalls: 1,
        updatedAt: 10,
      }),
      {
        id: "g1",
        objective: "Ship it",
        status: "active",
        reason: "next step",
        rounds: 2,
        maxRounds: 50,
        stalls: 1,
        updatedAt: 10,
      },
    );
    assert.equal(normalizeGoalState({ id: "g", objective: "x", status: "later" }), undefined);
    assert.equal(normalizeGoalState({ id: "", objective: "x", status: "active" }), undefined);
  });

  it("parses the RPC output, including an explicit null goal", () => {
    assert.deepEqual(parseGoalRpcOutput({ output: null }), { goal: null });
    assert.deepEqual(parseGoalRpcOutput({ data: { output: null } }), { goal: null });
    assert.equal(parseGoalRpcOutput({}), undefined);
    assert.equal(parseGoalRpcOutput({ output: { bad: true } }), undefined);
  });

  it("parses changed events with top-level and nested payloads", () => {
    const goal = {
      id: "g1",
      objective: "Ship it",
      status: "paused",
      rounds: 1,
      maxRounds: 50,
      updatedAt: 5,
    };
    assert.deepEqual(parseGoalChangedEvent({ data: { sessionID: "s1", goal } }), {
      sessionID: "s1",
      goal: {
        id: "g1",
        objective: "Ship it",
        status: "paused",
        rounds: 1,
        maxRounds: 50,
        updatedAt: 5,
      },
    });
    assert.deepEqual(parseGoalChangedEvent({ data: { data: { sessionID: "s2", goal: null } } }), {
      sessionID: "s2",
      goal: null,
    });
    assert.equal(parseGoalChangedEvent({ data: { goal } }), undefined);
  });
});

describe("per-model reasoning capabilities config", () => {
  it("validates reasoning, temperature and tools patches and rejects malformed values", () => {
    assert.deepEqual(
      validateModelCapabilitiesPatch(
        {
          reasoning: {
            supported: true,
            toggle: true,
            effort: ["low", "high"],
            budget: { min: 100, max: 2000 },
          },
          temperature: false,
          tools: null,
        },
        "gpt-5",
      ),
      {
        reasoning: {
          supported: true,
          toggle: true,
          effort: ["low", "high"],
          budget: { min: 100, max: 2000 },
        },
        temperature: false,
        tools: null,
      },
    );
    assert.deepEqual(validateModelCapabilitiesPatch({ reasoning: { supported: false } }), {
      reasoning: { supported: false },
    });
    assert.equal(validateModelCapabilitiesPatch(null), null);
    assert.throws(
      () =>
        validateModelCapabilitiesPatch({
          reasoning: { supported: true, budget: { min: 5, max: 2 } },
        }),
      /cannot exceed/,
    );
    assert.throws(
      () => validateModelCapabilitiesPatch({ reasoning: { supported: true, effort: [] } }),
      /effort/,
    );
    assert.throws(
      () => validateModelCapabilitiesPatch({ reasoning: { supported: false, toggle: true } }),
      /unsupported/,
    );
    assert.throws(
      () => validateModelCapabilitiesPatch({ reasoning: { supported: "yes" } }),
      /supported/,
    );
    assert.throws(() => validateModelCapabilitiesPatch({ mystery: true }), /not supported/);
  });

  it("merges capabilities beside settings without losing unrelated config", () => {
    const next = mergeProviderSettings(
      {
        providers: {
          openai: {
            models: {
              "gpt-5": {
                settings: { compaction: { type: "summary" } },
                capabilities: { input: ["text", "image"], temperature: true },
                name: "GPT-5",
              },
            },
          },
        },
        other: { keep: true },
      },
      "openai",
      {},
      {
        "gpt-5": {
          encoding: "zstd",
          capabilities: {
            reasoning: {
              supported: true,
              toggle: true,
              effort: ["low", "high"],
              budget: { min: 128 },
            },
          },
        },
      },
    );
    const model = (
      (next.providers as Record<string, Record<string, unknown>>).openai as {
        models: Record<string, Record<string, unknown>>;
      }
    ).models["gpt-5"]!;
    assert.deepEqual(model.settings, { compaction: { type: "summary" }, encoding: "zstd" });
    assert.deepEqual(model.capabilities, {
      input: ["text", "image"],
      temperature: true,
      reasoning: { supported: true, toggle: true, effort: ["low", "high"], budget: { min: 128 } },
    });
    assert.equal(model.name, "GPT-5");
    assert.deepEqual(next.other, { keep: true });
  });

  it("clears reasoning or capability fields with null and reads authored capabilities", () => {
    const cleared = mergeProviderSettings(
      {
        providers: {
          p: {
            models: {
              m: {
                capabilities: {
                  reasoning: { supported: true, toggle: true },
                  temperature: true,
                  input: ["text"],
                },
              },
            },
          },
        },
      },
      "p",
      {},
      {
        m: {
          capabilities: {
            reasoning: null,
            temperature: null,
          },
        },
      },
    );
    const model = (
      (cleared.providers as Record<string, Record<string, unknown>>).p as {
        models: Record<string, Record<string, unknown>>;
      }
    ).models.m!;
    assert.deepEqual(model.capabilities, { input: ["text"] });
    assert.deepEqual(
      readModelCapabilities(
        {
          providers: {
            p: {
              models: {
                m: {
                  capabilities: {
                    reasoning: {
                      supported: true,
                      toggle: false,
                      effort: ["low"],
                      budget: { min: 10, max: 20 },
                    },
                    temperature: false,
                  },
                },
              },
            },
          },
        },
        "p",
        "p/m",
      ),
      {
        reasoning: {
          supported: true,
          toggle: false,
          effort: ["low"],
          budget: { min: 10, max: 20 },
        },
        temperature: false,
      },
    );
    assert.equal(readModelCapabilities({}, "p", "m"), undefined);
  });
});
