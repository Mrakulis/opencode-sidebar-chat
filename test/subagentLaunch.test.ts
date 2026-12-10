import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { launchSubagent, type SubagentLaunchApi } from "../src/subagentLaunch";

/**
 * `subagent.launch` creates a child session on the server and then starts it.
 * When the start fails (a provider error is the common case) nobody ever
 * learns the child id, so the session stayed behind as an orphan.
 */
function fakeApi(overrides: Partial<SubagentLaunchApi> = {}): {
  api: SubagentLaunchApi;
  removed: string[];
  prompted: string[];
} {
  const removed: string[] = [];
  const prompted: string[] = [];
  const api: SubagentLaunchApi = {
    create: () => Promise.resolve({ id: "ses_child" }),
    prompt: (sessionID) => {
      prompted.push(sessionID);
      return Promise.resolve(undefined);
    },
    remove: (sessionID) => {
      removed.push(sessionID);
      return Promise.resolve(undefined);
    },
    ...overrides,
  };
  return { api, removed, prompted };
}

describe("launchSubagent", () => {
  it("returns the child when the prompt starts", async () => {
    const { api, removed, prompted } = fakeApi();
    const child = await launchSubagent(api, { parentID: "ses_parent", text: "do it" });
    assert.equal(child.id, "ses_child");
    assert.deepEqual(prompted, ["ses_child"]);
    assert.deepEqual(removed, []);
  });

  it("removes the orphan and rethrows when the prompt fails", async () => {
    const { api, removed } = fakeApi({
      prompt: () => Promise.reject(new Error("provider 401")),
    });
    await assert.rejects(
      launchSubagent(api, { parentID: "ses_parent", text: "do it" }),
      /provider 401/,
    );
    assert.deepEqual(removed, ["ses_child"]);
  });

  it("still rethrows the prompt error when the cleanup also fails", async () => {
    const { api } = fakeApi({
      prompt: () => Promise.reject(new Error("provider 401")),
      remove: () => Promise.reject(new Error("already gone")),
    });
    await assert.rejects(
      launchSubagent(api, { parentID: "ses_parent", text: "do it" }),
      /provider 401/,
    );
  });
});
