import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  attentionLine,
  modelSummary,
  modelsLine,
  nextTab,
  providerRowStatus,
  routeAfterReload,
  showConnection,
} from "../webview-src/lib/providersNav";

/**
 * The providers drawer is one narrow column, and these helpers are what keep
 * each view answering exactly one question: the list says what you have and
 * what needs attention, the detail decides whether a connection form is worth
 * showing, and a reload must not strand you in a view whose provider is gone.
 */

describe("providerRowStatus", () => {
  it("reports an env-only provider as ready", () => {
    assert.deepEqual(
      providerRowStatus({ methods: ["env"], accounts: [], envOnly: true, modelCount: 6 }),
      { text: "env", tone: "ready" },
    );
  });

  it("asks for a key when a key method has no stored account", () => {
    assert.deepEqual(
      providerRowStatus({ methods: ["key"], accounts: [], envOnly: false, modelCount: 12 }),
      { text: "needs key", tone: "warn" },
    );
  });

  it("asks for sign-in when only oauth is offered", () => {
    assert.deepEqual(
      providerRowStatus({ methods: ["oauth"], accounts: [], envOnly: false, modelCount: 12 }),
      { text: "not signed in", tone: "warn" },
    );
  });

  it("asks for setup when only an external method is offered", () => {
    assert.deepEqual(
      providerRowStatus({ methods: ["external"], accounts: [], envOnly: false, modelCount: 3 }),
      { text: "needs setup", tone: "warn" },
    );
  });

  it("counts stored accounts", () => {
    assert.equal(
      providerRowStatus({
        methods: ["key"],
        accounts: [{ label: "work" }, { label: "personal" }],
        envOnly: false,
        modelCount: 12,
      }).text,
      "2 accounts",
    );
    assert.equal(
      providerRowStatus({
        methods: ["key"],
        accounts: [{ label: "work" }],
        envOnly: false,
        modelCount: 12,
      }).text,
      "1 account",
    );
  });

  it("prefers a stored account over the environment", () => {
    assert.deepEqual(
      providerRowStatus({
        methods: ["env", "key"],
        accounts: [{ label: "work" }],
        envOnly: true,
        modelCount: 12,
      }),
      { text: "1 account", tone: "ready" },
    );
  });

  it("never claims ready when the provider offers no models", () => {
    assert.deepEqual(
      providerRowStatus({ methods: [], accounts: [], envOnly: false, modelCount: 0 }),
      { text: "no models", tone: "off" },
    );
  });

  it("flags an account whose provider has no enabled models", () => {
    assert.deepEqual(
      providerRowStatus({
        methods: ["key"],
        accounts: [{ label: "work" }],
        envOnly: false,
        modelCount: 0,
      }),
      { text: "1 account · no models", tone: "off" },
    );
    assert.deepEqual(
      providerRowStatus({ methods: ["env"], accounts: [], envOnly: true, modelCount: 0 }),
      { text: "env · no models", tone: "off" },
    );
  });

  it("falls back to the model count for a local provider", () => {
    assert.deepEqual(
      providerRowStatus({ methods: [], accounts: [], envOnly: false, modelCount: 5 }),
      { text: "5 models", tone: "ready" },
    );
  });
});

describe("showConnection", () => {
  it("stays open only while the provider has no account and can take one", () => {
    assert.equal(showConnection({ accounts: 0, methods: ["key"] }), true);
    assert.equal(showConnection({ accounts: 0, methods: ["oauth"] }), true);
    assert.equal(showConnection({ accounts: 0, methods: ["external"] }), true);
    assert.equal(showConnection({ accounts: 1, methods: ["key"] }), false);
    assert.equal(showConnection({ accounts: 0, methods: [] }), false);
  });

  it("stays open for an integration offering several methods at once", () => {
    assert.equal(showConnection({ accounts: 0, methods: ["key", "external"] }), true);
    assert.equal(showConnection({ accounts: 0, methods: ["oauth", "external", "cli"] }), true);
  });

  it("stays open for a CLI integration the catalog reports as a command", () => {
    // The catalog spells this family `command`, and it was the one method with
    // no connect control at all once the row's unconditional ⇱ was removed.
    assert.equal(showConnection({ accounts: 0, methods: ["command"] }), true);
  });

  it("does not treat a provider already holding an env credential as unanswered", () => {
    assert.equal(showConnection({ accounts: 1, methods: ["env", "key"] }), false);
  });
});

