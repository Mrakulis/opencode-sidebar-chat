import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { formatArgv, parseArgv } from "../lib/mcpArgv";
import { Drawer } from "./Drawer";

type ServerStatus =
  | { status: "connected" }
  | { status: "pending" }
  | { status: "disabled" }
  | { status: "failed"; error: string }
  | { status: "needs_auth" };

interface McpServerRow {
  name: string;
  status: ServerStatus;
  integrationID?: string;
}

/** Per-server Code Mode routing (server default: true). */
type CodemodeMap = Record<string, boolean>;

interface Props {
  onClose(): void;
  refreshTick?: number;
  /** Active session, needed by the MCP app resource/tool routes. */
  sessionID?: string;
  directory?: string;
}

/**
 * Live MCP server management. Changes apply to the running service; they are
 * runtime-scoped (the service's own config), so the drawer says so.
 */
export function McpDrawer({ onClose, refreshTick = 0, sessionID, directory }: Props) {
  const [servers, setServers] = useState<McpServerRow[]>([]);
  const [codemode, setCodemode] = useState<CodemodeMap>({});
  const [error, setError] = useState<string | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<string | undefined>(undefined);
  const [secrets, setSecrets] = useState<Record<string, string>>({});

  // add form state
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"remote" | "local">("remote");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [disabled, setDisabled] = useState(false);
  const [codemodeNew, setCodemodeNew] = useState(true);
  /** "" leaves `pool` unset: remote servers pool by default since 2.5.0. */
  const [poolNew, setPoolNew] = useState<"" | "on" | "off">("");
  /** Server name being edited; the form doubles as the editor. */
  const [editing, setEditing] = useState<string | undefined>(undefined);
  /** Full authored config loaded for an edit, so unmodeled keys survive save. */
  const [loadedConfig, setLoadedConfig] = useState<Record<string, unknown> | undefined>(undefined);
  /** `KEY=value` per line, for a local server's environment. */
  const [envDraft, setEnvDraft] = useState("");
  const [cwd, setCwd] = useState("");

  const refresh = useCallback(async () => {
    try {
      const res = await rpc.call<{ data: McpServerRow[] }>("mcp.list");
      setServers(res.data ?? []);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    try {
      const map = await rpc.call<CodemodeMap>("mcp.codemode", { get: true });
      setCodemode(map ?? {});
    } catch {
      /* config read failed — leave toggles at server default (on) */
    }
  }, []);

  // MCP resource catalog browser (read-only): resources plus resource templates.
  const [resources, setResources] = useState<
    Array<{ server: string; name: string; uri: string; description?: string; mimeType?: string }>
  >([]);
  const [templates, setTemplates] = useState<
    Array<{
      server: string;
      name: string;
      uriTemplate: string;
      description?: string;
      mimeType?: string;
    }>
  >([]);
  const [showResources, setShowResources] = useState(false);
  // MCP app routes (2.5.0, experimental.mcp_apps): resource reads and tool calls.
  const [resourceBusy, setResourceBusy] = useState<string | undefined>(undefined);
  const [resourceNote, setResourceNote] = useState<string | undefined>(undefined);
  const [resourceError, setResourceError] = useState<string | undefined>(undefined);
  const [appServer, setAppServer] = useState("");
  const [appTool, setAppTool] = useState("");
  const [appArgs, setAppArgs] = useState("");
  const [appBusy, setAppBusy] = useState(false);
  const [appError, setAppError] = useState<string | undefined>(undefined);
  const [appOutput, setAppOutput] = useState<string | undefined>(undefined);
  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const effectiveServer = appServer || servers[0]?.name || "";

  const readResource = async (server: string, uri: string, name: string): Promise<void> => {
    const key = `${server}\u0000${uri}`;
    setResourceBusy(key);
    setResourceError(undefined);
    setResourceNote(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean; message?: string; parts?: number }>(
        "mcp.resource.read",
        {
          server,
          uri,
          ...(sessionID ? { sessionID } : {}),
          ...(directory ? { directory } : {}),
        },
      );
      if (res?.ok === false) {
        setResourceError(res.message ?? "The MCP resource could not be read.");
        return;
      }
      const parts = typeof res?.parts === "number" ? res.parts : 0;
      setResourceNote(
        `Opened ${name} in a preview tab (${parts} part${parts === 1 ? "" : "s"}). Scripts are disabled in the preview.`,
      );
    } catch (e) {
      setResourceError(errText(e));
    } finally {
      setResourceBusy(undefined);
    }
  };

  const callApp = async (): Promise<void> => {
    if (appBusy) return;
    const server = effectiveServer;
    const name = appTool.trim();
    if (!server) {
      setAppError("Choose an MCP server first.");
      return;
    }
    if (!name) {
      setAppError("Enter the MCP tool name to call.");
      return;
    }
    let args: Record<string, unknown> | undefined;
    if (appArgs.trim()) {
      try {
        const parsed = JSON.parse(appArgs) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setAppError("Arguments must be a JSON object.");
          return;
        }
        args = parsed as Record<string, unknown>;
      } catch {
        setAppError("Arguments must be valid JSON.");
        return;
      }
    }
    setAppBusy(true);
    setAppError(undefined);
    setAppOutput(undefined);
    try {
      const res = await rpc.call<{ ok?: boolean; message?: string; result?: unknown }>(
        "mcp.app.call",
        {
          server,
          name,
          ...(sessionID ? { sessionID } : {}),
          ...(directory ? { directory } : {}),
          ...(args ? { arguments: args } : {}),
        },
      );
      if (res?.ok === false) {
        setAppError(res.message ?? "The MCP tool call failed.");
        return;
      }
      setAppOutput(JSON.stringify(res?.result ?? null, null, 2));
    } catch (e) {
      setAppError(errText(e));
    } finally {
      setAppBusy(false);
    }
  };

  useEffect(() => {
    if (!showResources) return;
    void rpc
      .call<{
        resources?: Array<Record<string, unknown>>;
        templates?: Array<Record<string, unknown>>;
      }>("mcp.resources")
      .then((cat) => {
        setResources(
          (cat?.resources ?? []).map((r) => ({
            server: typeof r.server === "string" ? r.server : "?",
            name: typeof r.name === "string" ? r.name : "?",
            uri: typeof r.uri === "string" ? r.uri : "",
            description: typeof r.description === "string" ? r.description : undefined,
            mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined,
          })),
        );
        setTemplates(
          (cat?.templates ?? []).map((t) => ({
            server: typeof t.server === "string" ? t.server : "?",
            name: typeof t.name === "string" ? t.name : "?",
            uriTemplate: typeof t.uriTemplate === "string" ? t.uriTemplate : "",
            description: typeof t.description === "string" ? t.description : undefined,
            mimeType: typeof t.mimeType === "string" ? t.mimeType : undefined,
          })),
        );
      })
      .catch(() => {
        setResources([]);
        setTemplates([]);
      });
  }, [showResources]);

  useEffect(() => {
    if (refreshTick > 0) void refresh();
  }, [refreshTick, refresh]);

  useEffect(() => {
    void refresh();
    const off = rpc.onPush((msg) => {
      if (msg.type === "event") {
        const evt = msg.event as { type?: string } | undefined;
        if (evt?.type?.startsWith("mcp.")) void refresh();
      }
    });
    return off;
  }, [refresh]);

  /** Parse `KEY=value` lines into an environment map. */
  const parseEnv = (text: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const at = trimmed.indexOf("=");
      if (at <= 0) continue;
      out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
    }
    return out;
  };

  /** Render an environment map back into the textarea form. */
  const formatEnv = (value: unknown): string => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : String(v ?? "")}`)
      .join("\n");
  };

  /**
   * Load one server's authored config into the form. `mcp.add` replaces the
   * named server's runtime config, so an edit is a re-add with the same name.
   */
  const startEdit = async (server: McpServerRow): Promise<void> => {
    setError(undefined);
    try {
      const cfg = await rpc.call<Record<string, unknown> | undefined>("mcp.serverConfig", {
        name: server.name,
      });
      if (!cfg) {
        setError(`No authored config found for '${server.name}'.`);
        return;
      }
      const isLocal = cfg.type === "local";
      setName(server.name);
      setKind(isLocal ? "local" : "remote");
      setUrl(typeof cfg.url === "string" ? cfg.url : "");
      setCommand(
        Array.isArray(cfg.command)
          ? formatArgv(cfg.command.filter((part): part is string => typeof part === "string"))
          : "",
      );
      setEnvDraft(formatEnv(cfg.environment));
      setCwd(typeof cfg.cwd === "string" ? cfg.cwd : "");
      setDisabled(cfg.disabled === true);
      setCodemodeNew(cfg.codemode !== false);
      setPoolNew(cfg.pool === true ? "on" : cfg.pool === false ? "off" : "");
      setLoadedConfig(cfg);
      setEditing(server.name);
      setAdding(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const resetForm = (): void => {
    setAdding(false);
    setEditing(undefined);
    setLoadedConfig(undefined);
    setName("");
    setUrl("");
    setCommand("");
    setEnvDraft("");
    setCwd("");
    setDisabled(false);
    setCodemodeNew(true);
    setPoolNew("");
  };

  const submitAdd = async (): Promise<void> => {
    const clean = name.trim();
    if (!clean) return;
    try {
      // Editing is a re-add: start from the authored config so keys the form
      // does not model (headers, auth, timeouts) are not silently discarded.
      const base = editing && loadedConfig ? { ...loadedConfig } : {};
      if (kind === "remote") {
        await rpc.call("mcp.add", {
          name: clean,
          config: {
            ...base,
            type: "remote",
            url: url.trim(),
            disabled,
            codemode: codemodeNew,
            ...(poolNew ? { pool: poolNew === "on" } : {}),
          },
        });
      } else {
        const argv = parseArgv(command);
        const environment = parseEnv(envDraft);
        const config: Record<string, unknown> = {
          ...base,
          type: "local",
          command: argv,
          disabled,
          codemode: codemodeNew,
          ...(poolNew ? { pool: poolNew === "on" } : {}),
        };
        if (Object.keys(environment).length > 0) config.environment = environment;
        else if (editing) delete config.environment;
        if (cwd.trim()) config.cwd = cwd.trim();
        else if (editing) delete config.cwd;
        await rpc.call("mcp.add", { name: clean, config });
      }
      resetForm();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const statusBadge = (status: ServerStatus): { label: string; cls: string; title?: string } => {
    switch (status.status) {
      case "connected":
        return { label: "✓ connected", cls: "ok" };
      case "pending":
        return { label: "… pending", cls: "" };
      case "disabled":
        return { label: "disabled", cls: "dim" };
      case "needs_auth":
        return { label: "⚠ needs auth", cls: "warn" };
      case "failed":
        return { label: "✗ failed", cls: "err", title: status.error };
    }
  };

  /**
   * Label we stamp on a key this drawer stores, and the only handle back to
   * it later. `integration.connect.key` creates the credential row itself and
   * has no separate "create" or "rename" route, so the label is written once
   * at creation and matched by `clearCredential`.
   */
  const credentialLabel = (s: McpServerRow): string => `${s.name} api key`;

  /** Store an API key for this server. */
  const storeCredential = async (s: McpServerRow): Promise<void> => {
    if (!s.integrationID) return;
    const secret = secrets[s.name]?.trim();
    if (!secret) return;
    try {
      // The label rides along on the create call. The credential routes are
      // keyed by credential id, and this path only ever has an integration
      // id, so a separate write against the integration id is a silent no-op
      // on the server (it answers 204 and logs a skip).
      await rpc.call("integration.connectKey", {
        integrationID: s.integrationID,
        key: secret,
        label: credentialLabel(s),
      });
      setSecrets((d) => ({ ...d, [s.name]: "" }));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /**
   * Forget the key this drawer stored for this server. Resolved by label
   * host-side, and reported back, because a miss must be visible rather than
   * look like a successful delete.
   */
  const clearCredential = async (s: McpServerRow): Promise<void> => {
    if (!s.integrationID) return;
    try {
      const { removed } = await rpc.call<{ removed: number }>("credentials.removeLabeled", {
        integrationID: s.integrationID,
        label: credentialLabel(s),
      });
      if (removed === 0) {
        setError(`No stored key labeled "${credentialLabel(s)}" to remove.`);
      }
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Open the OAuth browser flow using the server's integration id. */
  const oauthConnect = async (s: McpServerRow): Promise<void> => {
    if (!s.integrationID) return;
    try {
      const attempt = await rpc.call<{ url?: string }>("integration.oauthConnect", {
        integrationID: s.integrationID,
      });
      if (attempt.url) await rpc.call("url.open", { url: attempt.url });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Toggle Code Mode routing for one server (runtime-scoped re-add). */
  const toggleCodemode = async (s: McpServerRow): Promise<void> => {
    const next = !(codemode[s.name] ?? true);
    try {
      await rpc.call("mcp.codemode", { name: s.name, enabled: next });
      setCodemode((m) => ({ ...m, [s.name]: next }));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Drawer
      title="MCP servers"
      onClose={onClose}
      actions={
        <button
          type="button"
          className="primary"
          onClick={() => {
            if (adding) {
              resetForm();
              return;
            }
            setLoadedConfig(undefined);
            setEditing(undefined);
            setAdding(true);
          }}
        >
          {adding ? "Cancel" : "Add"}
        </button>
      }
    >
      {!adding && error && <div className="composer-error">{error}</div>}

      {adding && (
        <div className="mcp-form">
          <label>
            name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-server"
              readOnly={editing !== undefined}
            />
          </label>
          <label>
            type
            <select value={kind} onChange={(e) => setKind(e.target.value as "remote" | "local")}>
              <option value="remote">remote (URL)</option>
              <option value="local">local (command)</option>
            </select>
          </label>
          {kind === "remote" ? (
            <label>
              URL
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/mcp"
              />
            </label>
          ) : (
            <>
              <label>
                command (argv)
                <input
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx -y some-mcp-server"
                />
              </label>
              <label>
                working directory
                <input
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder="optional"
                />
              </label>
              <label>
                environment
                <textarea
                  className="mcp-env"
                  rows={3}
                  value={envDraft}
                  onChange={(e) => setEnvDraft(e.target.value)}
                  placeholder={"KEY=value\nANOTHER=value"}
                />
              </label>
            </>
          )}
          <label className="checkrow">
            <input
              type="checkbox"
              checked={disabled}
              onChange={(e) => setDisabled(e.target.checked)}
            />
            disabled
          </label>
          <label className="checkrow">
            <input
              type="checkbox"
              checked={codemodeNew}
              onChange={(e) => setCodemodeNew(e.target.checked)}
            />
            route tools through Code Mode <span className="micro">(server default: on)</span>
          </label>
          <label>
            connection pooling
            <select
              value={poolNew}
              onChange={(e) =>
                setPoolNew(e.target.value === "on" ? "on" : e.target.value === "off" ? "off" : "")
              }
            >
              <option value="">daemon default (remote pools, local does not)</option>
              <option value="on">pool: share one connection across projects</option>
              <option value="off">do not pool</option>
            </select>
          </label>
          <div className="mcp-form-actions">
            <button
              type="button"
              className="primary"
              disabled={!name.trim() || (kind === "remote" ? !url.trim() : !command.trim())}
              onClick={() => void submitAdd()}
            >
              {editing ? "Save server" : "Add server"}
            </button>
            {editing && (
              <button type="button" className="chip" onClick={resetForm}>
                cancel
              </button>
            )}
          </div>
        </div>
      )}

      {!adding && servers.length === 0 && !error && (
        <div className="drawer-empty">No MCP servers registered.</div>
      )}
      {servers.map((s) => {
        const badge = statusBadge(s.status);
        const isOpen = expanded === s.name;
        return (
          <div key={s.name} style={{ display: "flex", flexDirection: "column" }}>
            <div className="model-row mcp-row">
              <button
                type="button"
                className={`rowicon${isOpen ? " on" : ""}`}
                onClick={() => setExpanded(isOpen ? undefined : s.name)}
                title="details"
              >
                <span className={`chev${isOpen ? " open" : ""}`}>▸</span>
              </button>
              <span
                className={`dot ${badge.cls === "ok" ? "ok" : badge.cls === "dim" || badge.cls === "" ? "off" : "warn"}`}
              />
              <span className="model-name" title={s.name}>
                {s.name}
              </span>
              <span className={`model-meta ${badge.cls}`} title={badge.title}>
                {badge.label}
              </span>
              {s.status.status === "connected" ? (
                <button
                  type="button"
                  className="rowicon"
                  title="Disconnect (the server is reported as disabled until it is reconnected)"
                  onClick={() =>
                    void rpc.call("mcp.disconnect", { name: s.name }).catch(() => undefined)
                  }
                >
                  ⏻
                </button>
              ) : (
                <button
                  type="button"
                  className="rowicon"
                  // `disabled` is also what a manual disconnect reports, so the
                  // connect button must stay for it (verified live: POST
                  // /api/experimental/mcp/{server}/connect answers 204 on a
                  // disabled server and it goes back to connected).
                  title={
                    s.status.status === "disabled" ? "Reconnect (enable this server)" : "Connect"
                  }
                  onClick={() =>
                    void rpc.call("mcp.connect", { name: s.name }).catch(() => undefined)
                  }
                >
                  ⟳
                </button>
              )}
              <button
                type="button"
                className="rowicon"
                title="Edit this server's config"
                onClick={() => void startEdit(s)}
              >
                ✎
              </button>
              <button
                type="button"
                className="rowicon eye"
                title="Remove server"
                onClick={() =>
                  void rpc
                    .call("mcp.remove", { name: s.name })
                    .then(() => refresh())
                    .catch(() => undefined)
                }
              >
                ✕
              </button>
            </div>
            {isOpen && (
              <div className="oc2-mcp-auth" style={{ alignItems: "center", gap: "6px" }}>
                <span
                  className="micro"
                  title="Route this server's tools through the sandboxed Code Mode 'execute' tool instead of exposing them directly to the model (server default: on)"
                >
                  ⚡ code mode
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className={`chip${(codemode[s.name] ?? true) ? " on" : ""}`}
                  title="Toggle Code Mode routing for this server"
                  onClick={() => void toggleCodemode(s)}
                >
                  {(codemode[s.name] ?? true) ? "on" : "off"}
                </button>
              </div>
            )}
            {isOpen && s.status.status === "needs_auth" && s.integrationID && (
              <div className="oc2-mcp-auth">
                <input
                  className="search"
                  style={{ flex: 1 }}
                  type="password"
                  placeholder={`${s.name} API key…`}
                  value={secrets[s.name] ?? ""}
                  onChange={(e) => setSecrets((d) => ({ ...d, [s.name]: e.target.value }))}
                />
                <button type="button" className="primary" onClick={() => void storeCredential(s)}>
                  Set key
                </button>
                <button
                  type="button"
                  className="chip"
                  title="Sign in via browser (OAuth)"
                  onClick={() => void oauthConnect(s)}
                >
                  OAuth
                </button>
                <button
                  type="button"
                  className="danger"
                  title="Clear the stored credential reference for this server"
                  onClick={() => void clearCredential(s)}
                >
                  Clear
                </button>
              </div>
            )}
          </div>
        );
      })}

      <div className="strip">
        <span className="micro">changes apply to the running service</span>
        <span className="spacer" />
        <button
          type="button"
          className={`chip${showResources ? " on" : ""}`}
          onClick={() => setShowResources((v) => !v)}
          title="Browse available MCP resources"
        >
          resources
        </button>
      </div>

      {showResources && (
        <>
          <div className="menu-section">mcp resources</div>
          {!sessionID && (
            <div className="usage-hint">
              Open a session to read MCP resources or call MCP app tools; both routes need a session
              context.
            </div>
          )}
          {resources.length === 0 && <div className="drawer-empty">No resources reported.</div>}
          {resources.map((r, i) => {
            const key = `${r.server}\u0000${r.uri}`;
            return (
              <div key={`${r.uri}:${i}`} className="mcp-res">
                <div className="mcp-res-head">
                  <span className="model-name" title={r.uri}>
                    {r.name}
                    {r.uri.startsWith("ui://") ? " · app" : ""}
                  </span>
                  <span className="model-meta" title={r.server}>
                    {r.server}
                    {r.mimeType ? ` · ${r.mimeType}` : ""}
                  </span>
                  <button
                    type="button"
                    className="chip"
                    disabled={resourceBusy === key}
                    title={
                      sessionID
                        ? "Read this resource into a preview tab"
                        : "Open a session first to read this resource"
                    }
                    onClick={() => void readResource(r.server, r.uri, r.name)}
                  >
                    {resourceBusy === key ? "reading…" : "read"}
                  </button>
                </div>
                {r.description && (
                  <div className="mcp-res-desc" title={r.description}>
                    {r.description}
                  </div>
                )}
              </div>
            );
          })}
          {resourceError && <div className="shell-error">{resourceError}</div>}
          {resourceNote && <div className="usage-hint">{resourceNote}</div>}

          <div className="menu-section">mcp resource templates</div>
          {templates.length === 0 && (
            <div className="drawer-empty">No resource templates reported.</div>
          )}
          {templates.map((t, i) => (
            <div key={`${t.uriTemplate}:${i}`} className="mcp-res">
              <div className="mcp-res-head">
                <span className="model-name" title={t.uriTemplate}>
                  {t.name}
                </span>
                <span className="model-meta" title={t.server}>
                  {t.server}
                  {t.mimeType ? ` · ${t.mimeType}` : ""}
                </span>
              </div>
              {t.description && (
                <div className="mcp-res-desc" title={t.description}>
                  {t.description}
                </div>
              )}
            </div>
          ))}

          <div className="menu-section">mcp app call</div>
          <div className="mcp-app-call">
            <label>
              Server
              <select
                className="search"
                aria-label="MCP app server"
                value={effectiveServer}
                onChange={(e) => setAppServer(e.target.value)}
              >
                {servers.length === 0 && <option value="">No MCP servers</option>}
                {servers.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Tool name
              <input
                className="search"
                aria-label="MCP app tool name"
                placeholder="the MCP tool to call"
                value={appTool}
                onChange={(e) => setAppTool(e.target.value)}
              />
            </label>
            <label>
              Arguments (optional JSON object)
              <textarea
                className="search"
                aria-label="MCP app arguments"
                rows={2}
                placeholder="{}"
                value={appArgs}
                onChange={(e) => setAppArgs(e.target.value)}
              />
            </label>
            <div className="settings-actions">
              <button
                type="button"
                className="chip primary"
                disabled={appBusy || !effectiveServer || !appTool.trim()}
                onClick={() => void callApp()}
              >
                {appBusy ? "calling…" : "call tool"}
              </button>
              {appOutput !== undefined && (
                <button type="button" className="chip" onClick={() => setAppOutput(undefined)}>
                  clear
                </button>
              )}
            </div>
            <div className="usage-hint">
              Calls the <code>/api/experimental/mcp/&lt;server&gt;/app/call</code> route and shows
              the structured answer. MCP app tools need OpenCode 2.5.0 or newer with{" "}
              <code>experimental.mcp_apps</code>.
            </div>
            {appError && <div className="shell-error">{appError}</div>}
            {appOutput !== undefined && <pre className="mcp-call-result">{appOutput}</pre>}
          </div>
        </>
      )}
    </Drawer>
  );
}
