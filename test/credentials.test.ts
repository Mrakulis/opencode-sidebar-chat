import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createApi } from "../src/apiAdapter";
import type { OpenCodeClient } from "@opencode/client";

type Row = Record<string, unknown>;

/** One integration with a mix of credential and env connections. */
const INTEGRATION = "groq";

function conn(type: string, id: string, label?: string): Row {
  return type === "credential"
    ? { type: "credential", id, label, method: "key" }
    : { type: "env", name: id };
}

/**
 * The credential routes are keyed by CREDENTIAL id. The live 2.0.19 server
 * answers 204 for a nonexistent id and only logs a skip, so a client that
 * passes an integration id looks like it succeeded. This harness models that:
 * `remove`/`update`/`activate` only act on ids present in the credential set.
 */
function harness(connections: Row[]) {
  const removed: string[] = [];
  const activated: string[] = [];
  const relabeled: Array<[string, string]> = [];
  const connectKeys: Row[] = [];
  let list = [...connections];

  const client = {
    integration: {
      get: async () => ({ location: { directory: "C:\\tmp" }, data: { connections: list } }),
      connect: {
        // The create call mints a NEW cred_... row, newest first, like the server.
        key: async (input: Row) => {
          connectKeys.push({ ...input });
          const id = `cred_new${list.length}`;
          list = [{ type: "credential", id, label: input.label, method: "key" }, ...list];
        },
      },
    },
    credential: {
      list: async () => ({ connections: list }),
      remove: async (input: Row) => {
        const id = String(input.credentialID);
        // Record every attempt before the server's id check, so a regression
        // that passes an integration id is visible in `removed`.
        removed.push(id);
        if (!list.some((c) => c.id === id)) return; // server no-ops here
        list = list.filter((c) => c.id !== id);
      },
      activate: async (input: Row) => {
        const id = String(input.credentialID);
        if (!list.some((c) => c.id === id)) return;
        activated.push(id);
        list = [...list.filter((c) => c.id === id), ...list.filter((c) => c.id !== id)];
      },
      update: async (input: Row) => {
        const id = String(input.credentialID);
        if (!list.some((c) => c.id === id)) return;
        relabeled.push([id, String(input.label)]);
        list = list.map((c) => (c.id === id ? { ...c, label: input.label } : c));
      },
    },
  } as unknown as OpenCodeClient;

  return {
    api: createApi({ getClient: () => client }),
    removed,
    activated,
    relabeled,
    connectKeys,
    list: () => list,
  };
}

describe("credentialList", () => {
  it("returns only credential connections, in the server's order", async () => {
    // The wire carries no `active` flag: index 0 IS the active account.
    const h = harness([
      conn("credential", "cred_active", "work"),
      conn("env", "GROQ_API_KEY"),
      conn("credential", "cred_old", "personal"),
    ]);
    const rows = await h.api.credentialList(INTEGRATION);
    assert.deepEqual(
      rows.map((r) => [r.id, r.label]),
      [
        ["cred_active", "work"],
        ["cred_old", "personal"],
      ],
    );
  });

  it("degrades to an empty list when the server omits connections", async () => {
    const h = harness([]);
    assert.deepEqual(await h.api.credentialList(INTEGRATION), []);
  });

  it("labels an unlabeled credential rather than dropping it", async () => {
    const h = harness([conn("credential", "cred_1")]);
    const rows = await h.api.credentialList(INTEGRATION);
    assert.equal(rows[0]?.label, "(unlabeled)");
  });
});

describe("credentialRemoveLabeled", () => {
  it("removes the credential whose label matches, via its real id", async () => {
    const h = harness([
      conn("credential", "cred_ours", "mcp api key"),
      conn("credential", "cred_theirs", "default"),
    ]);
    const result = await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key");
    assert.deepEqual(result, { removed: 1 });
    // The regression: the id passed to the server must be cred_ours, NOT
    // "groq". Passing the integration id 204s and removes nothing.
    assert.deepEqual(h.removed, ["cred_ours"]);
    assert.deepEqual(
      h.list().map((c) => c.id),
      ["cred_theirs"],
    );
  });

  it("never passes an integration id to the server", async () => {
    const h = harness([conn("credential", "cred_ours", "mcp api key")]);
    await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key");
    assert.deepEqual(
      h.removed,
      ["cred_ours"],
      "integration id must not be used as a credential id",
    );
  });

  it("leaves credentials it did not create alone", async () => {
    const h = harness([
      conn("credential", "cred_ours", "mcp api key"),
      conn("credential", "cred_theirs", "default"),
      conn("env", "GROQ_API_KEY"),
    ]);
    const result = await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key");
    assert.deepEqual(result, { removed: 1 });
    // An env connection has no `id` (it has `name`), so identify by either.
    assert.deepEqual(
      h.list().map((c) => c.id ?? c.name),
      ["cred_theirs", "GROQ_API_KEY"],
    );
  });

  it("removes every match when a label was written twice", async () => {
    const h = harness([
      conn("credential", "cred_a", "mcp api key"),
      conn("credential", "cred_b", "mcp api key"),
      conn("credential", "cred_c", "default"),
    ]);
    assert.deepEqual(await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key"), {
      removed: 2,
    });
    assert.deepEqual(
      h.list().map((c) => c.id),
      ["cred_c"],
    );
  });

  it("reports zero rather than pretending it deleted something", async () => {
    const h = harness([conn("credential", "cred_theirs", "default")]);
    // The caller shows this to the user, so it must be truthful.
    assert.deepEqual(await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key"), {
      removed: 0,
    });
    assert.deepEqual(h.removed, []);
  });

  it("does nothing when the integration has no connections", async () => {
    const h = harness([]);
    assert.deepEqual(await h.api.credentialRemoveLabeled(INTEGRATION, "mcp api key"), {
      removed: 0,
    });
    assert.deepEqual(h.removed, []);
  });
});

describe("connectKey label", () => {
  it("stamps the label on the create call", async () => {
    // There is no separate create or rename route, so the label has to ride
    // along with the key or the credential is stuck as "default".
    const h = harness([]);
    await h.api.connectKey(INTEGRATION, "sk-test", "linear api key");
    assert.deepEqual(h.connectKeys, [
      { integrationID: INTEGRATION, key: "sk-test", label: "linear api key" },
    ]);
  });

  it("omits the label when none is given", async () => {
    const h = harness([]);
    await h.api.connectKey(INTEGRATION, "sk-test");
    assert.equal(h.connectKeys[0]?.label, undefined);
  });
});

describe("credentialActivate", () => {
  it("moves the target to the head of the list", async () => {
    const h = harness([conn("credential", "cred_a", "a"), conn("credential", "cred_b", "b")]);
    await h.api.credentialActivate("cred_b");
    assert.deepEqual(h.activated, ["cred_b"]);
    // Index 0 is what the UI renders as "in use".
    assert.equal((await h.api.credentialList(INTEGRATION))[0]?.id, "cred_b");
  });
});
