import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { rpc } from "../lib/rpc";
import {
  addableIntegrations,
  commandMethods,
  connectedProviders,
  connectionLabels,
  defaultFormAnswers,
  externalMethods,
  integrationFor,
  mcpSummary,
  methodTypes,
  searchAddable,
  splitByLocality,
  visibleFormFields,
  type WireCommandMethod,
  type WireExternalMethod,
  type WireIntegration,
  type WireMcpServer,
  type WireProvider,
  type WireWebsearch,
} from "../lib/providersView";
import {
  attentionLine,
  modelsLine,
  nextTab,
  providerRowStatus,
  routeAfterReload,
  showConnection,
  type ProviderRoute,
  type ProviderTab,
  type RowStatus,
} from "../lib/providersNav";
import { Drawer } from "./Drawer";
import { SkeletonRows } from "./Loading";

/** One per-model settings draft, string-shaped for the form controls. */
interface ModelSettingsDraft {
  compaction?: string;
  encoding?: string;
  reasoning?: string;
  reasoningToggle?: string;
  reasoningEffort?: string;
  reasoningBudgetMin?: string;
  reasoningBudgetMax?: string;
  temperature?: string;
  tools?: string;
}

interface Props {
  onClose(): void;
  refreshTick?: number;
  /** Jump to the MCP drawer from the MCP summary row. */
  onOpenMcp?(): void;
}

/** Top-level surfaces: four kinds of thing, never mixed in one list. */
const TABS: Array<{ id: ProviderTab; label: string }> = [
  { id: "providers", label: "Providers" },
  { id: "mcp", label: "MCP" },
  { id: "plugins", label: "Plugins" },
  { id: "web", label: "Web" },
];

/**
 * Providers & accounts.
 *
 * Default view = the handful of genuinely configured providers, joined with
 * their accounts and model counts. The ~200-row models.dev catalog, MCP
 * servers and web-search providers are kept out of it; unconfigured providers
 * only appear through the search box.
 */
