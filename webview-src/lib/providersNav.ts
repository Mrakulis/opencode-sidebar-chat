/**
 * Pure decisions for the providers drawer.
 *
 * The drawer is one narrow column in the sidebar, so every view has to answer a
 * single question: the list says what you have and what needs attention, the
 * detail decides whether a connection form is worth showing at all, and a
 * background reload must not strand you in a view whose provider has vanished.
 * Keeping those rules here (instead of inline in a 1,300-line component) is what
 * makes them testable in plain node.
 *
 * Nothing here may import `vscode` or React.
 */

/** Where the providers tab currently is. One push, never a stack to unwind. */
export type ProviderRoute =
  | { kind: "list" }
  | { kind: "provider"; id: string }
  | { kind: "add" }
  | { kind: "models"; id: string };

/** Top-level surfaces. Four kinds of thing, never mixed in one list. */
export type ProviderTab = "providers" | "mcp" | "plugins" | "web";

/** Tab order, shared by the tab list and its arrow-key handling. */
export const TAB_ORDER: ProviderTab[] = ["providers", "mcp", "plugins", "web"];

/**
 * Which tab an arrow key selects in the tab list, or undefined for a key the
 * tabs pattern does not own (typing, Tab, anything vertical).
 *
 * The WAI-ARIA tabs pattern needs arrows for a list like this: the tab bar is
 * `role="tablist"` with one tab in the Tab order, so ArrowLeft/Right (wrapping)
 * plus Home/End are the only way a keyboard user reaches the other three.
 */
export function nextTab(tab: ProviderTab, key: string): ProviderTab | undefined {
  const index = TAB_ORDER.indexOf(tab);
  if (index === -1) return undefined;
  const last = TAB_ORDER.length - 1;
  if (key === "ArrowRight") return TAB_ORDER[index === last ? 0 : index + 1];
  if (key === "ArrowLeft") return TAB_ORDER[index === 0 ? last : index - 1];
  if (key === "Home") return TAB_ORDER[0];
  if (key === "End") return TAB_ORDER[last];
  return undefined;
}

export interface RowStatus {
  /** Trailing text in the row: "2 accounts", "needs key", "5 models". */
  text: string;
  tone: "ready" | "warn" | "off";
}

/** Auth methods that mean "this provider can be given a credential here". */
const CONNECTABLE_METHODS = ["key", "oauth", "external", "command"];

/**
 * One line of status for a provider row.
 *
 * A stored account beats everything: if you already have one, the row is ready
 * whatever else the integration advertises. An environment-only credential is
 * ready too, because it works without you doing anything (its conflict with a
 * stored key is reported in the detail view, not here).
 */
export function providerRowStatus(input: {
  methods: string[];
  accounts: Array<{ label: string }>;
  envOnly: boolean;
  modelCount: number;
}): RowStatus {
  const { methods, accounts, envOnly, modelCount } = input;
  // A provider with no enabled models is not usable, however it authenticates,
  // so "ready" becomes "ready · no models" rather than a bare green dot.
  const credentialed = (text: string): RowStatus =>
    modelCount === 0 ? { text: `${text} · no models`, tone: "off" } : { text, tone: "ready" };
  if (accounts.length === 1) return credentialed("1 account");
  if (accounts.length > 1) return credentialed(`${accounts.length} accounts`);
  if (envOnly) return credentialed("env");
  if (methods.includes("key")) return { text: "needs key", tone: "warn" };
  if (methods.includes("oauth")) return { text: "not signed in", tone: "warn" };
  if (methods.includes("external")) return { text: "needs setup", tone: "warn" };
  if (modelCount > 0) return { text: `${modelCount} models`, tone: "ready" };
  return { text: "no models", tone: "off" };
}

/**
 * Whether the detail view should offer a connection form.
 *
 * Silence is the point: a provider that already has an account does not need a
 * key input in front of it, which is what made the old row feel like a control
 * panel you had to read past.
 */
export function showConnection(input: { accounts: number; methods: string[] }): boolean {
  if (input.accounts > 0) return false;
  return CONNECTABLE_METHODS.some((m) => input.methods.includes(m));
}

/** Imperative phrasing for a status that needs doing something about. */
const ACTION_PHRASE: Record<string, string> = {
  "needs key": "a key",
  "not signed in": "sign in",
  "needs setup": "setup",
};

/**
 * The one strip above the list, or undefined when nothing needs attention.
 *
 * It names the first provider and counts the rest: listing every warned provider
 * would duplicate the rows directly beneath it, which is the density the list
 * exists to remove.
 */
export function attentionLine(
  rows: Array<{ name: string; status: RowStatus }>,
): string | undefined {
  const warned = rows.filter((row) => row.status.tone === "warn");
  if (warned.length === 0) return undefined;
  const first = warned[0];
  if (!first) return undefined;
  const phrase = ACTION_PHRASE[first.status.text] ?? first.status.text;
  if (warned.length === 1) return `${first.name} needs ${phrase}`;
  const rest = warned.length - 1;
  return `${first.name} needs ${phrase}, and ${rest} more ${rest === 1 ? "needs" : "need"} attention`;
}

/**
 * Keep the current route through a reload, unless its provider is gone.
 *
 * Every mutation calls `reload()`, so without this a rename would drop you back
 * on the list; and without the fallback, a provider deleted from the config
 * elsewhere would leave an empty detail view on screen.
 */
export function routeAfterReload(
  route: ProviderRoute,
  providers: Array<{ id: string }>,
): ProviderRoute {
  if (route.kind === "provider" || route.kind === "models") {
    return providers.some((p) => p.id === route.id) ? route : { kind: "list" };
  }
  return route;
}

/** "12 of 28 enabled" for the model line in the detail view. */
export function modelSummary(enabled: number, total: number): string {
  return `${enabled} of ${total} enabled`;
}

/**
 * The Models line: the loaded catalog's enabled fraction, or the provider's raw
 * model count while the catalog is still loading.
 *
 * The drawer used to filter to enabled models *before* counting, which made a
 * provider with 12 of 28 enabled read "12 of 12 enabled" — a line that could
 * never say anything was disabled. Pass the unfiltered list.
 */
export function modelsLine(
  models: Array<{ enabled: boolean }> | undefined,
  fallbackCount: number,
): string {
  if (!models || models.length === 0) return `${fallbackCount} models`;
  return modelSummary(models.filter((m) => m.enabled).length, models.length);
}
