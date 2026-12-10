import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { SkeletonRows } from "./Loading";
import {
  POLICY_COMPLETENESS_NOTE,
  isPolicyAction,
  orderPolicies,
  policySourceLabel,
  type PolicyStatement,
} from "../lib/policies";

/** The host adapter already validates each statement, but the webview must not
 *  trust the wire blindly: anything unrecognized is dropped rather than
 *  rendered as if it were a live rule. */
function toStatements(rows: unknown): PolicyStatement[] {
  if (!Array.isArray(rows)) return [];
  const out: PolicyStatement[] = [];
  for (const raw of rows as Array<Record<string, unknown>>) {
    const action = raw?.action;
    const effect = raw?.effect;
    if (!isPolicyAction(action)) continue;
    if (effect !== "allow" && effect !== "deny") continue;
    if (typeof raw.resource !== "string" || !raw.resource) continue;
    out.push({
      action,
      resource: raw.resource,
      effect,
      source: typeof raw.source === "string" ? raw.source : undefined,
    });
  }
  return out;
}

/**
 * Read-only view of `experimental.policies`.
 *
 * Policies are enforced by the daemon, never by us: there is no write route in
 * this client generation (`config.update` only carries `shell`), so this shows
 * what is in force and why, and leaves editing to the config file. The value is
 * the explanation, because a policy deny overrides agent rules AND saved
 * "Allow always" approvals, which is otherwise invisible.
 */
export function PoliciesSection({ directory }: { directory?: string }) {
  const [statements, setStatements] = useState<PolicyStatement[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setStatements(toStatements(await rpc.call("permissions.policies")));
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Reproduce the daemon's evaluation order so the list reads top to bottom the
  // way the rules actually apply: lowest authority first, last match wins.
  const ordered = orderPolicies(statements, directory);

  return (
    <>
      <div className="drawer-legend">
        <span className="policy-note">
          Configuration policy ({ordered.length}) - evaluated top to bottom, last match wins.
          Broader config is applied last and overrides narrower config, so a repository cannot
          re-enable what a global config denies. A deny never prompts and overrides saved approvals.
        </span>
      </div>
      {error && <div className="composer-error">{error}</div>}
      {loading && ordered.length === 0 && !error ? (
        <SkeletonRows rows={3} label="Loading policy" />
      ) : ordered.length === 0 ? (
        <div className="drawer-empty">
          No authored policy statements. Anything not matched here is allowed by ordinary
          permissions.
        </div>
      ) : (
        <div className="perm-resources">
          {ordered.map((s, i) => (
            <div key={`${s.source ?? "?"}:${i}`} className="session-row">
              <code className="perm-res" style={{ flex: 1 }}>
                [{s.effect}] {s.action}: {s.resource}
              </code>
              <code
                className="perm-res policy-source"
                title={`Authored in ${policySourceLabel(s.source)}`}
              >
                {shortSource(s.source)}
              </code>
            </div>
          ))}
        </div>
      )}
      <div className="policy-note policy-foot">{POLICY_COMPLETENESS_NOTE}</div>
    </>
  );
}

/** Last two path segments, so a global and a project `opencode.jsonc` can still
 *  be told apart in a narrow drawer. The full path is the row tooltip. */
function shortSource(source: string | undefined): string {
  if (!source) return "unknown";
  const parts = policySourceLabel(source).split("/").filter(Boolean);
  if (parts.length <= 2) return parts.join("/") || source;
  return `…/${parts.slice(-2).join("/")}`;
}