describe("attentionLine", () => {
  it("names the first provider that needs something", () => {
    assert.equal(
      attentionLine([
        { name: "OpenAI", status: { text: "2 accounts", tone: "ready" } },
        { name: "Groq", status: { text: "needs key", tone: "warn" } },
      ]),
      "Groq needs a key",
    );
  });

  it("turns a negated status into a positive phrase", () => {
    assert.equal(
      attentionLine([{ name: "Mistral", status: { text: "not signed in", tone: "warn" } }]),
      "Mistral needs sign in",
    );
  });

  it("counts the rest instead of listing them", () => {
    assert.equal(
      attentionLine([
        { name: "Groq", status: { text: "needs key", tone: "warn" } },
        { name: "Mistral", status: { text: "not signed in", tone: "warn" } },
      ]),
      "Groq needs a key, and 1 more needs attention",
    );
  });

  it("says nothing when everything is fine", () => {
    assert.equal(
      attentionLine([{ name: "OpenAI", status: { text: "2 accounts", tone: "ready" } }]),
      undefined,
    );
  });
});

describe("routeAfterReload", () => {
  const providers = [{ id: "openai" }, { id: "groq" }];

  it("keeps the route while its provider still exists", () => {
    assert.deepEqual(routeAfterReload({ kind: "provider", id: "groq" }, providers), {
      kind: "provider",
      id: "groq",
    });
    assert.deepEqual(routeAfterReload({ kind: "models", id: "groq" }, providers), {
      kind: "models",
      id: "groq",
    });
  });

  it("falls back to the list when the provider is gone", () => {
    assert.deepEqual(routeAfterReload({ kind: "provider", id: "gone" }, providers), {
      kind: "list",
    });
    assert.deepEqual(routeAfterReload({ kind: "models", id: "gone" }, providers), {
      kind: "list",
    });
  });

  it("leaves the add route alone", () => {
    assert.deepEqual(routeAfterReload({ kind: "add" }, providers), { kind: "add" });
  });
});

describe("nextTab", () => {
  it("moves right and wraps at the end", () => {
    assert.equal(nextTab("providers", "ArrowRight"), "mcp");
    assert.equal(nextTab("web", "ArrowRight"), "providers");
  });

  it("moves left and wraps at the start", () => {
    assert.equal(nextTab("mcp", "ArrowLeft"), "providers");
    assert.equal(nextTab("providers", "ArrowLeft"), "web");
  });

  it("jumps to the ends", () => {
    assert.equal(nextTab("plugins", "Home"), "providers");
    assert.equal(nextTab("mcp", "End"), "web");
  });

  it("ignores keys the tabs pattern does not own", () => {
    assert.equal(nextTab("mcp", "ArrowDown"), undefined);
    assert.equal(nextTab("mcp", "Tab"), undefined);
    assert.equal(nextTab("mcp", "a"), undefined);
  });
});

describe("modelSummary", () => {
  it("reads as a fraction of the catalog", () => {
    assert.equal(modelSummary(12, 28), "12 of 28 enabled");
  });

  it("keeps the disabled half of the catalog in the fraction", () => {
    // The drawer used to filter to enabled models before counting, so a
    // provider with 12 of 28 enabled read "12 of 12 enabled".
    assert.equal(modelsLine(undefined, 28), "28 models");
    assert.equal(
      modelsLine(
        [{ enabled: true }, { enabled: true }, { enabled: false }, { enabled: false }],
        28,
      ),
      "2 of 4 enabled",
    );
    assert.equal(modelsLine([{ enabled: false }, { enabled: false }], 28), "0 of 2 enabled");
  });
});
