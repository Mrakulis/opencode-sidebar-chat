import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * `@opencode/client` builds every request URL as
 *   new URL(descriptor.path.slice(1), normalizedBaseUrl)
 * where normalizedBaseUrl only guarantees a trailing slash on the pathname.
 * That is what makes a reverse-proxy path prefix survive: descriptor paths
 * all start with `/api`, and a bare `new URL("/api/x", base)` would discard
 * the prefix. The 2.0.11 client joined the leading slash straight onto
 * baseUrl, so `https://host/opencode/` silently became `https://host/api/x`
 * and every request 404'd behind a subpath proxy.
 *
 * These assertions run against the INSTALLED client, so a dependency bump
 * that regresses the join fails here rather than in a user's proxy setup.
 */
type ClientModule = typeof import("@opencode/client");

/** The handful of members these probes touch. */
interface OpenCodeClientShape {
  server: { info(): Promise<unknown> };
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    list(input?: { limit?: number }): Promise<unknown>;
  };
}

let loaded: ClientModule | undefined;

/**
 * Resolve the ESM-only client (`exports` has an `import` condition and no
 * `require`) from a CommonJS test file. Dynamic import, cached.
 */
async function clientModule(): Promise<ClientModule> {
  loaded ??= (await import("@opencode/client")) as ClientModule;
  return loaded;
}

/** Build a client that records the URL it would have requested. */
async function capture(baseUrl: string): Promise<{
  urls: string[];
  client: OpenCodeClientShape;
}> {
  const { OpenCode } = await clientModule();
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    urls.push(String(input));
    // A JSON 200 keeps every probe on the happy path; only the assembled URL
    // matters here.
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof globalThis.fetch;
  return {
    urls,
    client: OpenCode.make({ baseUrl, fetch: fetchImpl }) as unknown as OpenCodeClientShape,
  };
}

describe("client baseUrl path prefix", () => {
  it("keeps a single path segment", async () => {
    const { client, urls } = await capture("https://host.test/opencode/");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/opencode/api/info");
  });

  it("keeps a nested path", async () => {
    const { client, urls } = await capture("https://host.test/a/b/c/");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/a/b/c/api/info");
  });

  it("adds the missing trailing slash rather than eating the last segment", async () => {
    const { client, urls } = await capture("https://host.test/opencode");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/opencode/api/info");
  });

  it("still works at the root", async () => {
    const { client, urls } = await capture("https://host.test/");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/api/info");
  });

  it("works with a bare origin and no trailing slash", async () => {
    const { client, urls } = await capture("https://host.test");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/api/info");
  });

  it("prefixes nested session routes too", async () => {
    const { client, urls } = await capture("https://host.test/opencode/");
    await client.session.get({ sessionID: "ses_abc" });
    assert.equal(urls[0], "https://host.test/opencode/api/session/ses_abc");
  });

  it("keeps the prefix but does not carry a base-URL query string through", async () => {
    // Recorded, not endorsed: the client resolves against the base URL and
    // then applies each operation's own query, so anything on the base URL's
    // query string is dropped. That is true of 2.0.11 as well, so it is not
    // something this bump changed, and the extension never relies on it
    // (credentials go through `headers`, not a query param). The path prefix
    // is what matters and it survives.
    const { client, urls } = await capture("https://host.test/opencode/?token=abc");
    await client.server.info();
    assert.equal(urls[0], "https://host.test/opencode/api/info");
  });

  it("merges an operation query onto a prefixed base URL", async () => {
    const { client, urls } = await capture("https://host.test/opencode/");
    await client.session.list({ limit: 5 });
    assert.equal(urls[0], "https://host.test/opencode/api/session?limit=5");
  });
});
