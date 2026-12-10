import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adoptRegisteredService,
  describeCompat,
  httpServiceProbe,
  parseRegistration,
  registrationHeaders,
  type ServiceProbe,
} from "../src/serviceCompat";

const registration = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: "abc",
    version: "2.0.1",
    url: "http://127.0.0.1:18100",
    pid: 12628,
    password: "secret",
    ...over,
  });

describe("parseRegistration", () => {
  it("reads the fields the CLI writes", () => {
    assert.deepEqual(parseRegistration(registration()), {
      url: "http://127.0.0.1:18100",
      password: "secret",
      version: "2.0.1",
      pid: 12628,
    });
  });
  it("returns undefined for anything unusable", () => {
    assert.equal(parseRegistration(undefined), undefined);
    assert.equal(parseRegistration(""), undefined);
    assert.equal(parseRegistration("   "), undefined);
    assert.equal(parseRegistration("{not json"), undefined); // half-written file
    assert.equal(parseRegistration("[]"), undefined);
    assert.equal(parseRegistration("null"), undefined);
    assert.equal(parseRegistration("{}"), undefined); // no url
    assert.equal(parseRegistration(JSON.stringify({ url: 42 })), undefined);
  });
  it("tolerates missing optional fields", () => {
    assert.deepEqual(parseRegistration(JSON.stringify({ url: "http://x" })), {
      url: "http://x",
      password: undefined,
      version: undefined,
      pid: undefined,
    });
  });
});

describe("registrationHeaders", () => {
  it("builds basic auth for the opencode user", () => {
    const headers = registrationHeaders({ url: "http://x", password: "pw" });
    assert.deepEqual(headers, {
      authorization: "Basic " + Buffer.from("opencode:pw").toString("base64"),
    });
  });
  it("returns undefined without a password", () => {
    assert.equal(registrationHeaders({ url: "http://x" }), undefined);
  });
});

describe("adoptRegisteredService", () => {
  const answering: ServiceProbe = async () => ({ version: "2.0.1", pid: 5 });
  const silent: ServiceProbe = async () => undefined;

  it("adopts a released 2.x service that answers a known route", async () => {
    const res = await adoptRegisteredService(registration(), answering);
    assert.equal(res?.url, "http://127.0.0.1:18100");
    assert.equal(res?.version, "2.0.1");
    assert.equal(res?.password, "secret");
    assert.ok(res?.headers?.authorization?.startsWith("Basic "));
  });

  it("prefers the version the server reports", async () => {
    const res = await adoptRegisteredService(registration({ version: "2.0.0" }), async () => ({
      version: "2.0.4",
    }));
    assert.equal(res?.version, "2.0.4");
  });

  it("refuses a service that does not answer", async () => {
    assert.equal(await adoptRegisteredService(registration(), silent), undefined);
  });

  it("refuses a prerelease daemon, which the client cannot talk to", async () => {
    // The daemon reports its own prerelease version.
    assert.equal(
      await adoptRegisteredService(registration(), async () => ({ version: "0.0.0-beta-19059" })),
      undefined,
    );
    // A prerelease registration whose server reports nothing usable.
    assert.equal(
      await adoptRegisteredService(registration({ version: "0.0.0-beta-19059" }), async () => ({})),
      undefined,
    );
  });

  it("refuses when neither side reports a version", async () => {
    assert.equal(
      await adoptRegisteredService(registration({ version: undefined }), async () => ({ pid: 1 })),
      undefined,
    );
  });

  it("describes what it adopted, including the route", () => {
    assert.equal(
      describeCompat({ url: "http://127.0.0.1:1", version: "2.0.6", route: "/api/info" }),
      "http://127.0.0.1:1 (v2.0.6, adopted via /api/info)",
    );
    assert.equal(
      describeCompat({ url: "http://127.0.0.1:1", version: "2.0.1" }),
      "http://127.0.0.1:1 (v2.0.1)",
    );
  });
});

