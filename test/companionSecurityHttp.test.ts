import assert from "node:assert/strict";
import * as http from "node:http";
import { after, describe, it } from "node:test";
import { freePort, startOwned } from "./companionHarness";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger, CompanionHostDeps } from "../src/companionCore";
import type { ListenConfig } from "../src/listenConfig";
import { AUTH_MAX_FAILURES } from "../src/companionSecurity";

const silentLog: CompanionLogger = { info: () => {}, debug: () => {}, error: () => {} };
const USER = "opencode";
const PASS = "a-long-test-password";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const running: CompanionServer[] = [];
after(async () => {
  await Promise.all(running.map((s) => s.stop().catch(() => undefined)));
});

async function start(
  over: Partial<ListenConfig>,
  deps: Partial<CompanionHostDeps> = {},
): Promise<{ server: CompanionServer; port: number; url: string }> {
  const started = await startOwned({
    configFor: (port) => ({
      enabled: true,
      hostname: "127.0.0.1",
      port,
      username: USER,
      password: PASS,
      cors: [],
      ...over,
    }),
    serverFor: () =>
      new CompanionServer({
        log: silentLog,
        discoverEndpoint: async () => undefined,
        endpointHeaders: () => ({}),
        ...deps,
      }),
  });
  running.push(started.server);
  return { server: started.server, port: started.port, url: started.url };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function request(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(port, method, path, headers, resolve);
    req.on("error", reject);
    req.end();
  });
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  resolve: (res: RawResponse) => void,
): http.ClientRequest {
  return http.request({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => {
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

describe("companion CORS policy", () => {
  it("never reflects a wildcard origin with credentials", async () => {
    const { port } = await start({ cors: ["*"] });
    const preflight = await request(port, "OPTIONS", "/opencode2/health", {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "x-attacker-header",
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], "*");
    assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
    assert.equal(
      preflight.headers["access-control-allow-headers"],
      "Content-Type, Authorization, X-OpenCode2-Voice",
    );

    const health = await request(port, "GET", "/opencode2/health", {
      Origin: "https://evil.example",
      Authorization: AUTH,
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers["access-control-allow-origin"], "*");
    assert.equal(health.headers["access-control-allow-credentials"], undefined);
  });

  it("ignores a wildcard when no password protects the API", async () => {
    const { port } = await start({ password: "", cors: ["*"] });
    const res = await request(port, "GET", "/opencode2/health", {
      Origin: "https://evil.example",
    });
    assert.equal(res.status, 403);
    const noOrigin = await request(port, "GET", "/opencode2/health");
    assert.equal(noOrigin.status, 200);
  });

  it("reflects only explicitly listed origins, with credentials", async () => {
    const { port } = await start({ cors: ["http://localhost:5173"] });
    const allowed = await request(port, "GET", "/opencode2/health", {
      Origin: "http://localhost:5173",
      Authorization: AUTH,
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(allowed.headers["access-control-allow-credentials"], "true");
    const denied = await request(port, "GET", "/opencode2/health", {
      Origin: "http://evil.test",
      Authorization: AUTH,
    });
    assert.equal(denied.status, 403);
  });
});

describe("companion auth throttling", () => {
  it("blocks a source after repeated failed logins and answers 429 with Retry-After", async () => {
    const { port } = await start({});
    const badAuth = "Basic " + Buffer.from(`${USER}:wrong`).toString("base64");
    for (let i = 0; i < AUTH_MAX_FAILURES; i++) {
      const res = await request(port, "GET", "/opencode2/health", { Authorization: badAuth });
      assert.equal(res.status, 401, `attempt ${i + 1}`);
    }
    const blocked = await request(port, "GET", "/opencode2/health", { Authorization: badAuth });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    // A correct credential still works while guesses from the same IP are
    // blocked, so an attacker behind the tunnel cannot lock the owner out.
    const correct = await request(port, "GET", "/opencode2/health", { Authorization: AUTH });
    assert.equal(correct.status, 200);
  });
});

describe("companion loopback-only generated password", () => {
  const TOKEN = "generated-loopback-token-0123456789abcdef";

  it("requires the generated token on a loopback bind", async () => {
    const { port } = await start({ password: TOKEN, generatedPassword: true });
    const anonymous = await request(port, "GET", "/opencode2/health");
    assert.equal(anonymous.status, 401);
    const auth = "Basic " + Buffer.from(`${USER}:${TOKEN}`).toString("base64");
    const ok = await request(port, "GET", "/opencode2/health", { Authorization: auth });
    assert.equal(ok.status, 200);
  });

  it("refuses a remote/tunnel bind that only has a generated token", async () => {
    const errors: string[] = [];
    const port = await freePort();
    const server = new CompanionServer({
      log: { ...silentLog, error: (message) => errors.push(message) },
      discoverEndpoint: async () => undefined,
      endpointHeaders: () => ({}),
    });
    try {
      await server.start({
        enabled: true,
        hostname: "0.0.0.0",
        port,
        username: USER,
        password: TOKEN,
        generatedPassword: true,
        cors: [],
      });
      assert.equal(server.isRunning, false);
      assert.ok(errors.some((line) => /without a password/.test(line)));
    } finally {
      await server.stop().catch(() => undefined);
    }
  });
});

describe("companion baseline security headers", () => {
  it("sets nosniff, frame denial, referrer policy and a restrictive CSP", async () => {
    const { port } = await start({});
    const res = await request(port, "GET", "/opencode2/health", { Authorization: AUTH });
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    assert.match(String(res.headers["content-security-policy"] ?? ""), /default-src 'none'/);
    assert.match(String(res.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);
  });
});
