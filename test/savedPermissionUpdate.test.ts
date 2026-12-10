import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { createApi } from "../src/apiAdapter";

/**
 * Editing a saved rule is one route (`PATCH /api/permission/saved/{id}`) with a
 * body of `{action?, resource?}`, and the drawer trusts the row the server
 * answers back rather than the draft it typed. Both halves matter: the request
 * has to carry the edit, and a missing answer must surface as an error instead
 * of a rule that looks saved but was not.
 */
function apiWith(reply: (input: unknown) => Promise<unknown>, calls: unknown[]) {
  const client = {
    permission: {
      saved: {
        update: async (input: unknown) => {
          calls.push(input);
          return reply(input);
        },
      },
    },
  };
  return createApi({ getClient: () => client as unknown as OpenCodeClient });
}

describe("savedPermissionUpdate", () => {
  it("sends the id, action and resource, and returns the stored row", async () => {
    const calls: unknown[] = [];
    const stored = {
      id: "perm_1",
      projectID: "prj_1",
      action: "tool.use",
      resource: "bash:*",
      time: { created: 1, updated: 2 },
    };
    const api = apiWith(async () => stored, calls);
    const result = await api.savedPermissionUpdate("perm_1", "tool.use", "bash:*");
    assert.deepEqual(calls, [{ id: "perm_1", action: "tool.use", resource: "bash:*" }]);
    assert.deepEqual(result, stored);
  });

  it("uses a narrowed pattern when the server normalizes the edit", async () => {
    const calls: unknown[] = [];
    const api = apiWith(
      async () => ({ id: "perm_1", action: "shell", resource: "git status" }),
      calls,
    );
    const result = await api.savedPermissionUpdate("perm_1", "shell", "*");
    assert.equal(result.resource, "git status");
  });

  it("throws when the server answers no row", async () => {
    const calls: unknown[] = [];
    const api = apiWith(async () => undefined, calls);
    await assert.rejects(() => api.savedPermissionUpdate("perm_1", "shell", "*"), /did not return/);
  });
});