describe("httpServiceProbe", () => {
  /** A stub answering only the routes it is given; everything else 404s. */
  const routes = (
    table: Record<string, unknown>,
    capture?: { urls: string[]; headers?: unknown },
  ): typeof fetch =>
    (async (input: unknown, init?: { headers?: unknown }) => {
      const url = new URL(String(input));
      if (capture) {
        capture.urls.push(url.pathname);
        capture.headers = init?.headers;
      }
      const body = table[url.pathname];
      const found = Object.prototype.hasOwnProperty.call(table, url.pathname);
      return {
        ok: found,
        status: found ? 200 : 404,
        json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;

  const always = (res: unknown): typeof fetch =>
    (async () => {
      if (res instanceof Error) throw res;
      return res as Response;
    }) as unknown as typeof fetch;

  const response = (status: number, body: unknown): Response =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }) as unknown as Response;

  it("prefers /api/info, the 2.0.6 route", async () => {
    const probe = httpServiceProbe(routes({ "/api/info": { version: "2.0.6", pid: 9 } }));
    assert.deepEqual(await probe("http://127.0.0.1:18100"), {
      version: "2.0.6",
      pid: 9,
      route: "/api/info",
    });
  });

  it("adopts a 2.0.0 to 2.0.5 daemon that only answers /api/status", async () => {
    const probe = httpServiceProbe(routes({ "/api/status": { version: "2.0.5", pid: 7 } }));
    assert.deepEqual(await probe("http://127.0.0.1:18100"), {
      version: "2.0.5",
      pid: 7,
      route: "/api/status",
    });
  });

  it("adopts a pre-GA daemon that only answers /api/health", async () => {
    const probe = httpServiceProbe(
      routes({ "/api/health": { healthy: true, version: "2.0.1", pid: 5 } }),
    );
    assert.deepEqual(await probe("http://127.0.0.1:18100"), {
      version: "2.0.1",
      pid: 5,
      route: "/api/health",
    });
  });

  it("accepts a health answer without the healthy flag but with a version", async () => {
    const probe = httpServiceProbe(routes({ "/api/health": { version: "2.0.1" } }));
    assert.deepEqual(await probe("http://127.0.0.1:18100"), {
      version: "2.0.1",
      pid: undefined,
      route: "/api/health",
    });
  });

  it("keeps a reverse-proxy path prefix when probing", async () => {
    // The daemon may live under a prefix, and a bare `new URL("/api/info", url)`
    // would resolve against the origin and 404. The probe has to join the same
    // way the generated client does, or a proxied daemon looks dead.
    const capture: { urls: string[] } = { urls: [] };
    const probe = httpServiceProbe(
      routes({ "/opencode/api/info": { version: "2.0.19", pid: 42 } }, capture),
    );
    const answer = await probe("http://127.0.0.1:18100/opencode/");
    // `route` stays the probe's own name, not the prefixed path: it identifies
    // which generation answered, and the caller logs it.
    assert.deepEqual(answer, { version: "2.0.19", pid: 42, route: "/api/info" });
    assert.deepEqual(capture.urls, ["/opencode/api/info"]);
  });

  it("probes a prefix given without a trailing slash", async () => {
    const capture: { urls: string[] } = { urls: [] };
    const probe = httpServiceProbe(
      routes({ "/opencode/api/info": { version: "2.0.19", pid: 42 } }, capture),
    );
    await probe("http://127.0.0.1:18100/opencode");
    assert.deepEqual(capture.urls, ["/opencode/api/info"]);
  });

  it("still probes a root URL unchanged", async () => {
    const capture: { urls: string[] } = { urls: [] };
    const probe = httpServiceProbe(routes({ "/api/info": { version: "2.0.19", pid: 3 } }, capture));
    await probe("http://127.0.0.1:18100");
    assert.deepEqual(capture.urls, ["/api/info"]);
  });

  it("rejects an unauthenticated, unrelated or refused answer", async () => {
    assert.equal(await httpServiceProbe(routes({}))("http://x"), undefined);
    assert.equal(
      await httpServiceProbe(routes({ "/api/info": { hello: "world" } }))("http://x"),
      undefined,
    );
    assert.equal(await httpServiceProbe(always(response(401, {})))("http://x"), undefined);
    assert.equal(await httpServiceProbe(always(new Error("refused")))("http://x"), undefined);
  });

  it("tries the routes newest first and forwards the auth headers", async () => {
    const capture: { urls: string[]; headers?: unknown } = { urls: [] };
    const probe = httpServiceProbe(
      routes({ "/api/status": { version: "2.0.4", pid: 1 } }, capture),
    );
    await probe("http://127.0.0.1:18100", { authorization: "Basic abc" });
    assert.deepEqual(capture.urls, ["/api/info", "/api/status"]);
    assert.deepEqual(capture.headers, {
      accept: "application/json",
      authorization: "Basic abc",
    });
  });
});
