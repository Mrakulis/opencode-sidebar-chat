import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { Drawer } from "./Drawer";
import { PoliciesSection } from "./PoliciesSection";
import { SkeletonRows } from "./Loading";

interface SavedRule {
  id?: string;
  action?: string;
  resource?: string;
  effect?: string;
}

/** Manager for the server-side "always allow" permission rules (V2 permission.saved),
 *  plus the read-only policy explainer. `directory` is the active session's
 *  location, which is what tells a global config document apart from a project
 *  one when ordering policy statements by authority. */
export function SavedPermissionsDrawer({
  onClose,
  directory,
  sessionID,
}: {
  onClose(): void;
  directory?: string;
  /** Active session: its own ruleset is editable through `session.update`. */
  sessionID?: string;
}) {
  const [rules, setRules] = useState<SavedRule[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  /** The active session's own ruleset, round-tripped through session.update. */
  const [sessionRules, setSessionRules] = useState<
    Array<{ action: string; resource: string; effect: string }>
  >([]);
  const [ruleAction, setRuleAction] = useState("");
  const [ruleResource, setRuleResource] = useState("");
  const [ruleEffect, setRuleEffect] = useState<"allow" | "deny" | "ask">("ask");
  const [savingRules, setSavingRules] = useState(false);
  /** Saved rule being edited in place (`permission.saved.update`, 2.1.0). */
  const [editingRule, setEditingRule] = useState<
    { id: string; action: string; resource: string } | undefined
  >(undefined);
  const [savingRule, setSavingRule] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await rpc.call<Array<Record<string, unknown>>>("permissions.saved");
      setError(undefined);
      setRules(
        rows.map((r) => ({
          id: typeof r.id === "string" ? r.id : undefined,
          action:
            typeof r.action === "string"
              ? r.action
              : typeof (r as { type?: unknown }).type === "string"
                ? String((r as { type?: unknown }).type)
                : undefined,
          resource:
            typeof r.resource === "string"
              ? r.resource
              : typeof r.pattern === "string"
                ? r.pattern
                : undefined,
          effect: typeof r.effect === "string" ? r.effect : undefined,
        })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The session's own ruleset, re-read when the active session changes.
  useEffect(() => {
    if (!sessionID) {
      setSessionRules([]);
      return;
    }
    let live = true;
    void rpc
      .call<Array<{ action: string; resource: string; effect: string }>>("session.permissions", {
        sessionID,
      })
      .then((rows) => {
        if (live) setSessionRules(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (live) setSessionRules([]);
      });
    return () => {
      live = false;
    };
  }, [sessionID]);

  /** Persist the session's ruleset. `session.update` replaces the whole array. */
  const saveSessionRules = async (
    next: Array<{ action: string; resource: string; effect: string }>,
  ): Promise<boolean> => {
    if (!sessionID) return false;
    setSavingRules(true);
    setError(undefined);
    const previous = sessionRules;
    setSessionRules(next);
    try {
      await rpc.call("session.permissions.set", { sessionID, rules: next });
      return true;
    } catch (e) {
      setSessionRules(previous);
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSavingRules(false);
    }
  };

  const remove = async (id: string | undefined): Promise<void> => {
    if (!id) return;
    setRules((list) => list.filter((r) => r.id !== id));
    try {
      await rpc.call("permissions.saved.remove", { id });
    } catch {
      void load();
    }
  };

  /**
   * Save an edited rule. The server answers the stored row, so the list takes
   * its action and resource from that answer rather than from the draft: the
   * pattern may be normalized server-side, and showing what we typed would lie
   * about what the next permission check will match.
   */
  const saveRule = async (draft: {
    id: string;
    action: string;
    resource: string;
  }): Promise<void> => {
    const action = draft.action.trim();
    const resource = draft.resource.trim() || "*";
    setSavingRule(true);
    setError(undefined);
    try {
      const updated = await rpc.call<Record<string, unknown>>("permissions.saved.update", {
        id: draft.id,
        action,
        resource,
      });
      setRules((list) =>
        list.map((rule) =>
          rule.id === draft.id
            ? {
                ...rule,
                action: typeof updated.action === "string" ? updated.action : action,
                resource: typeof updated.resource === "string" ? updated.resource : resource,
              }
            : rule,
        ),
      );
      setEditingRule(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRule(false);
    }
  };

  return (
    <Drawer title="Saved permissions" onClose={onClose}>
      <PoliciesSection directory={directory} />
      {error && <div className="composer-error">{error}</div>}

      {sessionID && (
        <>
          <div className="menu-section">
            this session
            {savingRules && <span className="micro"> saving…</span>}
          </div>
          {sessionRules.length === 0 && (
            <div className="drawer-empty">
              No rules on this session. It inherits the saved rules below.
            </div>
          )}
          {sessionRules.map((r, i) => (
            <div key={`${r.action}:${r.resource}:${i}`} className="session-row">
              <code className="perm-res" style={{ flex: 1 }}>
                [{r.effect}] {r.action}: {r.resource}
              </code>
              <button
                type="button"
                className="rowdel"
                title="Remove this rule from the session"
                disabled={savingRules}
                onClick={() => void saveSessionRules(sessionRules.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          ))}
          <div className="perm-rule-add">
            <select
              className="search"
              aria-label="Rule action"
              value={ruleAction}
              onChange={(e) => setRuleAction(e.target.value)}
            >
              <option value="">action…</option>
              {["provider.use", "permission", "file.read", "file.write", "shell", "websearch"].map(
                (a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ),
              )}
            </select>
            <input
              className="search"
              placeholder="resource (e.g. *)"
              value={ruleResource}
              onChange={(e) => setRuleResource(e.target.value)}
            />
            <select
              className="search"
              aria-label="Rule effect"
              value={ruleEffect}
              onChange={(e) => setRuleEffect(e.target.value as "allow" | "deny" | "ask")}
            >
              <option value="ask">ask</option>
              <option value="allow">allow</option>
              <option value="deny">deny</option>
            </select>
            <button
              type="button"
              className="chip primary"
              disabled={savingRules || ruleAction.trim().length === 0}
              onClick={() => {
                const resource = ruleResource.trim() || "*";
                void saveSessionRules([
                  ...sessionRules,
                  { action: ruleAction.trim(), resource, effect: ruleEffect },
                ]).then((ok) => {
                  if (!ok) return;
                  setRuleAction("");
                  setRuleResource("");
                  setRuleEffect("ask");
                });
              }}
            >
              add
            </button>
          </div>
        </>
      )}

      {loading && rules.length === 0 && !error && (
        <SkeletonRows rows={4} label="Loading saved permissions" />
      )}
      {!loading && rules.length === 0 && !error ? (
        <div className="drawer-empty">No saved rules yet. “Allow always” adds one.</div>
      ) : (
        rules.map((r, i) => {
          const rowId = r.id;
          if (editingRule && rowId && editingRule.id === rowId) {
            const draft = editingRule;
            return (
              <div key={rowId} className="perm-rule-add">
                <input
                  className="search"
                  aria-label="Rule action"
                  value={draft.action}
                  onChange={(e) => setEditingRule({ ...draft, action: e.target.value })}
                />
                <input
                  className="search"
                  aria-label="Rule resource"
                  value={draft.resource}
                  onChange={(e) => setEditingRule({ ...draft, resource: e.target.value })}
                />
                <button
                  type="button"
                  className="chip primary"
                  disabled={savingRule || draft.action.trim().length === 0}
                  onClick={() => void saveRule(draft)}
                >
                  save
                </button>
                <button
                  type="button"
                  className="chip"
                  disabled={savingRule}
                  onClick={() => setEditingRule(undefined)}
                >
                  cancel
                </button>
              </div>
            );
          }
          return (
            <div key={rowId ?? i} className="session-row">
              <code className="perm-res" style={{ flex: 1 }}>
                [{r.effect ?? "allow"}] {r.action ?? "*"}: {r.resource ?? "*"}
              </code>
              <button
                type="button"
                className="chip"
                title={rowId ? "Edit this rule" : "Cannot edit (no id)"}
                disabled={!rowId || savingRule}
                onClick={() => {
                  if (rowId) {
                    setEditingRule({
                      id: rowId,
                      action: r.action ?? "",
                      resource: r.resource ?? "",
                    });
                  }
                }}
              >
                edit
              </button>
              <button
                type="button"
                className="rowdel"
                title={r.id ? "Remove rule" : "Cannot remove (no id)"}
                disabled={!r.id}
                onClick={() => void remove(r.id)}
              >
                ×
              </button>
            </div>
          );
        })
      )}
    </Drawer>
  );
}
