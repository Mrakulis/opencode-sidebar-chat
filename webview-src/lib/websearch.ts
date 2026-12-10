/**
 * `/web <query>` support.
 *
 * A client-side builtin: the V2 API exposes a web search endpoint, but it does
 * not serve slash commands for it, so the GUI owns both the syntax and the
 * formatting. Pure and dependency-free so the parsing and the prompt shape stay
 * unit-testable.
 */

export interface WebSearchResultLike {
  url?: unknown;
  title?: unknown;
  content?: unknown;
}

export interface WebSearchReply {
  providerID?: string;
  results: WebSearchResultLike[];
}

/** A `/web <query>` message, or undefined when the text is not that command. */
export function parseWebCommand(text: string): { query: string } | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\/web\s+(.+)$/s.exec(text.trim());
  const query = match?.[1]?.trim();
  return query ? { query } : undefined;
}

/** One result line, bounded so a single huge page cannot dominate the prompt. */
function resultBlock(result: WebSearchResultLike, index: number, maxChars: number): string {
  const title =
    typeof result.title === "string" && result.title.trim().length > 0
      ? result.title.trim()
      : "(untitled)";
  const url = typeof result.url === "string" ? result.url.trim() : "";
  const raw = typeof result.content === "string" ? result.content.replace(/\s+/g, " ").trim() : "";
  const snippet = raw.length > maxChars ? `${raw.slice(0, maxChars).trimEnd()}…` : raw;
  return [
    `${index}. ${title}`,
    url ? `   ${url}` : undefined,
    snippet ? `   ${snippet}` : undefined,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

/**
 * The prompt a `/web <query>` message becomes: the search results followed by
 * the request. Empty results are stated as such rather than silently dropped,
 * so the model does not invent a source.
 */
export function formatWebSearchPrompt(
  query: string,
  reply: WebSearchReply,
  opts: { maxResults?: number; maxCharsPerResult?: number } = {},
): string {
  const maxResults = opts.maxResults ?? 5;
  const maxChars = opts.maxCharsPerResult ?? 700;
  const provider = reply.providerID ? ` via ${reply.providerID}` : "";
  const header = `I ran a web search for "${query}"${provider}.`;
  const rows = reply.results.slice(0, maxResults);
  if (rows.length === 0) {
    return `${header}\n\nNo results came back. Tell me if you want me to try a different query, and answer from your own knowledge if you can.\n\nRequest: ${query}`;
  }
  const blocks = rows.map((r, i) => resultBlock(r, i + 1, maxChars));
  const note =
    reply.results.length > rows.length
      ? `\n(Showing the top ${rows.length} of ${reply.results.length} results.)`
      : "";
  return [
    header,
    "",
    ...blocks,
    note,
    "",
    `Use these results when they are relevant, and say so when they are not. Request: ${query}`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** Short composer-facing label: `/web tailwind v4` -> "web: tailwind v4". */
export function describeWebCommand(query: string): string {
  return `web: ${query}`;
}
