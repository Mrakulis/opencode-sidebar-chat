import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger } from "../src/companionCore";
import { parseGoUsageForce } from "../src/companionUsageRoute";
import type { GoUsageState } from "../src/protocol";
import type { ListenConfig } from "../src/listenConfig";

/**
 * Contract test for the companion's Go usage route (`GET /opencode2/usage/go`).
 * Like `companionFs.test.ts` it drives the real `CompanionServer` over loopback
 * with the reader stubbed, so what is asserted is the wire shape the Android
 * app sees: status codes, the `GoUsageState` body, the memo bypass and the
 * "no key ever appears" rule.
 *
 * The reader itself is covered by `goUsage.test.ts`; this file is about the
 * transport, the auth gate above it and the app's older-companion reading
 * (a `404` means "this build has no such route").
 */

const USER = "opencode";
const PASS = "test-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const silentLog: CompanionLogger = {
  info: () => {},
  debug: () => {},
  error: () => {},
};

const OK_STATE: GoUsageState = {
  kind: "ok",
  checkedAt: 1_760_000_000_000,
  windows: {
    rolling: { percent: 1, status: "ok", resetsAt: 1_760_000_000_000 },
    weekly: { percent: 31 },
    monthly: { percent: 21 },
  },
};

/** Every call the route made, so `force` can be asserted per request. */
let calls: { force: boolean }[] = [];
let nextState: GoUsageState | (() => GoUsageState) = OK_STATE;

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

let server: CompanionServer;
let url = "";

function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url + pathname, {
    ...init,
    headers: { Authorization: AUTH, ...(init.headers ?? {}) },
  });
}

before(async () => {
  const port = await freePort();
  server = new CompanionServer({
    log: silentLog,
    discoverEndpoint: async () => undefined,
    endpointHeaders: () => ({}),
    hostVersion: "1.11.0",
    readGoUsage: async (deps) => {
      calls.push({ force: deps.force });
      return typeof nextState === "function" ? nextState() : nextState;
    },
  });
  const cfg: ListenConfig = {
    enabled: true,
    hostname: "127.0.0.1",
    port,
    username: USER,
    password: PASS,
    cors: [],
  };
  await server.start(cfg);
  url = `http://127.0.0.1:${port}`;
});

after(async () => {
  await server.stop().catch(() => undefined);
});

describe("companion usage/go", () => {
  it("serves the RPC's GoUsageState shape as 200 JSON, uncached", async () => {
    calls = [];
    nextState = OK_STATE;
    const res = await api("/opencode2/usage/go");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), OK_STATE);
    // No memo bypass unless the app's chip asks for one.
    assert.deepEqual(calls, [{ force: false }]);
  });

  it("answers 200 for kind:none, so a 404 keeps meaning 'older companion'", async () => {
    nextState = { kind: "none" };
    const res = await api("/opencode2/usage/go");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { kind: "none" });
  });

  it("carries an error state as 200 too, and never the key", async () => {
    nextState = {
      kind: "error",
      errorKind: "unauthorized",
      error: "OpenCode rejected the stored Go key. Sign in again with the CLI.",
    };
    const res = await api("/opencode2/usage/go");
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /unauthorized/);
    assert.doesNotMatch(text, /sk-|authorization|bearer/i);
  });

  it("takes ?force=1 and ?force=true as the refresh chip, and nothing else", async () => {
    nextState = OK_STATE;
    calls = [];
    await api("/opencode2/usage/go?force=1");
    await api("/opencode2/usage/go?force=true");
    await api("/opencode2/usage/go?force=0");
    await api("/opencode2/usage/go?force=");
    assert.deepEqual(calls, [{ force: true }, { force: true }, { force: false }, { force: false }]);
  });

  it("rejects a non-GET with 405 and an Allow of GET", async () => {
    const res = await api("/opencode2/usage/go", { method: "POST", body: "{}" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
  });

  it("sits behind the auth gate", async () => {
    const res = await fetch(`${url}/opencode2/usage/go`);
    assert.equal(res.status, 401);
  });

  it("answers an honest state rather than a 500 when the reader throws", async () => {
    nextState = () => {
      throw new Error("boom");
    };
    const res = await api("/opencode2/usage/go");
    assert.equal(res.status, 200);
    const body = (await res.json()) as GoUsageState;
    assert.equal(body.kind, "error");
    assert.equal(body.errorKind, "unreachable");
  });

  it("keeps the unknown-route 404 for the app's older-companion path", async () => {
    const res = await api("/opencode2/usage/rolling");
    assert.equal(res.status, 404);
  });
});

describe("parseGoUsageForce", () => {
  it("is true only for the documented spellings", () => {
    assert.equal(parseGoUsageForce("1"), true);
    assert.equal(parseGoUsageForce("true"), true);
    assert.equal(parseGoUsageForce("0"), false);
    assert.equal(parseGoUsageForce("yes"), false);
    assert.equal(parseGoUsageForce(""), false);
    assert.equal(parseGoUsageForce(null), false);
    assert.equal(parseGoUsageForce(undefined), false);
  });
});
