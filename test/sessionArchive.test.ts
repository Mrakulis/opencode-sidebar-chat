import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { createApi } from "../src/apiAdapter";

/**
 * The archive flag is the whole contract between this extension and the 2.1
 * session routes: it has to reach the server (otherwise the list is unfiltered,
 * because the server only filters when the parameter is present) and archived
 * rows have to be kept out of the active view even if a daemon ignores it.
 */
const row = (id: string, directory: string, archived?: number) => ({
  id,
  title: id,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2, ...(archived === undefined ? {} : { archived }) },
  location: { directory },
});

function apiWith(rows: unknown[], calls: unknown[], stamp?: number) {
  const client = {
    session: {
      list: async (input: unknown) => {
        calls.push(input);
        return { data: rows };
      },
      update: async (input: unknown) => {
        calls.push(input);
        return undefined;
      },
      /** `stamp` is what a real daemon reports back after the write. */
      get: async (input: unknown) => {
        calls.push({ get: input });
        return { id: "ses_1", time: stamp === undefined ? {} : { archived: stamp } };
      },
    },
  };
  return createApi({ getClient: () => client as unknown as OpenCodeClient });
}

describe("sessionList archive filter", () => {
  it("asks for the active set and drops an archived row a daemon still returns", async () => {
    const calls: unknown[] = [];
    const api = apiWith([row("a", "C:/p"), row("b", "C:/p", 99)], calls);
    const sessions = await api.sessionList(undefined, { archived: false });
    assert.deepEqual(calls, [{ archived: false }]);
    assert.deepEqual(
      sessions.map((s) => s.id),
      ["a"],
    );
  });

  it("asks for the archived set and keeps only archived rows", async () => {
    const calls: unknown[] = [];
    const api = apiWith([row("a", "C:/p"), row("b", "C:/p", 99)], calls);
    const sessions = await api.sessionList(undefined, { archived: true });
    assert.deepEqual(calls, [{ archived: true }]);
    assert.deepEqual(
      sessions.map((s) => s.id),
      ["b"],
    );
  });

  it("still folds the directory filter case-insensitively inside a scope", async () => {
    const api = apiWith(
      [row("a", "E:\\projects\\Proj"), row("b", "e:\\projects\\proj\\sub"), row("c", "E:\\Other")],
      [],
    );
    const sessions = await api.sessionList("e:\\projects\\proj", { archived: false });
    assert.deepEqual(
      sessions.map((s) => s.id),
      ["a", "b"],
    );
  });
});

describe("sessionArchive", () => {
  it("writes the flag through session.update, in both directions", async () => {
    const calls: unknown[] = [];
    await apiWith([], calls, 7).sessionArchive("ses_1", true);
    await apiWith([], calls).sessionArchive("ses_1", false);
    assert.deepEqual(calls, [
      { sessionID: "ses_1", archived: true },
      { get: { sessionID: "ses_1" } },
      { sessionID: "ses_1", archived: false },
      { get: { sessionID: "ses_1" } },
    ]);
  });

  it("reports an error when the server accepts the write and ignores it", async () => {
    // Measured on a live 2.0.32 daemon: 204, and `time.archived` stays unset.
    await assert.rejects(
      () => apiWith([], [], undefined).sessionArchive("ses_1", true),
      /did not change the session/,
    );
  });

  it("refuses to call a restore successful while the stamp is still there", async () => {
    await assert.rejects(
      () => apiWith([], [], 7).sessionArchive("ses_1", false),
      /did not change the session/,
    );
  });
});
