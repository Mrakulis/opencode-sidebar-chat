import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  automationCreateFailure,
  automationUpdateFailure,
  buildAutomationAction,
  buildAutomationCreate,
  buildAutomationTrigger,
  buildAutomationUpdate,
} from "../src/automationUpdate";

describe("buildAutomationUpdate", () => {
  it("accepts a trimmed name", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", name: "  renamed  " }), {
      id: "aut_1",
      patch: { name: "renamed" },
    });
  });

  it("accepts a timeout string and false to clear it", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", timeout: "10 minutes" }), {
      id: "aut_1",
      patch: { timeout: "10 minutes" },
    });
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", timeout: false }), {
      id: "aut_1",
      patch: { timeout: false },
    });
  });

  it("accepts both fields together", () => {
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", name: "n", timeout: "30s" }), {
      id: "aut_1",
      patch: { name: "n", timeout: "30s" },
    });
  });

  it("explains an unsupported older daemon, but keeps a typed 404 message", () => {
    assert.deepEqual(automationUpdateFailure(404, "404 page not found"), {
      ok: false,
      unsupported: true,
      message: "Editing automations needs OpenCode 2.6.0 or newer.",
    });
    assert.deepEqual(automationUpdateFailure(405, ""), {
      ok: false,
      unsupported: true,
      message: "Editing automations needs OpenCode 2.6.0 or newer.",
    });
    assert.deepEqual(
      automationUpdateFailure(404, JSON.stringify({ message: "Automation not found: aut_1" })),
      { ok: false, message: "Automation not found: aut_1" },
    );
    assert.deepEqual(
      automationUpdateFailure(
        400,
        JSON.stringify({ message: "timeout is only allowed for code and shell actions" }),
      ),
      { ok: false, message: "timeout is only allowed for code and shell actions" },
    );
    assert.deepEqual(automationUpdateFailure(500, ""), {
      ok: false,
      message: "The daemon refused that change (HTTP 500).",
    });
  });

  it("rejects missing id, empty name, bad timeout and empty patches", () => {
    assert.throws(() => buildAutomationUpdate({}), /id/i);
    assert.throws(() => buildAutomationUpdate({ id: "" }), /id/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1" }), /name|timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", name: "   " }), /name/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", name: 4 }), /name/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: "" }), /timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: "  " }), /timeout/i);
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", timeout: 30 }), /timeout/i);
  });

  it("accepts trigger, action, expiry and state edits", () => {
    assert.deepEqual(
      buildAutomationUpdate({
        id: "aut_1",
        trigger: { type: "cron", cron: "0 3 * * *", tz: "Europe/Berlin" },
        action: { type: "shell", command: "npm test" },
        timeout: "5 minutes",
        expires: "2027-01-01T00:00:00Z",
        state: { note: "x" },
      }),
      {
        id: "aut_1",
        patch: {
          trigger: { type: "cron", cron: "0 3 * * *", tz: "Europe/Berlin" },
          action: { type: "shell", command: "npm test" },
          timeout: "5 minutes",
          expires: "2027-01-01T00:00:00Z",
          state: { note: "x" },
        },
      },
    );
    assert.deepEqual(buildAutomationUpdate({ id: "aut_1", expires: false }), {
      id: "aut_1",
      patch: { expires: false },
    });
  });

  it("rejects a timeout on a prompt action and malformed triggers/actions", () => {
    assert.throws(
      () =>
        buildAutomationUpdate({
          id: "aut_1",
          timeout: "5 minutes",
          action: { type: "prompt", prompt: "hi" },
        }),
      /only allowed for code and shell/,
    );
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", trigger: "cron" }), /trigger/i);
    assert.throws(
      () => buildAutomationUpdate({ id: "aut_1", action: { type: "nope" } }),
      /action/i,
    );
    assert.throws(() => buildAutomationUpdate({ id: "aut_1", expires: "" }), /expires/i);
  });
});

