/**
 * Pure helpers for the Providers & accounts drawer.
 *
 * The live `integration.list()` returns ~200 rows (the whole models.dev
 * catalog, almost all with zero connections) plus MCP and web-search entries.
 * These helpers join the handful of genuinely configured providers with their
 * integrations and keep the catalog out of the default view, so unconfigured
 * providers only appear behind the search box. No DOM/RPC dependencies.
 */

export interface WireProvider {
  id: string;
  name: string;
  activation?: "auto" | "enabled" | "disabled";
  integrationID?: string;
  package?: string;
  baseURL?: string;
  modelCount?: number;
}

export interface WireConnection {
  type?: string;
  id?: string;
  label?: string;
  name?: string;
  /** 2.0.21+: why a connection needs attention (`needs_auth`), with a link. */
  status?: { status?: string; message?: string; url?: string };
}

/** One option of a `string`/`multiselect` form field. */
export interface WireFormOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * One field of a server-declared `FormFields` form (2.0.25+ external
 * connections, and the same shape forms use). Only the keys the drawer renders
 * are modelled; unknown extras are ignored.
 */
export interface WireFormField {
  key: string;
  type?: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  placeholder?: string;
  default?: unknown;
  options?: WireFormOption[];
  /** `true` when the listed options are suggestions and free text is allowed. */
  custom?: boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  /** `"external"` fields carry a URL the user has to visit. */
  url?: string;
  when?: WireFormWhen | WireFormWhen[];
}

export interface WireMethod {
  id?: string;
  type?: string;
  label?: string;
  form?: WireFormField[];
  /** `command` methods only: the provider's login argv. */
  command?: unknown;
}

export interface WireIntegration {
  id: string;
  name: string;
  methods?: Array<WireMethod | string>;
  connections?: WireConnection[];
}

/** One declarative external connection method, ready to render. */
export interface WireExternalMethod {
  id: string;
  label: string;
  form: WireFormField[];
}

/**
 * The integration's external connection methods (2.0.25+): Azure CLI, an AWS
 * profile, gcloud ADC. Each carries a server-authored form, so the drawer only
 * has to render it and send the answer back.
 */
export function externalMethods(it: WireIntegration): WireExternalMethod[] {
  return (it.methods ?? []).flatMap((m) => {
    if (typeof m === "string" || m.type !== "external" || typeof m.id !== "string") return [];
    return [
      {
        id: m.id,
        label: m.label ?? m.id,
        form: Array.isArray(m.form) ? m.form : [],
      },
    ];
  });
}

/** One `command`-type connection method: the provider's own login argv. */
export interface WireCommandMethod {
  id: string;
  label: string;
  /** argv, not a shell string: `["claude", "auth", "login"]`. */
  command: string[];
}

/**
 * The integration's `command`-type connection methods (2.2.3's Claude Agent).
 *
 * The daemon starts a short-lived attempt and the client runs the login line, so
 * a client needs the argv. Nothing here decides whether the command is safe: it
 * comes from the daemon's own catalog, and the drawer shows it before running it.
 */
export function commandMethods(it: WireIntegration): WireCommandMethod[] {
  return (it.methods ?? []).flatMap((m) => {
    if (typeof m === "string" || m.type !== "command" || typeof m.id !== "string") return [];
    const argv = Array.isArray(m.command)
      ? m.command.filter((part: unknown): part is string => typeof part === "string" && part !== "")
      : [];
    return [{ id: m.id, label: m.label ?? m.id, command: argv }];
  });
}

/** A `when` clause: render the field only when the answer matches. */ export interface WireFormWhen {
  key: string;
  op: "eq" | "neq";
  value: unknown;
}

function whenMatches(when: WireFormWhen | undefined, answers: Record<string, unknown>): boolean {
  if (!when) return true;
  const actual = answers[when.key];
  return when.op === "eq" ? actual === when.value : actual !== when.value;
}

/** Fields to render right now: hidden ones and failed `when` clauses drop out. */
export function visibleFormFields(
  fields: WireFormField[],
  answers: Record<string, unknown>,
): WireFormField[] {
  return fields.filter((f) => {
    if (f.hidden === true) return false;
    const when = f.when;
    if (!when) return true;
    return Array.isArray(when)
      ? when.every((w) => whenMatches(w, answers))
      : whenMatches(when, answers);
  });
}

/** Starting answers: every field's declared default, when it has one. */
export function defaultFormAnswers(fields: WireFormField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.default !== undefined) out[f.key] = f.default;
    else if (f.type === "boolean") out[f.key] = false;
  }
  return out;
}

export interface WireMcpServer {
  name: string;
  status?: { status?: string };
  integrationID?: string;
}

export interface WireWebsearch {
  id?: string;
  name?: string;
  enabled?: boolean;
}

/** Method type strings for an integration ("key", "oauth", "command", "env"). */
export function methodTypes(it: WireIntegration): string[] {
  return [...new Set((it.methods ?? []).map((m) => (typeof m === "string" ? m : (m.type ?? "?"))))];
}

