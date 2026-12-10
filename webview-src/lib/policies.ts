/** Ordered `experimental.policies` statements, and how to explain them.
 *
 * Policies are the binary layer ABOVE ordinary permissions. They never prompt,
 * and a `permission` deny is applied AFTER agent rules and AFTER saved
 * "Allow always" approvals. That is precisely the case a user cannot explain
 * today: the approval exists, the tool still fails, and no client says why.
 * This module turns "it failed" into "this rule did it".
 *
 * Enforcement is entirely server-side. Nothing here decides anything; it only
 * reproduces the documented evaluation order so the UI can explain it.
 *
 * Live-verified 2026-09-26 against daemon 2.0.16: `config.get` returns one
 * entry per config DOCUMENT, each carrying its own path and its own
 * `experimental.policies` array verbatim (see `scripts/policy-probe.mjs`).
 *
 * Everything here is pure so the precedence rules can be unit tested against
 * hand-computed fixtures.
 */

/** The actions a released daemon defines, plus the legacy spelling this client
 *  was first written against. See `POLICY_ACTIONS` in `src/apiAdapter.ts`: both
 *  sides filter on the same list, because a statement the daemon accepts must
 *  not vanish from the explanation of why a tool call was refused.
 *
 *  The eleven released actions are the 2.5.1 union (`integration.connect`,
 *  `mcp.use`, `skill.use` and `plugin.use` arrived in 2.2.3, `websearch.use` in
 *  2.2.6, `experimental.tool.auto` and `experimental.permission.save` in 2.4.4,
 *  `experimental.server.pair` in 2.4.6); `permission` is kept only for configs
 *  authored against an older daemon. */
export type PolicyAction =
  | "provider.use"
  | "tool.use"
  | "integration.use"
  | "integration.connect"
  | "mcp.use"
  | "skill.use"
  | "plugin.use"
  | "websearch.use"
  | "experimental.tool.auto"
  | "experimental.permission.save"
  | "experimental.server.pair"
  | "permission";
export type PolicyEffect = "allow" | "deny";

export const POLICY_ACTIONS = [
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
] as const;

/** True for an action this client will render. */
export function isPolicyAction(value: unknown): value is PolicyAction {
  return typeof value === "string" && (POLICY_ACTIONS as readonly string[]).includes(value);
}

export interface PolicyStatement {
  action: PolicyAction;
  resource: string;
  effect: PolicyEffect;
  /** Config document that authored it, as reported by `config.get`. */
  source?: string;
}

/**
 * Console-managed statements are appended by the daemon after every authored
 * statement, and they belong to no config document, so they cannot appear in
 * `config.get`. Everything this module reports is AUTHORED policy only, and the
 * UI must never claim that nothing is blocking something.
 */
export const POLICY_COMPLETENESS_NOTE =
  "Authored policy only. A connected OpenCode Console workspace appends its own statements " +
  "that no config file contains, so this list can be incomplete.";

/** Whole-value wildcard match, same semantics as permissions: `*` is zero or
 *  more characters, `?` is exactly one. */
function globMatch(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let mark = 0;
  while (v < value.length) {
    const pc = pattern[p];
    if (pc === "?") {
      p += 1;
      v += 1;
    } else if (pc === "*") {
      star = p;
      p += 1;
      mark = v;
    } else if (pc === value[v]) {
      p += 1;
      v += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      v = mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/**
 * Does a policy resource pattern cover this concrete value?
 *
 * Upstream quirk worth keeping: a pattern ending in `" *"` also matches the
 * value without arguments, so `shell:git push *` covers a bare `git push`.
 */
export function policyResourceMatches(pattern: string, value: string): boolean {
  if (globMatch(pattern, value)) return true;
  const bare = pattern.endsWith(" *") ? pattern.slice(0, -2) : undefined;
  return bare !== undefined && globMatch(bare, value);
}

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/**
 * Authority tier, LOWEST first. Upstream evaluates policies in ascending
 * authority and the last match wins, which reverses ordinary settings: broad
 * config is applied last and overrides narrow config, so a repository cannot
 * re-enable a provider a global config denied.
 *
 * 0 = `.opencode/` document, 1 = direct `opencode.json(c)`, 2 = outside the
 * workspace (the global config). Within a tier, OUTER directories beat inner
 * ones, so outer paths are evaluated later and therefore win.
 */
export function policyTier(source: string | undefined, workspace?: string): 0 | 1 | 2 {
  if (!source) return 1;
  const s = norm(source);
  if (/(^|\/)\.opencode(\/|$)/.test(s)) return 0;
  if (workspace) {
    const w = norm(workspace);
    if (s !== w && !s.startsWith(`${w}/`)) return 2;
  }
  return 1;
}

/**
 * Order statements the way the daemon evaluates them.
 *
 * Upstream reverses ordinary settings precedence: statements from broader
 * configuration are evaluated LATER so they override narrower ones, and the last
 * match wins. So the sort is lowest authority first (`.opencode/`, then direct
 * project config, then global, then Console), and within one tier by DESCENDING
 * path length, because a longer path is a deeper directory and the outer
 * document is the one with higher authority.
 *
 * Ties keep authored order, which is what upstream does inside a single file.
 */
export function orderPolicies(
  statements: readonly PolicyStatement[],
  workspace?: string,
): PolicyStatement[] {
  return statements
    .map((s, i) => ({
      s,
      i,
      tier: policyTier(s.source, workspace),
      len: (s.source ?? "").length,
    }))
    .sort((a, b) => a.tier - b.tier || b.len - a.len || a.i - b.i)
    .map((x) => x.s);
}

/**
 * The statement that decides this action, or `undefined` when nothing matches
 * (upstream: unmatched means allowed). A `permission` `allow` never grants
 * access on its own; it only lifts an earlier broader `deny`, after which the
 * agent's own rules decide - so an `allow` winner is reported, not acted on.
 */
export function explainPolicy(
  ordered: readonly PolicyStatement[],
  action: PolicyAction,
  resource: string,
): PolicyStatement | undefined {
  let winner: PolicyStatement | undefined;
  for (const s of ordered) {
    if (s.action === action && policyResourceMatches(s.resource, resource)) winner = s;
  }
  return winner;
}

/**
 * Is this action hard-denied? A `deny` winner is final: the daemon does not
 * prompt and does not consult saved approvals.
 */
export function isPolicyDenied(
  ordered: readonly PolicyStatement[],
  action: PolicyAction,
  resource: string,
): boolean {
  return explainPolicy(ordered, action, resource)?.effect === "deny";
}

/** Short label for a provider row or a policy list entry. */
export function policySourceLabel(source: string | undefined): string {
  if (!source) return "unknown source";
  return source.replace(/\\/g, "/");
}