describe("buildAutomationTrigger", () => {
  it("validates the four trigger arms", () => {
    assert.deepEqual(buildAutomationTrigger({ type: "every", every: " 30m " }), {
      type: "every",
      every: "30m",
    });
    assert.deepEqual(buildAutomationTrigger({ type: "at", at: "2027-01-01T00:00:00Z" }), {
      type: "at",
      at: "2027-01-01T00:00:00Z",
    });
    assert.deepEqual(
      buildAutomationTrigger({
        type: "event",
        server: "github",
        event: "push",
        args: { branch: "main" },
      }),
      { type: "event", server: "github", event: "push", args: { branch: "main" } },
    );
    assert.throws(() => buildAutomationTrigger({ type: "cron" }), /trigger\.cron/i);
    assert.throws(() => buildAutomationTrigger({ type: "event", server: "x" }), /trigger\.event/i);
    assert.throws(() => buildAutomationTrigger({ type: "later" }), /trigger\.type/i);
  });
});

describe("buildAutomationAction", () => {
  it("validates prompt targets, shell commands and code actions", () => {
    assert.deepEqual(buildAutomationAction({ type: "prompt", prompt: " review " }), {
      type: "prompt",
      prompt: "review",
    });
    assert.deepEqual(
      buildAutomationAction({
        type: "prompt",
        prompt: "review",
        to: { session: "ses_1" },
      }),
      { type: "prompt", prompt: "review", to: { session: "ses_1" } },
    );
    assert.deepEqual(
      buildAutomationAction({
        type: "prompt",
        prompt: "review",
        to: { subagent: "reviewer", model: "opencode/x" },
      }),
      { type: "prompt", prompt: "review", to: { subagent: "reviewer", model: "opencode/x" } },
    );
    assert.deepEqual(buildAutomationAction({ type: "shell", command: " true " }), {
      type: "shell",
      command: "true",
    });
    assert.deepEqual(buildAutomationAction({ type: "code", code: "1+1", args: [1] }), {
      type: "code",
      code: "1+1",
      args: [1],
    });
    assert.throws(() => buildAutomationAction({ type: "shell", command: "" }), /action\.command/i);
    assert.throws(
      () =>
        buildAutomationAction({
          type: "prompt",
          prompt: "x",
          to: { session: "s", subagent: "a" },
        }),
      /both/i,
    );
    assert.throws(
      () => buildAutomationAction({ type: "prompt", prompt: "x", to: {} }),
      /session or a subagent/i,
    );
  });
});

describe("buildAutomationCreate", () => {
  it("builds an automation with a session target and validates timeout rules", () => {
    assert.deepEqual(
      buildAutomationCreate({
        name: " nightly review ",
        trigger: { type: "every", every: "1h" },
        action: { type: "prompt", prompt: "review", to: { session: "ses_1" } },
        sessionID: "ses_1",
        directory: " D:/code ",
      }),
      {
        name: "nightly review",
        trigger: { type: "every", every: "1h" },
        action: { type: "prompt", prompt: "review", to: { session: "ses_1" } },
        sessionID: "ses_1",
        directory: "D:/code",
      },
    );
    assert.deepEqual(
      buildAutomationCreate({
        name: "shell job",
        trigger: { type: "every", every: "5m" },
        action: { type: "shell", command: "npm test" },
        timeout: "10 minutes",
        expires: "2027-01-01T00:00:00Z",
      }),
      {
        name: "shell job",
        trigger: { type: "every", every: "5m" },
        action: { type: "shell", command: "npm test" },
        timeout: "10 minutes",
        expires: "2027-01-01T00:00:00Z",
      },
    );
    assert.throws(
      () =>
        buildAutomationCreate({
          name: "bad",
          trigger: { type: "every", every: "5m" },
          action: { type: "prompt", prompt: "x" },
          timeout: "10 minutes",
        }),
      /only allowed for code and shell/,
    );
    assert.throws(
      () => buildAutomationCreate({ name: "no trigger", action: { type: "shell", command: "x" } }),
      /trigger/i,
    );
  });
});

describe("automationCreateFailure", () => {
  it("explains a missing create route and keeps typed server messages", () => {
    assert.deepEqual(automationCreateFailure(404, "404 page not found"), {
      ok: false,
      unsupported: true,
      message: "Creating automations needs OpenCode 2.3.1 or newer.",
    });
    assert.deepEqual(automationCreateFailure(400, JSON.stringify({ message: "cron is invalid" })), {
      ok: false,
      message: "cron is invalid",
    });
  });
});
