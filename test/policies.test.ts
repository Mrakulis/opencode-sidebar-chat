import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  explainPolicy,
  isPolicyDenied,
  orderPolicies,
  policyResourceMatches,
  policyTier,
  type PolicyStatement,
} from "../webview-src/lib/policies";

const st = (
  action: PolicyStatement["action"],
  resource: string,
  effect: PolicyStatement["effect"],
  source?: string,
): PolicyStatement => ({ action, resource, effect, source });

const GLOBAL = "C:/Users/me/.config/opencode/opencode.jsonc";
const PROJECT = "C:/work/app/opencode.jsonc";
const DOT_OPENCODE = "C:/work/app/.opencode/opencode.jsonc";
const NESTED = "C:/work/app/packages/api/opencode.jsonc";
const WS = "C:/work/app";

describe("policyResourceMatches", () => {
  it("matches literals and whole-value wildcards", () => {
    assert.equal(policyResourceMatches("shell:git status *", "shell:git status"), true);
    assert.equal(policyResourceMatches("shell:git status *", "shell:git status --short"), true);
    assert.equal(policyResourceMatches("edit:*.env", "edit:.env"), true);
    assert.equal(policyResourceMatches("edit:*.env", "edit:prod.env"), true);
  });

  it("does not match a different value", () => {
    assert.equal(policyResourceMatches("shell:git push *", "shell:git pull"), false);
    assert.equal(policyResourceMatches("read:*/.ssh/*", "read:/home/me/.ssh/id_rsa"), true);
    assert.equal(policyResourceMatches("read:*/.ssh/*", "read:/home/me/.bashrc"), false);
  });

  // Upstream quirk: a pattern ending in " *" also covers the bare value, so
  // `shell:git push *` must catch a plain `git push` with no arguments.
  it('treats a trailing " *" as also covering the argument-less value', () => {
    assert.equal(policyResourceMatches("shell:git push *", "shell:git push"), true);
  });

  it("supports ? for exactly one character", () => {
    assert.equal(policyResourceMatches("subagent:general", "subagent:general"), true);
    assert.equal(policyResourceMatches("subagent:genera?", "subagent:general"), true);
    assert.equal(policyResourceMatches("subagent:genera?", "subagent:generalx"), false);
  });

  it("matches a bare * against anything", () => {
    assert.equal(policyResourceMatches("*", "anything at all"), true);
    assert.equal(policyResourceMatches("*", ""), true);
  });
});

describe("policyTier", () => {
  it("ranks .opencode lowest, direct project config next, global highest", () => {
    assert.equal(policyTier(DOT_OPENCODE, WS), 0);
    assert.equal(policyTier(PROJECT, WS), 1);
    assert.equal(policyTier(NESTED, WS), 1);
    assert.equal(policyTier(GLOBAL, WS), 2);
  });

  it("treats a document outside the workspace as global authority", () => {
    assert.equal(policyTier("D:/elsewhere/opencode.jsonc", WS), 2);
  });

  it("does not mistake a sibling with a shared prefix for the workspace", () => {
    // "C:/work/app-two" must not count as inside "C:/work/app".
    assert.equal(policyTier("C:/work/app-two/opencode.jsonc", WS), 2);
  });

  it("falls back to direct-config rank when the workspace is unknown", () => {
    assert.equal(policyTier(PROJECT, undefined), 1);
  });
});

describe("orderPolicies", () => {
  // Lowest authority is applied FIRST, so the broadest config lands last and
  // wins. That inversion is the whole point of policies over ordinary settings.
  it("evaluates narrow config first so broader config overrides it", () => {
    const ordered = orderPolicies(
      [st("provider.use", "openai", "allow", PROJECT), st("provider.use", "*", "deny", GLOBAL)],
      WS,
    );
    assert.equal(ordered[0]?.source, PROJECT);
    assert.equal(ordered[1]?.source, GLOBAL);
  });

  it("puts .opencode before the direct project config", () => {
    const ordered = orderPolicies(
      [
        st("permission", "shell:*", "deny", PROJECT),
        st("permission", "shell:*", "deny", DOT_OPENCODE),
      ],
      WS,
    );
    assert.equal(ordered[0]?.source, DOT_OPENCODE);
  });

  it("applies inner documents before the outer ones that beat them", () => {
    const ordered = orderPolicies(
      [st("provider.use", "*", "deny", PROJECT), st("provider.use", "anthropic", "allow", NESTED)],
      WS,
    );
    // NESTED is deeper, so it is applied first and the outer PROJECT deny wins.
    assert.equal(ordered[0]?.source, NESTED);
  });

  it("keeps authored order within a single file", () => {
    const ordered = orderPolicies(
      [
        st("permission", "shell:*", "deny", PROJECT),
        st("permission", "shell:git status *", "allow", PROJECT),
      ],
      WS,
    );
    assert.deepEqual(
      ordered.map((s) => s.resource),
      ["shell:*", "shell:git status *"],
    );
  });
});

describe("explainPolicy", () => {
  it("reports the last matching statement as the decision", () => {
    const ordered = orderPolicies(
      [st("provider.use", "*", "deny", GLOBAL), st("provider.use", "anthropic", "allow", GLOBAL)],
      WS,
    );
    assert.equal(explainPolicy(ordered, "provider.use", "anthropic")?.effect, "allow");
    assert.equal(explainPolicy(ordered, "provider.use", "openai")?.effect, "deny");
  });

  it("returns undefined when nothing matches, which upstream treats as allowed", () => {
    const ordered = orderPolicies([st("permission", "shell:rm *", "deny", GLOBAL)], WS);
    assert.equal(explainPolicy(ordered, "permission", "edit:src/app.ts"), undefined);
    assert.equal(isPolicyDenied(ordered, "permission", "edit:src/app.ts"), false);
  });

  it("only matches statements for the same action", () => {
    const ordered = orderPolicies([st("provider.use", "*", "deny", GLOBAL)], WS);
    // A provider deny must not be read as a permission deny.
    assert.equal(explainPolicy(ordered, "permission", "anything"), undefined);
  });

  it("shows a global deny winning over a project allow", () => {
    // The documented case: a repository cannot re-enable a globally denied
    // provider, because broader config is evaluated last.
    const ordered = orderPolicies(
      [
        st("provider.use", "openai", "allow", PROJECT),
        st("provider.use", "openai", "deny", GLOBAL),
      ],
      WS,
    );
    assert.equal(explainPolicy(ordered, "provider.use", "openai")?.effect, "deny");
    assert.equal(explainPolicy(ordered, "provider.use", "openai")?.source, GLOBAL);
  });

  it("lets a later allow lift a broader deny for one exception", () => {
    const ordered = orderPolicies(
      [
        st("permission", "shell:*", "deny", PROJECT),
        st("permission", "shell:git status *", "allow", PROJECT),
      ],
      WS,
    );
    assert.equal(isPolicyDenied(ordered, "permission", "shell:git status --short"), false);
    assert.equal(isPolicyDenied(ordered, "permission", "shell:rm -rf /"), true);
  });
});