export function ProvidersDrawer({ onClose, refreshTick = 0, onOpenMcp }: Props) {
  const [integrations, setIntegrations] = useState<WireIntegration[]>([]);
  const [providers, setProviders] = useState<WireProvider[]>([]);
  const [mcpServers, setMcpServers] = useState<WireMcpServer[]>([]);
  const [websearch, setWebsearch] = useState<WireWebsearch[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  /**
   * The drawer is ONE narrow column, so each view answers one question: the tab
   * says which surface, `route` says how deep inside the providers list you are.
   * Push, never a stack: back always returns to the list (see `providersNav`).
   */
  const [tab, setTab] = useState<ProviderTab>("providers");
  const [route, setRoute] = useState<ProviderRoute>({ kind: "list" });
  /**
   * Settings disclosure in the detail view; collapsed by default.
   */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Header overflow menu (user config vs project config). */
  const [configMenuOpen, setConfigMenuOpen] = useState(false);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | undefined>(undefined);
  /** Credential id being renamed, with its draft label. */
  const [renaming, setRenaming] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState("");
  /** Integration id whose "add account" row is open, with its drafts. */
  const [addingAccount, setAddingAccount] = useState<string | undefined>(undefined);
  const [accountLabel, setAccountLabel] = useState("");
  const [accountKey, setAccountKey] = useState("");
  const [plugins, setPlugins] = useState<Array<Record<string, unknown>>>([]);
  const [checkingPlugins, setCheckingPlugins] = useState(false);
  const [waiting, setWaiting] = useState<string | undefined>(undefined);
  /**
   * Integration id -> its stored credentials, in the server's order. Only the
   * connected integrations that actually have credentials are fetched, so the
   * drawer does not fire one call per row out of the ~200 the catalog reports.
   * The wire carries no `active` flag: index 0 is the account in use, because
   * the server orders by active/time and `activate` reorders the list.
   */
  const [accounts, setAccounts] = useState<
    Record<string, Array<{ id: string; label: string; active?: boolean }>>
  >({});
  /** External connection form currently open (2.0.25+), with its answers. */
  const [externalForm, setExternalForm] = useState<
    { integrationID: string; method: WireExternalMethod } | undefined
  >(undefined);
  const [formAnswers, setFormAnswers] = useState<Record<string, unknown>>({});
  const [formBusy, setFormBusy] = useState(false);
  /** Provider id whose settings editor is open, with the drafts and models. */
  const [settingsFor, setSettingsFor] = useState<string | undefined>(undefined);
  /** Monotonic request id: a slow answer for an older provider is ignored. */
  const settingsRequestRef = useRef(0);
  /** One automatic retry for a transient settings load failure, per provider. */
  const settingsRetryForRef = useRef<string | undefined>(undefined);
  const settingsRetryCountRef = useRef(0);
  /**
   * Provider whose settings/models actually loaded. `settingsFor` is the
   * request; this is the answer, so a pushed models view can never render the
   * previous provider's models (and save them into the wrong provider).
   */
  const [settingsOwner, setSettingsOwner] = useState<string | undefined>(undefined);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsPath, setSettingsPath] = useState<string | undefined>(undefined);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [settingsDraft, setSettingsDraft] = useState<Record<string, string>>({});
  const [settingsModels, setSettingsModels] = useState<
    Array<{ id: string; name: string; enabled: boolean; capabilities?: Record<string, unknown> }>
  >([]);
  const [modelDrafts, setModelDrafts] = useState<Record<string, ModelSettingsDraft>>({});

  const connected = useMemo(() => connectedProviders(providers), [providers]);
  const { local, remote } = useMemo(() => splitByLocality(connected), [connected]);
  const addable = useMemo(
    () => addableIntegrations(integrations, providers, mcpServers, websearch),
    [integrations, providers, mcpServers, websearch],
  );
  const hits = useMemo(() => searchAddable(addable, query), [addable, query]);
  const summary = useMemo(() => mcpSummary(mcpServers), [mcpServers]);

  /** Re-read providers, integrations and the MCP/web-search side lists. */
  const reload = async (): Promise<void> => {
    const res = await rpc.call<{ integrations: WireIntegration[]; providers: WireProvider[] }>(
      "providers.list",
    );
    const found = res.providers ?? [];
    const nextIntegrations = res.integrations ?? [];
    // Accounts first: the list's own status ("needs key" vs "2 accounts") is
    // wrong for one round trip if the rows render before their credentials.
    await loadAccounts(nextIntegrations);
    setIntegrations(nextIntegrations);
    setProviders(found);
    // Every mutation reloads; without this a rename would drop you back on the
    // list, and a provider deleted elsewhere would leave an empty detail open.
    setRoute((r) => routeAfterReload(r, found));
    rpc
      .call<{ data: WireMcpServer[] }>("mcp.list")
      .then((r) => setMcpServers(r.data ?? []))
      .catch(() => setMcpServers([]));
  };

  // Reload on mount and whenever the event router bumps refreshTick.
  useEffect(() => {
    void (async () => {
      try {
        await reload();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      rpc
        .call<Array<Record<string, unknown>>>("plugins.list")
        .then(setPlugins)
        .catch(() => undefined);
      rpc
        .call<WireWebsearch[]>("websearch.providers")
        .then((rows) => setWebsearch(rows ?? []))
        .catch(() => undefined);
    })();
  }, [refreshTick]);

  // Entering a provider loads its settings and model list, so the Models line
  // shows a real "12 of 28 enabled" instead of the provider's raw count.
  useEffect(() => {
    if (tab !== "providers") return;
    if (route.kind !== "provider" && route.kind !== "models") return;
    if (settingsFor === route.id) return;
    // After a failed load the error is shown; retrying again immediately would
    // loop forever. Navigating away and back clears the error and retries.
    if (error) return;
    void openSettings(route.id).catch(() => undefined);
    // openSettings is stable for this render pass; re-running on its identity
    // would refetch on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, route, settingsFor, error]);

  // A validation error belongs to the view that raised it; navigating away must
  // not carry the previous screen's complaint onto the next one.
  useEffect(() => {
    setError(undefined);
  }, [tab, route]);

  /**
   * Switch which stored key an integration uses. The server reorders its
   * `connections` list on activate, so re-read rather than trusting the
   * optimistic local move.
   */
  const switchAccount = async (integrationID: string, credentialID: string): Promise<void> => {
    setBusyId(integrationID);
    setError(undefined);
    try {
      await rpc.call("credentials.activate", { credentialID });
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /** Rename a stored credential. Needs a real `cred_...` id, not an integration id. */
  const renameCredential = async (credentialID: string, label: string): Promise<void> => {
    const clean = label.trim();
    if (clean.length === 0) return;
    setBusyId(credentialID);
    setError(undefined);
    try {
      await rpc.call("credentials.update", { credentialID, label: clean });
      setRenaming(undefined);
      setRenameDraft("");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /** Delete one stored credential by its credential id. */
  const removeCredential = async (credentialID: string): Promise<void> => {
    setBusyId(credentialID);
    setError(undefined);
    try {
      await rpc.call("credentials.remove", { credentialID });
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /** Add a named key credential to an integration (2.0.20+ `credential.create`). */
  const addAccount = async (integrationID: string): Promise<void> => {
    const key = accountKey.trim();
    if (key.length === 0) return;
    setBusyId(integrationID);
    setError(undefined);
    try {
      await rpc.call("credentials.create", {
        integrationID,
        label: accountLabel.trim(),
        key,
        activate: true,
      });
      setAddingAccount(undefined);
      setAccountLabel("");
      setAccountKey("");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /** Open the opencode config document: the authoring surface for providers. */ const openConfig =
    async (scope: "global" | "project"): Promise<void> => {
      try {
        await rpc.call("config.open", { scope });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };

  /** Load credential ids+labels for the integrations that have connections. */ const loadAccounts =
    async (rows: WireIntegration[]): Promise<void> => {
      const withLinks = rows.filter((r) => (r.connections?.length ?? 0) > 0);
      const results = await Promise.all(
        withLinks.map(async (r) => {
          try {
            return [
              r.id,
              await rpc.call<Array<{ id: string; label: string }>>("credentials.list", {
                integrationID: r.id,
              }),
            ] as const;
          } catch {
            // Best effort: a missing list must not blank the whole drawer.
            return [r.id, [] as Array<{ id: string; label: string }>] as const;
          }
        }),
      );
      setAccounts(Object.fromEntries(results));
    };

  /** Fresh plugin list with `outdated` flags from the server. */
  const checkPlugins = async (): Promise<void> => {
    setCheckingPlugins(true);
    try {
      const rows = await rpc.call<Array<Record<string, unknown>>>("plugins.check");
      setPlugins(rows);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCheckingPlugins(false);
    }
  };

  /** Install the named plugin updates, then re-check so the badges clear. */
  const updatePlugins = async (targets: string[]): Promise<void> => {
    if (targets.length === 0) return;
    try {
      await rpc.call("plugins.update", { targets });
      await checkPlugins();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Watch an OAuth attempt until it settles (the attempt owns its expiry). */
  const watchOAuthAttempt = async (
    integrationID: string,
    attemptID: string,
  ): Promise<{ status: string; message?: string }> => {
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await rpc.call<{
          status?: string;
          message?: string;
          time?: { expires?: number };
        }>("integration.oauthStatus", { integrationID, attemptID });
        const status = res?.status ?? "pending";
        if (status !== "pending") return { status, message: res?.message };
        if (typeof res?.time?.expires === "number" && Date.now() > res.time.expires) {
          return { status: "expired", message: "The sign-in attempt expired. Try again." };
        }
      } catch {
        // A status read that fails is not the end of the attempt; keep watching.
      }
    }
    return { status: "expired", message: "Gave up waiting for the sign-in to finish." };
  };

  /** In-app connect: an entered key, OAuth in the browser, or the CLI handoff. */
  const connect = async (it: WireIntegration): Promise<void> => {
    if (busyId) return;
    const types = methodTypes(it);
    setBusyId(it.id);
    setError(undefined);
    try {
      const keyDraft = keyDrafts[it.id];
      if (types.includes("key") && keyDraft && keyDraft.trim().length > 0) {
        await rpc.call("integration.connectKey", {
          integrationID: it.id,
          key: keyDraft.trim(),
        });
        setKeyDrafts((d) => ({ ...d, [it.id]: "" }));
        return;
      }
      if (types.includes("oauth")) {
        const attempt = await rpc.call<{ url?: string; attemptID?: string }>(
          "integration.oauthConnect",
          { integrationID: it.id },
        );
        if (attempt.url) await rpc.call("url.open", { url: attempt.url });
        if (attempt.attemptID) {
          setWaiting(it.id);
          const outcome = await watchOAuthAttempt(it.id, attempt.attemptID);
          setWaiting(undefined);
          if (outcome.status === "complete") {
            await reload();
          } else if (outcome.message) {
            setError(outcome.message);
          }
        }
        return;
      }
      // An external-only integration has no key box and no browser flow, so the
      // one button opens the server's own form rather than a CLI handoff.
      const external = externalMethods(it);
      const firstExternal = external[0];
      if (firstExternal && !types.includes("key")) {
        openExternalForm(it.id, firstExternal);
        return;
      }
      await rpc.call("providers.authCli", { name: it.name });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /** Open a server-declared external connection form with its defaults. */
  const openExternalForm = (integrationID: string, method: WireExternalMethod): void => {
    setExternalForm({ integrationID, method });
    setFormAnswers(defaultFormAnswers(method.form));
    setError(undefined);
  };

  /** Send the collected external-connection answers back to the server. */
  const submitExternalForm = async (): Promise<void> => {
    if (!externalForm || formBusy) return;
    const missing = visibleFormFields(externalForm.method.form, formAnswers)
      .filter((f) => f.required === true && f.type !== "boolean" && f.type !== "external")
      .filter((f) => {
        const value = formAnswers[f.key];
        if (Array.isArray(value)) return value.length === 0;
        return (
          value === undefined ||
          value === null ||
          (typeof value === "string" && value.trim() === "")
        );
      });
    if (missing.length > 0) {
      setError(`required: ${missing.map((f) => f.title ?? f.key).join(", ")}`);
      return;
    }
    setFormBusy(true);
    setError(undefined);
    try {
      await rpc.call("integration.connectExternal", {
        integrationID: externalForm.integrationID,
        methodID: externalForm.method.id,
        answer: formAnswers,
      });
      setExternalForm(undefined);
      setFormAnswers({});
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFormBusy(false);
    }
  };

  /**
   * A `command`-type connection (2.2.3's Claude Agent). The host opens the
   * daemon's attempt, runs the provider's own login line in a VS Code terminal
   * and polls, so this only reports the outcome: `pending` is normal for a login
   * that needs a browser, and reads as "still waiting" rather than an error.
   */
  const runCommandConnect = async (
    integrationID: string,
    method: WireCommandMethod,
  ): Promise<void> => {
    setBusyId(integrationID);
    setError(undefined);
    try {
      const res = await rpc.call<{ status?: string; message?: string }>(
        "providers.connectCommand",
        {
          integrationID,
          methodID: method.id,
          ...(method.command.length > 0 ? { command: method.command } : {}),
        },
      );
      if (res?.status === "failed" || res?.status === "expired") {
        setError(res.message ?? `the provider reported "${res.status}"`);
      }
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(undefined);
    }
  };

  /**
   * Load one provider's runtime settings and models into the editor drafts.
   * Timeouts become text (`""` unset, `"off"` for `false`); the three enums
   * become select values (`""` leaves them alone, `"clear"` removes the key).
   */
  const openSettings = async (providerID: string): Promise<void> => {
    const seq = ++settingsRequestRef.current;
    if (settingsRetryForRef.current !== providerID) {
      settingsRetryForRef.current = providerID;
      settingsRetryCountRef.current = 0;
    }
    // Always load, never toggle: routes drive this now, and a toggle here would
    // make a retry after a failure impossible. Clear first so nothing from a
    // previously opened provider can be shown (or saved) under this one.
    setSettingsFor(providerID);
    setSettingsOwner(undefined);
    setSettingsPath(undefined);
    setSettingsQuery("");
    setSettingsModels([]);
    setModelDrafts({});
    setSettingsDraft({});
    setError(undefined);
    try {
      const res = await rpc.call<{
        settings: Record<string, unknown>;
        models: Array<{
          id: string;
          name: string;
          settings: Record<string, unknown>;
          enabled: boolean;
          capabilities?: Record<string, unknown>;
        }>;
        discovery?: { format?: unknown; path?: unknown };
      }>("providers.settings", { providerID });
      if (seq !== settingsRequestRef.current) return;
      const s = res.settings ?? {};
      const draft: Record<string, string> = {};
      for (const key of ["timeout", "headerTimeout", "chunkTimeout"]) {
        const value = s[key];
        draft[key] = value === false ? "off" : typeof value === "number" ? String(value) : "";
      }
      const compaction = s.compaction as { type?: unknown } | undefined;
      draft.compaction = typeof compaction?.type === "string" ? compaction.type : "";
      draft.transport = typeof s.transport === "string" ? s.transport : "";
      draft.encoding = typeof s.encoding === "string" ? s.encoding : "";
      // 2.2.0/2.2.6 vocabulary: prompt-cache lifetime and warming. The TTL is a
      // duration string (`5m`); warming is boolean or `{ interval, duration }`,
      // so the select shows the three shapes this editor writes.
      const cache = s.cache as { ttl?: unknown } | undefined;
      draft["cache.ttl"] = typeof cache?.ttl === "string" ? cache.ttl : "";
      const warming = s.warming as unknown;
      draft.warming =
        warming === true
          ? "on"
          : warming === false
            ? "off"
            : warming &&
                typeof warming === "object" &&
                (warming as { interval?: unknown }).interval === "auto"
              ? "auto"
              : warming && typeof warming === "object"
                ? "on"
                : "";
      draft["discovery.format"] =
        typeof res.discovery?.format === "string" ? res.discovery.format : "";
      draft["discovery.path"] = typeof res.discovery?.path === "string" ? res.discovery.path : "";
      setSettingsDraft(draft);
      // Keep every model, enabled or not: the detail's line reports "12 of 28
      // enabled", and filtering here made it always read "12 of 12".
      const models = res.models ?? [];
      setSettingsModels(
        models.map((m) => ({
          id: m.id,
          name: m.name,
          enabled: m.enabled,
          ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        })),
      );
      const drafts: Record<string, ModelSettingsDraft> = {};
      for (const m of models) {
        const compactionKind = (m.settings.compaction as { type?: unknown } | undefined)?.type;
        const caps = m.capabilities ?? {};
        const reasoning =
          caps.reasoning && typeof caps.reasoning === "object" && !Array.isArray(caps.reasoning)
            ? (caps.reasoning as Record<string, unknown>)
            : undefined;
        const budget =
          reasoning?.budget &&
          typeof reasoning.budget === "object" &&
          !Array.isArray(reasoning.budget)
            ? (reasoning.budget as Record<string, unknown>)
            : undefined;
        drafts[m.id] = {
          compaction: typeof compactionKind === "string" ? compactionKind : "",
          encoding: typeof m.settings.encoding === "string" ? m.settings.encoding : "",
          reasoning:
            reasoning?.supported === true ? "on" : reasoning?.supported === false ? "off" : "",
          reasoningToggle:
            reasoning?.toggle === true ? "on" : reasoning?.toggle === false ? "off" : "",
          reasoningEffort: Array.isArray(reasoning?.effort)
            ? reasoning.effort.filter((v): v is string => typeof v === "string").join(", ")
            : "",
          reasoningBudgetMin: typeof budget?.min === "number" ? String(budget.min) : "",
          reasoningBudgetMax: typeof budget?.max === "number" ? String(budget.max) : "",
          temperature:
            typeof caps.temperature === "boolean" ? (caps.temperature ? "on" : "off") : "",
          tools: typeof caps.tools === "boolean" ? (caps.tools ? "on" : "off") : "",
        };
      }
      setModelDrafts(drafts);
      setSettingsOwner(providerID);
      settingsRetryCountRef.current = 0;
    } catch (e) {
      if (seq !== settingsRequestRef.current) return;
      setSettingsOwner(undefined);
      setError(e instanceof Error ? e.message : String(e));
      if (settingsRetryCountRef.current < 1) {
        settingsRetryCountRef.current += 1;
        void openSettings(providerID);
        return;
      }
      // Two failures: stop owning the form so the gear cannot open an empty
      // editor with a live Save, and hide the skeleton (the error is shown).
      setSettingsFor(undefined);
    }
  };

  /** Merge the drafts into the global config and reload the daemon. */
  const saveSettings = async (providerID: string): Promise<void> => {
    if (settingsBusy) return;
    const settings: Record<string, unknown> = {};
    for (const key of ["timeout", "headerTimeout", "chunkTimeout"]) {
      const raw = (settingsDraft[key] ?? "").trim();
      if (raw === "") continue;
      if (/^(off|false|disable|disabled)$/i.test(raw)) {
        settings[key] = false;
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        setError(`${key} must be a number of milliseconds, or "off"`);
        return;
      }
      settings[key] = value;
    }
    for (const key of ["compaction", "transport", "encoding"]) {
      const raw = settingsDraft[key] ?? "";
      if (raw === "") continue;
      settings[key] = raw === "clear" ? null : raw;
    }
    const ttl = (settingsDraft["cache.ttl"] ?? "").trim();
    if (ttl !== "") settings.cache = ttl === "clear" ? null : { ttl };
    const warming = settingsDraft.warming ?? "";
    if (warming === "clear") settings.warming = null;
    else if (warming === "on") settings.warming = true;
    else if (warming === "off") settings.warming = false;
    else if (warming === "auto") settings.warming = { interval: "auto" };
    const discoveryFormat = settingsDraft["discovery.format"] ?? "";
    let discovery: unknown;
    if (discoveryFormat === "clear") discovery = null;
    else if (discoveryFormat) {
      const path = (settingsDraft["discovery.path"] ?? "").trim();
      discovery = { format: discoveryFormat, ...(path ? { path } : {}) };
    }
    const models: Record<string, unknown> = {};
    for (const [modelID, draft] of Object.entries(modelDrafts)) {
      const patch: Record<string, unknown> = {};
      if (draft.compaction)
        patch.compaction = draft.compaction === "clear" ? null : draft.compaction;
      if (draft.encoding) patch.encoding = draft.encoding === "clear" ? null : draft.encoding;
      const caps: Record<string, unknown> = {};
      if (draft.reasoning === "clear") caps.reasoning = null;
      else if (draft.reasoning === "off") caps.reasoning = { supported: false };
      else if (draft.reasoning === "on") {
        const reasoning: Record<string, unknown> = { supported: true };
        if (draft.reasoningToggle) {
          reasoning.toggle =
            draft.reasoningToggle === "clear" ? null : draft.reasoningToggle === "on";
        }
        const effort = (draft.reasoningEffort ?? "").trim();
        if (effort) {
          if (effort.toLowerCase() === "clear") {
            reasoning.effort = null;
          } else {
            const levels = effort
              .split(",")
              .map((level) => level.trim())
              .filter((level) => level.length > 0);
            if (levels.length === 0) {
              setError("reasoning effort must name at least one level, such as low, high");
              return;
            }
            reasoning.effort = levels;
          }
        }
        const budget: Record<string, unknown> = {};
        for (const [key, raw] of [
          ["min", draft.reasoningBudgetMin],
          ["max", draft.reasoningBudgetMax],
        ] as const) {
          const text = (raw ?? "").trim();
          if (!text) continue;
          if (text.toLowerCase() === "clear") {
            budget[key] = null;
            continue;
          }
          const value = Number(text);
          if (!Number.isInteger(value) || value < 0) {
            setError(`reasoning budget ${key} must be a non-negative whole number, or clear`);
            return;
          }
          budget[key] = value;
        }
        if (Object.keys(budget).length > 0) reasoning.budget = budget;
        caps.reasoning = reasoning;
      }
      if (draft.temperature) {
        caps.temperature = draft.temperature === "clear" ? null : draft.temperature === "on";
      }
      if (draft.tools) {
        caps.tools = draft.tools === "clear" ? null : draft.tools === "on";
      }
      if (Object.keys(caps).length > 0) patch.capabilities = caps;
      if (Object.keys(patch).length === 0) continue;
      const prefix = `${providerID}/`;
      models[modelID.startsWith(prefix) ? modelID.slice(prefix.length) : modelID] = patch;
    }
    setSettingsBusy(true);
    setError(undefined);
    try {
      const res = await rpc.call<{ path: string; reloaded: boolean }>("providers.saveSettings", {
        providerID,
        settings,
        models,
        ...(discovery !== undefined ? { discovery } : {}),
      });
      setSettingsPath(res.path);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSettingsBusy(false);
    }
  };

  /** One provider settings field row (label + control). */
  const settingsField = (label: string, control: ReactNode, hint?: string) => (
    <label className="settings-field" title={hint}>
      <span className="settings-label">{label}</span>
      {control}
    </label>
  );

  /** The external-connection form the server declared for one method. */
  const renderExternalForm = (integrationID: string) => {
    if (!externalForm || externalForm.integrationID !== integrationID) return null;
    const fields = visibleFormFields(externalForm.method.form, formAnswers);
    return (
      <div className="account-add external-form">
        <div className="settings-title">{externalForm.method.label}</div>
        {fields.length === 0 && <div className="drawer-empty">This method needs no input.</div>}
        {fields.map((f) => {
          const value = formAnswers[f.key];
          if (f.type === "boolean") {
            return (
              <label key={f.key} className="settings-field" title={f.description}>
                <input
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => setFormAnswers((a) => ({ ...a, [f.key]: e.target.checked }))}
                />
                <span className="settings-label">{f.title ?? f.key}</span>
              </label>
            );
          }
          if (f.type === "multiselect") {
            const selected = Array.isArray(value) ? (value as string[]) : [];
            return (
              <div key={f.key} className="settings-field" title={f.description}>
                <span className="settings-label">{f.title ?? f.key}</span>
                <span className="external-options">
                  {(f.options ?? []).map((o) => (
                    <label key={o.value} title={o.description}>
                      <input
                        type="checkbox"
                        checked={selected.includes(o.value)}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...selected, o.value]
                            : selected.filter((v) => v !== o.value);
                          setFormAnswers((a) => ({ ...a, [f.key]: next }));
                        }}
                      />
                      {o.label}
                    </label>
                  ))}
                </span>
              </div>
            );
          }
          if (f.type === "external") {
            return (
              <div key={f.key} className="settings-field" title={f.description}>
                <span className="settings-label">{f.title ?? f.key}</span>
                {f.url && (
                  <button
                    type="button"
                    className="chip"
                    onClick={() => void rpc.call("url.open", { url: f.url }).catch(() => undefined)}
                  >
                    open
                  </button>
                )}
              </div>
            );
          }
          if (f.options && f.options.length > 0 && f.custom !== true) {
            return (
              <label key={f.key} className="settings-field" title={f.description}>
                <span className="settings-label">{f.title ?? f.key}</span>
                <select
                  className="search"
                  value={typeof value === "string" ? value : ""}
                  onChange={(e) => setFormAnswers((a) => ({ ...a, [f.key]: e.target.value }))}
                >
                  <option value="">choose…</option>
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value} title={o.description}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            );
          }
          const listID = f.options && f.options.length > 0 ? `form-${f.key}-options` : undefined;
          const numeric = f.type === "number" || f.type === "integer";
          return (
            <label key={f.key} className="settings-field" title={f.description}>
              <span className="settings-label">{f.title ?? f.key}</span>
              <input
                className="search"
                type={numeric ? "number" : "text"}
                list={listID}
                placeholder={f.placeholder ?? (f.required ? "required" : "optional")}
                value={typeof value === "string" || typeof value === "number" ? String(value) : ""}
                onChange={(e) =>
                  setFormAnswers((a) => ({
                    ...a,
                    [f.key]:
                      numeric && e.target.value !== "" ? Number(e.target.value) : e.target.value,
                  }))
                }
              />
              {listID && (
                <datalist id={listID}>
                  {(f.options ?? []).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </datalist>
              )}
            </label>
          );
        })}
        <div className="settings-actions">
          <button
            type="button"
            className="chip primary"
            disabled={formBusy}
            onClick={() => void submitExternalForm()}
          >
            {formBusy ? "connecting…" : "connect"}
          </button>
          <button
            type="button"
            className="chip"
            disabled={formBusy}
            onClick={() => {
              setExternalForm(undefined);
              setFormAnswers({});
            }}
          >
            cancel
          </button>
        </div>
      </div>
    );
  };

  /** The provider/model settings editor block. */
  /** Per-model compaction, encoding and capability overrides, shared by the models view. */
  const renderModelOverrides = () => {
    const modelSelect = (
      modelID: string,
      field: keyof ModelSettingsDraft,
      options: Array<{ value: string; label: string }>,
      current: string,
    ) => (
      <select
        className="search"
        aria-label={`${field} for model`}
        value={current}
        onChange={(e) =>
          setModelDrafts((d) => ({
            ...d,
            [modelID]: { ...(d[modelID] ?? {}), [field]: e.target.value },
          }))
        }
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
    const modelText = (modelID: string, field: keyof ModelSettingsDraft, placeholder: string) => (
      <input
        className="search"
        aria-label={`${field} for model`}
        placeholder={placeholder}
        value={modelDrafts[modelID]?.[field] ?? ""}
        onChange={(e) =>
          setModelDrafts((d) => ({
            ...d,
            [modelID]: { ...(d[modelID] ?? {}), [field]: e.target.value },
          }))
        }
      />
    );
    const q = settingsQuery.trim().toLowerCase();
    const modelHits = q
      ? settingsModels.filter(
          (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
        )
      : settingsModels.filter((m) => {
          const draft = modelDrafts[m.id];
          return (
            draft !== undefined &&
            Object.values(draft).some((value) => typeof value === "string" && value.length > 0)
          );
        });
    return (
      <div className="settings-models">
        <input
          className="search"
          placeholder="Filter models…"
          value={settingsQuery}
          onChange={(e) => setSettingsQuery(e.target.value)}
        />
        {modelHits.length === 0 && (
          <div className="drawer-empty">
            {q ? "No models match." : "No per-model overrides yet. Search to add one."}
          </div>
        )}
        {modelHits.slice(0, 40).map((m) => {
          const draft = modelDrafts[m.id] ?? {};
          return (
            <div key={m.id} className="settings-model-row">
              <span className="model-name" title={m.id}>
                {m.name}
              </span>
              {modelSelect(
                m.id,
                "compaction",
                [
                  { value: "", label: "compaction: unchanged" },
                  { value: "summary", label: "compaction: summary" },
                  { value: "native", label: "compaction: native" },
                  { value: "clear", label: "compaction: clear" },
                ],
                draft.compaction ?? "",
              )}
              {modelSelect(
                m.id,
                "encoding",
                [
                  { value: "", label: "encoding: unchanged" },
                  { value: "zstd", label: "encoding: zstd" },
                  { value: "gzip", label: "encoding: gzip" },
                  { value: "none", label: "encoding: none" },
                  { value: "clear", label: "encoding: clear" },
                ],
                draft.encoding ?? "",
              )}
              {modelSelect(
                m.id,
                "reasoning",
                [
                  { value: "", label: "reasoning: unchanged" },
                  { value: "on", label: "reasoning: supported" },
                  { value: "off", label: "reasoning: unsupported" },
                  { value: "clear", label: "reasoning: clear" },
                ],
                draft.reasoning ?? "",
              )}
              {modelSelect(
                m.id,
                "temperature",
                [
                  { value: "", label: "temperature: unchanged" },
                  { value: "on", label: "temperature: supported" },
                  { value: "off", label: "temperature: unsupported" },
                  { value: "clear", label: "temperature: clear" },
                ],
                draft.temperature ?? "",
              )}
              {modelSelect(
                m.id,
                "tools",
                [
                  { value: "", label: "tools: unchanged" },
                  { value: "on", label: "tools: supported" },
                  { value: "off", label: "tools: unsupported" },
                  { value: "clear", label: "tools: clear" },
                ],
                draft.tools ?? "",
              )}
              {draft.reasoning === "on" && (
                <div className="settings-model-caps">
                  {modelSelect(
                    m.id,
                    "reasoningToggle",
                    [
                      { value: "", label: "toggle: default" },
                      { value: "on", label: "toggle: on" },
                      { value: "off", label: "toggle: off" },
                      { value: "clear", label: "toggle: clear" },
                    ],
                    draft.reasoningToggle ?? "",
                  )}
                  {modelText(m.id, "reasoningEffort", "effort: low, high (or clear)")}
                  {modelText(m.id, "reasoningBudgetMin", "budget min (or clear)")}
                  {modelText(m.id, "reasoningBudgetMax", "budget max (or clear)")}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const renderSettings = (p: WireProvider) => {
    if (settingsFor !== p.id) return null;
    const select = (
      key: string,
      options: Array<{ value: string; label: string }>,
      current: string,
    ) => (
      <select
        className="search"
        value={current}
        onChange={(e) => setSettingsDraft((d) => ({ ...d, [key]: e.target.value }))}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
    return (
      <div className="provider-settings">
        <div className="settings-title">
          {p.name} settings
          {settingsPath && <span className="model-meta"> saved to {settingsPath}</span>}
        </div>
        <div className="settings-grid">
          {settingsField(
            "timeout",
            <input
              className="search"
              value={settingsDraft.timeout ?? ""}
              placeholder="ms, off, or blank"
              onChange={(e) => setSettingsDraft((d) => ({ ...d, timeout: e.target.value }))}
            />,
            "Whole-request bound in milliseconds. off disables it. Blank leaves it unchanged.",
          )}
          {settingsField(
            "headerTimeout",
            <input
              className="search"
              value={settingsDraft.headerTimeout ?? ""}
              placeholder="ms, off, or blank"
              onChange={(e) => setSettingsDraft((d) => ({ ...d, headerTimeout: e.target.value }))}
            />,
            "Response-header wait. Defaults to 5 minutes.",
          )}
          {settingsField(
            "chunkTimeout",
            <input
              className="search"
              value={settingsDraft.chunkTimeout ?? ""}
              placeholder="ms, off, or blank"
              onChange={(e) => setSettingsDraft((d) => ({ ...d, chunkTimeout: e.target.value }))}
            />,
            "Gap between streamed chunks. Defaults to 5 minutes (30 on WebSocket).",
          )}
          {settingsField(
            "compaction",
            select(
              "compaction",
              [
                { value: "", label: "leave unchanged" },
                { value: "summary", label: "summary" },
                { value: "native", label: "native" },
                { value: "clear", label: "clear" },
              ],
              settingsDraft.compaction ?? "",
            ),
            "Provider-level compaction kind; a model setting overrides it.",
          )}
          {settingsField(
            "transport",
            select(
              "transport",
              [
                { value: "", label: "leave unchanged" },
                { value: "http", label: "http" },
                { value: "websocket", label: "websocket" },
                { value: "clear", label: "clear" },
              ],
              settingsDraft.transport ?? "",
            ),
            "WebSocket transport reuses one connection per session where supported.",
          )}
          {settingsField(
            "encoding",
            select(
              "encoding",
              [
                { value: "", label: "leave unchanged" },
                { value: "zstd", label: "zstd" },
                { value: "gzip", label: "gzip" },
                { value: "none", label: "none" },
                { value: "clear", label: "clear" },
              ],
              settingsDraft.encoding ?? "",
            ),
            "Request-body compression. Only enable what the endpoint decodes.",
          )}
          {settingsField(
            "cache ttl",
            <input
              className="search"
              placeholder="5m, 30s, 2h (blank leaves it alone)"
              value={settingsDraft["cache.ttl"] ?? ""}
              onChange={(e) => setSettingsDraft((d) => ({ ...d, "cache.ttl": e.target.value }))}
            />,
            "How long a provider prompt cache stays valid. A longer TTL makes repeat turns cheaper.",
          )}
          {settingsField(
            "warming",
            select(
              "warming",
              [
                { value: "", label: "leave unchanged" },
                { value: "on", label: "on" },
                { value: "auto", label: "on, timed by cache ttl" },
                { value: "off", label: "off" },
                { value: "clear", label: "clear" },
              ],
              settingsDraft.warming ?? "",
            ),
            "Keep-alive requests so the provider cache survives idle time.",
          )}
          {settingsField(
            "model discovery",
            select(
              "discovery.format",
              [
                { value: "", label: "leave unchanged" },
                { value: "openai", label: "openai" },
                { value: "openrouter", label: "openrouter" },
                { value: "litellm", label: "litellm" },
                { value: "clear", label: "clear" },
              ],
              settingsDraft["discovery.format"] ?? "",
            ),
            "Discover this provider's models from its gateway (OpenCode 2.6.0+).",
          )}
          {settingsField(
            "discovery path",
            <input
              className="search"
              placeholder="/v1/models (optional)"
              disabled={
                !settingsDraft["discovery.format"] || settingsDraft["discovery.format"] === "clear"
              }
              value={settingsDraft["discovery.path"] ?? ""}
              onChange={(e) =>
                setSettingsDraft((d) => ({ ...d, "discovery.path": e.target.value }))
              }
            />,
            "Optional model-list path on the same host as the provider base URL.",
          )}
        </div>
        <div className="settings-actions">
          <button
            type="button"
            className="chip primary"
            disabled={settingsBusy}
            onClick={() => void saveSettings(p.id)}
          >
            {settingsBusy ? "saving…" : "save"}
          </button>
          <button
            type="button"
            className="chip"
            disabled={settingsBusy}
            onClick={() => setSettingsOpen(false)}
          >
            done
          </button>
        </div>
      </div>
    );
  };

  /** Status line for a list row, from its integration and stored accounts. */
  const rowStatusFor = (p: WireProvider): RowStatus => {
    const it = integrationFor(p, integrations);
    const labels = it ? connectionLabels(it) : [];
    const creds = it ? (accounts[it.id] ?? []) : [];
    const envOnly = labels.some((c) => c.kind === "env") && creds.length === 0;
    return providerRowStatus({
      methods: it ? methodTypes(it) : [],
      accounts: creds,
      envOnly,
      modelCount: p.modelCount ?? 0,
    });
  };

  /** One line in the list: status, name, auth kind, trailing state, chevron. */
  const renderListRow = (p: WireProvider) => {
    const status = rowStatusFor(p);
    const tone = status.tone === "warn" ? "warn" : status.tone === "off" ? "off" : "ok";
    return (
      <button
        key={p.id}
        type="button"
        className="prov-listrow"
        onClick={() => {
          setSettingsOpen(false);
          setRoute({ kind: "provider", id: p.id });
        }}
      >
        <span className={`dot ${tone}`} />
        <span className="prov-name" title={p.baseURL ? `${p.id} · ${p.baseURL}` : p.id}>
          {p.name}
        </span>
        <span className="prov-badge">{p.activation ?? "?"}</span>
        <span className="prov-status">{status.text}</span>
        <span className="prov-chev" aria-hidden="true">
          ›
        </span>
      </button>
    );
  };

  /** Head of a pushed view: back, title, optional trailing control. */
  const subHeader = (
    title: string,
    onBack: () => void,
    trailing?: ReactNode,
    backLabel = "Back to providers",
  ) => (
    <div className="prov-subhead">
      <button type="button" className="rowicon" aria-label={backLabel} autoFocus onClick={onBack}>
        ‹
      </button>
      <span className="model-name">{title}</span>
      {trailing}
    </div>
  );

  /** The providers tab: list, one provider, that provider's models, or add. */
  const renderProvidersRoute = () => {
    if (route.kind === "add") {
      return (
        <div className="prov-view">
          {subHeader("Add provider", () => setRoute({ kind: "list" }))}
          <input
            className="search"
            placeholder="Search providers to add…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          {hits.length === 0 && (
            <div className="drawer-empty">
              {query.trim()
                ? `No providers match “${query.trim()}”.`
                : "Type to search the provider catalog."}
            </div>
          )}
          {hits.map(renderAddRow)}
        </div>
      );
    }

    if (route.kind === "models") {
      const p = providers.find((x) => x.id === route.id);
      if (!p) return null;
      return (
        <div className="prov-view">
          {subHeader(
            `${p.name} models`,
            () => setRoute({ kind: "provider", id: p.id }),
            <button
              type="button"
              className="chip primary"
              disabled={settingsBusy || settingsOwner !== p.id}
              onClick={() => void saveSettings(p.id)}
            >
              {settingsBusy ? "saving…" : "save"}
            </button>,
            `Back to ${p.name}`,
          )}
          {settingsOwner !== p.id && !error && (
            <SkeletonRows rows={3} label="Loading this provider's models" />
          )}
          {settingsOwner === p.id && settingsPath && (
            <div className="prov-note">saved to {settingsPath}</div>
          )}
          {settingsOwner === p.id && renderModelOverrides()}
        </div>
      );
    }

    if (route.kind === "provider") {
      const p = providers.find((x) => x.id === route.id);
      return p ? renderProviderDetail(p) : null;
    }

    const rows = [...remote, ...local];
    const attention = attentionLine(rows.map((p) => ({ name: p.name, status: rowStatusFor(p) })));
    return (
      <div className="prov-view">
        {attention && <div className="prov-attention">{attention}</div>}
        {remote.map(renderListRow)}
        {local.length > 0 && remote.length > 0 && <div className="menu-section">local</div>}
        {local.map(renderListRow)}
        {connected.length === 0 && <div className="drawer-empty">No providers configured.</div>}
        <button type="button" className="chip prov-add" onClick={() => setRoute({ kind: "add" })}>
          ＋ Add provider
        </button>
      </div>
    );
  };

  /** One configured provider, on its own screen. */
  const renderProviderDetail = (p: WireProvider) => {
    const it = integrationFor(p, integrations);
    const labels = it ? connectionLabels(it) : [];
    const creds = it ? (accounts[it.id] ?? []) : [];
    // `labels` mixes env and credential connections while `creds` is
    // credentials only, so pair them by kind instead of by index: an env entry
    // in front used to shift every stored key onto the wrong label.
    let credIndex = 0;
    const accountRows = labels.map((c) => {
      // 2.0.21's `ConnectionStatus` is the authoritative "this needs attention"
      // signal; it is read from the field rather than inferred from an error.
      const status = {
        ...(c.needsAuth ? { needsAuth: true } : {}),
        ...(c.statusMessage ? { statusMessage: c.statusMessage } : {}),
        ...(c.statusUrl ? { statusUrl: c.statusUrl } : {}),
      };
      if (c.kind !== "credential") return { label: c.label, kind: "env" as const, ...status };
      const cred = creds[credIndex++];
      return {
        label: cred?.label ?? c.label,
        kind: "credential" as const,
        ...((cred?.id ?? c.id) ? { id: cred?.id ?? c.id } : {}),
        ...(cred?.active !== undefined ? { active: cred.active } : {}),
        ...status,
      };
    });
    // `active` is authoritative only when the daemon answered credential.list;
    // otherwise the server's ordering makes index 0 the account in use.
    const hasActiveFlag = creds.some((c) => c.active !== undefined);
    const credentialCount = labels.filter((c) => c.kind === "credential").length;
    const types = it ? methodTypes(it) : [];
    const status = rowStatusFor(p);
    const modelLine = modelsLine(
      settingsOwner === p.id ? settingsModels : undefined,
      p.modelCount ?? 0,
    );
    return (
      <div key={p.id} className="prov-view prov-detail">
        <div className="prov-detail-head">
          <button
            type="button"
            className="rowicon"
            aria-label="Back to providers"
            autoFocus
            onClick={() => setRoute({ kind: "list" })}
          >
            ‹
          </button>
          <span className="model-name" title={p.baseURL ? `${p.id} · ${p.baseURL}` : p.id}>
            {p.name}
          </span>
          <span className="prov-badge">{p.activation ?? "?"}</span>
          <span className="prov-status">{status.text}</span>
        </div>
        <button
          type="button"
          className="prov-models-line"
          onClick={() => setRoute({ kind: "models", id: p.id })}
        >
          <span>Models</span>
          <span className="prov-status">{modelLine} ›</span>
        </button>
        <div className="model-row prov-row">
          {accountRows.length > 0 && (
            <div className="account-choices">
              {accountRows.map((c, i) => {
                const isEnv = c.kind === "env";
                const isActive = isEnv ? false : c.active === true || (!hasActiveFlag && i === 0);
                // A stored key AND an env var for the same integration is the
                // case the server resolves silently; say so rather than hiding it.
                const conflict = isEnv && creds.length > 0;
                if (renaming && !isEnv && c.id === renaming) {
                  return (
                    <span key={`${c.label}-${i}`} className="account-rename">
                      <input
                        className="search"
                        value={renameDraft}
                        autoFocus
                        aria-label={`Rename ${c.label}`}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && c.id) void renameCredential(c.id, renameDraft);
                          if (e.key === "Escape") {
                            setRenaming(undefined);
                            setRenameDraft("");
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="chip primary"
                        onClick={() => c.id && void renameCredential(c.id, renameDraft)}
                      >
                        save
                      </button>
                      <button
                        type="button"
                        className="chip"
                        onClick={() => {
                          setRenaming(undefined);
                          setRenameDraft("");
                        }}
                      >
                        cancel
                      </button>
                    </span>
                  );
                }
                return (
                  <span key={`${c.label}-${i}`} className="account-choice-wrap">
                    {c.needsAuth && (
                      <button
                        type="button"
                        className="chip warn"
                        title={
                          c.statusMessage ??
                          "This account needs to be signed in again before it can be used"
                        }
                        disabled={!c.statusUrl}
                        onClick={() => {
                          if (c.statusUrl) {
                            void rpc.call("url.open", { url: c.statusUrl }).catch(() => undefined);
                          }
                        }}
                      >
                        ⚠ re-auth
                      </button>
                    )}
                    <button
                      type="button"
                      className={`account-choice ${isActive ? "active" : ""}`}
                      disabled={isEnv || isActive || busyId === (it?.id ?? p.id)}
                      title={
                        isEnv
                          ? `From environment: ${c.label}${conflict ? " (a stored key also exists)" : ""}`
                          : isActive
                            ? `${c.label} (in use)`
                            : `Switch to ${c.label}`
                      }
                      onClick={() => {
                        if (!isEnv && c.id && it && !isActive) {
                          void switchAccount(it.id, c.id).then(() =>
                            reload().catch(() => undefined),
                          );
                        }
                      }}
                    >
                      {c.label}
                      {conflict ? " · env+key" : ""}
                    </button>
                    {!isEnv && c.id && (
                      <>
                        <button
                          type="button"
                          className="rowicon"
                          disabled={busyId === c.id}
                          title="Rename this account"
                          onClick={() => {
                            setRenaming(c.id);
                            setRenameDraft(c.label);
                          }}
                        >
                          ✎
                        </button>
                        <button
                          type="button"
                          className="rowicon"
                          disabled={busyId === c.id}
                          title="Delete this account"
                          onClick={() => c.id && void removeCredential(c.id)}
                        >
                          ✕
                        </button>
                      </>
                    )}
                  </span>
                );
              })}
              {credentialCount > 0 && types.includes("key") && (
                <button
                  type="button"
                  className="rowicon"
                  title="Add another stored key"
                  aria-label="Add another stored key"
                  onClick={() => {
                    setAddingAccount(addingAccount === it?.id ? undefined : it?.id);
                    setAccountLabel("");
                    setAccountKey("");
                  }}
                >
                  ＋
                </button>
              )}
            </div>
          )}
          {it && showConnection({ accounts: credentialCount, methods: types }) && (
            <div className="prov-connect">
              {types.includes("key") && (
                <input
                  className="search"
                  placeholder="API key…"
                  type="password"
                  value={keyDrafts[it.id] ?? ""}
                  onChange={(e) => setKeyDrafts((d) => ({ ...d, [it.id]: e.target.value }))}
                />
              )}
              <button
                type="button"
                className="chip primary"
                disabled={busyId === it.id}
                title={
                  types.includes("key") && (keyDrafts[it.id] ?? "").trim().length > 0
                    ? "Connect with the entered API key"
                    : types.includes("oauth")
                      ? "Connect in browser (OAuth)"
                      : "Connect via CLI (opens a terminal)"
                }
                onClick={() => void connect(it).then(() => reload().catch(() => undefined))}
              >
                {busyId === it.id
                  ? "connecting…"
                  : types.includes("oauth") && !types.includes("key")
                    ? "Sign in"
                    : "Connect"}
              </button>
              {externalMethods(it).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="chip"
                  disabled={busyId === it.id}
                  title={`Connect using ${m.label}`}
                  onClick={() => openExternalForm(it.id, m)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="rowicon"
            title="Provider settings (timeouts, compaction, transport, encoding)"
            aria-label={`Settings for ${p.name}`}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            ⚙
          </button>
        </div>
        {it && renderExternalForm(it.id)}
        {settingsOpen && renderSettings(p)}
        {it && addingAccount === it.id && (
          <div className="account-add">
            <input
              className="search"
              placeholder="label (optional)"
              value={accountLabel}
              onChange={(e) => setAccountLabel(e.target.value)}
            />
            <input
              className="search"
              type="password"
              placeholder="API key…"
              value={accountKey}
              onChange={(e) => setAccountKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && it.id) void addAccount(it.id);
              }}
            />
            <button
              type="button"
              className="chip primary"
              disabled={busyId === it.id || accountKey.trim().length === 0}
              onClick={() => it.id && void addAccount(it.id)}
            >
              {busyId === it.id ? "adding…" : "add key"}
            </button>
            <button
              type="button"
              className="chip"
              onClick={() => {
                setAddingAccount(undefined);
                setAccountLabel("");
                setAccountKey("");
              }}
            >
              cancel
            </button>
          </div>
        )}
      </div>
    );
  };

  /** A catalog integration row: dot, name, method types, optional key, connect. */
  const renderAddRow = (it: WireIntegration) => {
    const types = methodTypes(it);
    const hasKeyMethod = types.includes("key");
    const external = externalMethods(it);
    return (
      <div key={it.id}>
        <div className="model-row">
          <span className="dot off" />
          <span className="model-name" title={it.id}>
            {it.name}
          </span>
          <span className="model-meta">
            {waiting === it.id ? "waiting for sign-in…" : types.join("/")}
          </span>
          {hasKeyMethod && (
            <input
              className="search"
              style={{ width: "90px", padding: "2px 4px" }}
              placeholder="API key…"
              type="password"
              value={keyDrafts[it.id] ?? ""}
              onChange={(e) => setKeyDrafts((d) => ({ ...d, [it.id]: e.target.value }))}
            />
          )}
          {external.map((m) => (
            <button
              key={m.id}
              type="button"
              className="chip"
              disabled={busyId === it.id}
              title={`Connect using ${m.label}`}
              onClick={() => openExternalForm(it.id, m)}
            >
              {m.label}
            </button>
          ))}
          {commandMethods(it).map((m) => (
            <button
              key={m.id}
              type="button"
              className="chip"
              disabled={busyId === it.id}
              title={
                m.command.length > 0
                  ? `Runs ${m.command.join(" ")} in a terminal, then waits for the provider`
                  : `Connect using ${m.label}`
              }
              onClick={() => void runCommandConnect(it.id, m)}
            >
              {busyId === it.id ? "waiting…" : m.label}
            </button>
          ))}
          <button
            type="button"
            className="rowicon"
            disabled={busyId === it.id}
            title={
              busyId === it.id
                ? "Connecting…"
                : hasKeyMethod && (keyDrafts[it.id] ?? "").trim().length > 0
                  ? "Connect with the entered API key"
                  : types.includes("oauth")
                    ? "Connect in browser (OAuth)"
                    : "Connect via CLI (opens a terminal)"
            }
            onClick={() => void connect(it).then(() => reload().catch(() => undefined))}
          >
            ⇱
          </button>
        </div>
        {renderExternalForm(it.id)}
      </div>
    );
  };

  /**
   * Switch top-level surface. The providers route resets on purpose: a provider
   * detail has no meaning in the MCP, plugins or web tab.
   */
  const selectTab = (id: ProviderTab): void => {
    setTab(id);
    setRoute({ kind: "list" });
    setConfigMenuOpen(false);
  };

  /** Arrow/Home/End on the tab list (WAI-ARIA tabs pattern, see `nextTab`). */
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, from: ProviderTab): void => {
    const to = nextTab(from, event.key);
    if (!to) return;
    event.preventDefault();
    selectTab(to);
    document.getElementById(`prov-tab-${to}`)?.focus();
  };

  return (
    <Drawer
      title="Providers & accounts"
      onClose={onClose}
      toolbar={
        <>
          <div className="prov-tabs" role="tablist" aria-label="Provider surfaces">
            {TABS.map((t) => (
              <button
                key={t.id}
                id={`prov-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={`prov-panel-${t.id}`}
                tabIndex={tab === t.id ? 0 : -1}
                className={`prov-tab ${tab === t.id ? "on" : ""}`}
                onClick={() => selectTab(t.id)}
                onKeyDown={(event) => onTabKeyDown(event, t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="rowicon"
            aria-label="Add provider"
            title="Add provider"
            onClick={() => {
              setTab("providers");
              setRoute({ kind: "add" });
            }}
          >
            ＋
          </button>
          <span className="prov-menu-wrap">
            <button
              type="button"
              className="rowicon"
              aria-label="Open a config file"
              aria-haspopup="menu"
              aria-expanded={configMenuOpen}
              title="Open the opencode config in an editor"
              onClick={() => setConfigMenuOpen((open) => !open)}
            >
              ⚙
            </button>
            {configMenuOpen && (
              <div className="prov-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setConfigMenuOpen(false);
                    void openConfig("global");
                  }}
                >
                  User config
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setConfigMenuOpen(false);
                    void openConfig("project");
                  }}
                >
                  Project config
                </button>
              </div>
            )}
          </span>
        </>
      }
    >
      {error && <div className="composer-error">{error}</div>}

      {/* One panel whose identity follows the selected tab: the tab list is
          `role="tablist"` with a single tab in the Tab order, so the arrows (and
          Home/End, see `nextTab`) are how a keyboard user reaches the rest. */}
      <div
        className="prov-panel"
        role="tabpanel"
        id={`prov-panel-${tab}`}
        aria-labelledby={`prov-tab-${tab}`}
      >
        {/* The route renders even with an error: a failed save must not unmount
            the form you were editing, or leave a red banner as the whole screen. */}
        {tab === "providers" && renderProvidersRoute()}

        {tab === "mcp" && mcpServers.length === 0 && (
          <div className="drawer-empty">No MCP servers configured.</div>
        )}

        {tab === "mcp" && mcpServers.length > 0 && (
          <>
            <div className="menu-section">mcp servers</div>
            <div className="model-row">
              <span className={`dot ${summary.connected > 0 ? "ok" : "off"}`} />
              <span className="model-name">MCP servers</span>
              <span className="model-meta">
                {summary.connected} connected
                {summary.needsAuth > 0 ? ` · ${summary.needsAuth} need sign-in` : ""}
              </span>
              {onOpenMcp && (
                <button type="button" className="chip" onClick={onOpenMcp}>
                  open
                </button>
              )}
            </div>
          </>
        )}

        {tab === "web" && websearch.length === 0 && (
          <div className="drawer-empty">No web-search providers.</div>
        )}

        {tab === "web" && websearch.length > 0 && (
          <>
            <div className="menu-section">web search</div>
            {websearch.map((w, i) => (
              <div key={i} className="model-row">
                <span className="model-name">{String(w.name ?? w.id ?? "provider")}</span>
                <span className="model-meta act">{w.enabled === false ? "off" : "ready"}</span>
              </div>
            ))}
          </>
        )}

        {tab === "plugins" && plugins.length === 0 && (
          <div className="drawer-empty">No plugins installed.</div>
        )}

        {tab === "plugins" && plugins.length > 0 && (
          <>
            <div className="menu-section">
              plugins
              <button
                type="button"
                className="chip drawer-section-action"
                disabled={checkingPlugins}
                title="Ask the server which plugins have a newer release"
                onClick={() => void checkPlugins()}
              >
                {checkingPlugins ? "checking…" : "check updates"}
              </button>
              <button
                type="button"
                className="chip drawer-section-action"
                title="Add, remove or configure plugins in the opencode config"
                onClick={() => void openConfig("global")}
              >
                edit config
              </button>
            </div>
            {plugins.map((pl, i) => {
              const source = (pl.source ?? {}) as {
                type?: string;
                target?: string;
                version?: string;
                outdated?: boolean;
                updating?: boolean;
                path?: string;
              };
              const id = typeof pl.id === "string" ? pl.id : undefined;
              const failed = (pl.state as { status?: string } | undefined)?.status === "failed";
              const label =
                source.type === "package"
                  ? (source.target ?? id ?? "plugin")
                  : source.type === "local"
                    ? (source.path ?? id ?? "local plugin")
                    : (id ?? "plugin");
              return (
                <div key={i} className="model-row">
                  <span className={`dot ${failed ? "err" : "ok"}`} />
                  <span className="model-name" title={label}>
                    {label}
                  </span>
                  <span className="model-meta">
                    {source.type === "package" && source.version
                      ? `v${source.version}`
                      : source.type}
                  </span>
                  {source.outdated && (
                    <button
                      type="button"
                      className="chip primary"
                      disabled={source.updating === true}
                      title="Install the newer release of this plugin"
                      onClick={() => void updatePlugins(id ? [id] : [])}
                    >
                      {source.updating ? "updating…" : "update"}
                    </button>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    </Drawer>
  );
}