/**
 * Connection labels in server order. Index 0 is the account in use when the
 * wire carries no active flag; `credential.list`'s explicit `active` is the
 * authoritative source and is layered on by the drawer.
 *
 * `status` is 2.0.21's `ConnectionStatus`: a connection that needs attention
 * says so with a message and optionally a sign-in URL, which is better than
 * inferring the problem from a caught error.
 */
export function connectionLabels(it: WireIntegration): Array<{
  label: string;
  kind: "credential" | "env";
  id?: string;
  needsAuth?: boolean;
  statusMessage?: string;
  statusUrl?: string;
}> {
  return (it.connections ?? []).map((c) => {
    const env = c.type === "env";
    const label = (env ? c.name : c.label) ?? "?";
    const needsAuth = c.status?.status === "needs_auth";
    return {
      label,
      kind: env ? ("env" as const) : ("credential" as const),
      ...(!env && c.id ? { id: c.id } : {}),
      ...(needsAuth ? { needsAuth: true } : {}),
      ...(needsAuth && c.status?.message ? { statusMessage: c.status.message } : {}),
      ...(needsAuth && c.status?.url ? { statusUrl: c.status.url } : {}),
    };
  });
}

/** Integration ids owned by MCP servers, so they can be kept out of accounts. */
export function mcpIntegrationIds(servers: WireMcpServer[]): Set<string> {
  const out = new Set<string>();
  for (const s of servers) if (s.integrationID) out.add(s.integrationID);
  return out;
}

/** Integration ids owned by the web-search provider list. */
export function websearchIds(rows: WireWebsearch[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.id) out.add(r.id);
  return out;
}

function providerRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower === "opencode" || lower === "opencode-zen") return 0;
  if (lower === "opencode-go") return 1;
  return 2;
}

/** Configured providers, Zen first then the rest by name. Disabled are dropped. */
export function connectedProviders(providers: WireProvider[]): WireProvider[] {
  return [...providers]
    .filter((p) => p.activation !== "disabled")
    .sort((a, b) => {
      const ra = providerRank(a.id);
      const rb = providerRank(b.id);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });
}

/** Integration ids already represented by a connected provider row. */
export function connectedIntegrationIds(providers: WireProvider[]): Set<string> {
  const out = new Set<string>();
  for (const p of providers) {
    out.add(p.integrationID ?? p.id);
    out.add(p.id);
  }
  return out;
}

/**
 * Catalog integrations that can still be added: everything minus connected
 * providers, MCP servers and web-search providers. `mcp_`-prefixed ids are
 * excluded even if `mcp.list()` has not answered yet.
 */
export function addableIntegrations(
  integrations: WireIntegration[],
  providers: WireProvider[],
  mcp: WireMcpServer[],
  websearch: WireWebsearch[],
): WireIntegration[] {
  const skip = connectedIntegrationIds(providers);
  const mcpIds = mcpIntegrationIds(mcp);
  const wsIds = websearchIds(websearch);
  return integrations.filter(
    (it) =>
      !skip.has(it.id) && !mcpIds.has(it.id) && !wsIds.has(it.id) && !it.id.startsWith("mcp_"),
  );
}

/** Add-search hits. Empty query returns nothing, so the default view stays clean. */
export function searchAddable(
  addable: WireIntegration[],
  query: string,
  limit = 40,
): WireIntegration[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return [];
  return addable
    .filter((it) => it.name.toLowerCase().includes(q) || it.id.toLowerCase().includes(q))
    .slice(0, limit);
}

/** The integration backing a provider, by integrationID then id. */
export function integrationFor(
  provider: WireProvider,
  integrations: WireIntegration[],
): WireIntegration | undefined {
  const id = provider.integrationID ?? provider.id;
  return (
    integrations.find((it) => it.id === id) ?? integrations.find((it) => it.id === provider.id)
  );
}

/** Loopback-only: a provider whose models run on this machine. */
export function isLocalBaseURL(base?: string): boolean {
  if (!base) return false;
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Split configured providers into remote and LOCAL. Local is decided by the
 * base URL, not a hardcoded id list: opencode's own local-provider plugins
 * (lmstudio, ollama, vllm) register discovered models under loopback `baseURL`s
 * and remove their catalog integration, and any provider a user points at
 * 127.0.0.1 lands here too. So the loopback URL is the honest "runs on this
 * machine" signal, whatever the provider is called. Discovery itself belongs to
 * the daemon; this only groups the rows.
 */
export function splitByLocality<T extends { baseURL?: string }>(
  providers: T[],
): {
  local: T[];
  remote: T[];
} {
  const local: T[] = [];
  const remote: T[] = [];
  for (const p of providers) (isLocalBaseURL(p.baseURL) ? local : remote).push(p);
  return { local, remote };
}

/** MCP summary counts for the drawer's one-line section. */
export function mcpSummary(servers: WireMcpServer[]): {
  connected: number;
  needsAuth: number;
  total: number;
} {
  let connected = 0;
  let needsAuth = 0;
  for (const s of servers) {
    const status = s.status?.status;
    if (status === "connected") connected++;
    else if (status === "needs_auth") needsAuth++;
  }
  return { connected, needsAuth, total: servers.length };
}
