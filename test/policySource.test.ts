/**
 * Where the policy explainer reads from, and which statements it accepts.
 *
 * The regression this covers (found in the 2026-10-17 release-matrix pass):
 * 2.0.29 stabilised authored policies at the TOP LEVEL of a config document
 * (`policies`, beside `permissions`) while keeping `experimental.policies` for
 * compatibility, and the reader looked only at the old key, so a policy authored
 * the new way was invisible. Its action filter also knew two of the three
 * released actions, so `tool.use` and `integration.use` statements - which the
 * daemon enforces - were dropped even when they were found.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { POLICY_ACTIONS, createApi, isPolicyAction } from "../src/apiAdapter";
import { isPolicyAction as webviewIsPolicyAction } from "../webview-src/lib/policies";

type Row = Record<string, unknown>;

function harness(documents: Row[]) {
  const client = {
    config: { get: async () => ({ data: documents }) },
  } as unknown as OpenCodeClient;
  return createApi({ getClient: () => client });
}

const statement = (action: string, resource: string, effect = "allow") => ({
  action,
  resource,
  effect,
});

describe("configPolicies", () => {
  it("reads the top-level key 2.0.29 made canonical", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/opencode.jsonc",
        info: { policies: [statement("provider.use", "anthropic", "deny")] },
      },
    ]);
    assert.deepEqual(await api.configPolicies(), [
      {
        action: "provider.use",
        resource: "anthropic",
        effect: "deny",
        source: "C:/me/opencode.jsonc",
      },
    ]);
  });

  it("still reads the legacy experimental key", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/old.jsonc",
        info: { experimental: { policies: [statement("permission", "shell:git push *")] } },
      },
    ]);
    const rows = await api.configPolicies();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.action, "permission");
  });

  it("prefers the canonical key when a document somehow carries both", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/both.jsonc",
        info: {
          policies: [statement("provider.use", "current")],
          experimental: { policies: [statement("provider.use", "stale")] },
        },
      },
    ]);
    const rows = await api.configPolicies();
    assert.deepEqual(
      rows.map((r) => r.resource),
      ["current"],
    );
  });

  it("keeps every released action, including the two it used to drop", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/all.jsonc",
        info: {
          policies: [
            statement("provider.use", "provider"),
            statement("tool.use", "shell"),
            statement("integration.use", "github"),
            statement("permission", "legacy"),
          ],
        },
      },
    ]);
    assert.deepEqual(
      (await api.configPolicies()).map((r) => r.action),
      ["provider.use", "tool.use", "integration.use", "permission"],
    );
  });

  it("drops what the daemon would drop: unknown actions, bad effects, empty resources", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/junk.jsonc",
        info: {
          policies: [
            statement("model.use", "nope"),
            statement("provider.use", "bad-effect", "maybe"),
            statement("provider.use", ""),
            { action: "provider.use" },
            statement("tool.use", "kept"),
          ],
        },
      },
    ]);
    assert.deepEqual(
      (await api.configPolicies()).map((r) => r.resource),
      ["kept"],
    );
  });

  it("skips directory markers and non-array policies", async () => {
    const api = harness([
      { type: "directory", info: { policies: [statement("provider.use", "ignored")] } },
      { type: "document", path: "C:/me/none.jsonc", info: { policies: "not-an-array" } },
      { type: "document", info: { policies: [statement("provider.use", "no-path")] } },
    ]);
    assert.deepEqual(await api.configPolicies(), [
      { action: "provider.use", resource: "no-path", effect: "allow", source: undefined },
    ]);
  });

  it("answers an empty list when config.get is not a list", async () => {
    const client = { config: { get: async () => ({ data: {} }) } } as unknown as OpenCodeClient;
    const api = createApi({ getClient: () => client });
    assert.deepEqual(await api.configPolicies(), []);
  });
});

describe("the shared action vocabulary", () => {
  it("names the eleven released actions plus the legacy one, on both sides of the wire", () => {
    assert.deepEqual(
      [...POLICY_ACTIONS],
      [
        "provider.use",
        "tool.use",
        "integration.use",
        "integration.connect",
        "mcp.use",
        "skill.use",
        "plugin.use",
        "websearch.use",
        "experimental.tool.auto",
        "experimental.permission.save",
        "experimental.server.pair",
        "permission",
      ],
    );
    for (const action of POLICY_ACTIONS) {
      assert.equal(isPolicyAction(action), true, `${action} (host)`);
      assert.equal(webviewIsPolicyAction(action), true, `${action} (webview)`);
    }
    for (const value of ["model.use", "", 42, null, undefined, {}]) {
      assert.equal(isPolicyAction(value), false, `${String(value)} (host)`);
      assert.equal(webviewIsPolicyAction(value), false, `${String(value)} (webview)`);
    }
  });

  it("keeps a statement using a 2.2.3, 2.2.6 or 2.4.x action instead of dropping it", async () => {
    const api = harness([
      {
        type: "document",
        path: "C:/me/managed.jsonc",
        info: {
          policies: [
            statement("integration.connect", "claude"),
            statement("mcp.use", "github"),
            statement("skill.use", "release"),
            statement("plugin.use", "prettier"),
            statement("websearch.use", "tavily", "deny"),
            statement("experimental.tool.auto", "shell"),
            statement("experimental.permission.save", "edit", "deny"),
            statement("experimental.server.pair", "*", "deny"),
          ],
        },
      },
    ]);
    assert.deepEqual(
      (await api.configPolicies()).map((r) => [r.action, r.resource, r.effect]),
      [
        ["integration.connect", "claude", "allow"],
        ["mcp.use", "github", "allow"],
        ["skill.use", "release", "allow"],
        ["plugin.use", "prettier", "allow"],
        ["websearch.use", "tavily", "deny"],
        ["experimental.tool.auto", "shell", "allow"],
        ["experimental.permission.save", "edit", "deny"],
        ["experimental.server.pair", "*", "deny"],
      ],
    );
  });
});
