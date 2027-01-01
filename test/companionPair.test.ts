import assert from "node:assert/strict";
import http from "node:http";
import { after, describe, it } from "node:test";
import { startOwned } from "./companionHarness";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger } from "../src/companionCore";
import { expectedAuthHeader } from "../src/listenConfig";
import type { OpenTunnel, OpenTunnelState } from "../src/opentunnel";
import { pairToken, verifyPairToken } from "../src/pairing";

/**
 * Scan-to-pair, end to end over HTTP: the redeem route answers WITHOUT the
 * password, so these pin its guards (Host, single use, one indistinguishable
 * 401) and the fact that a redeemed token then opens the normal gate.
 */

const USER = "opencode";
const PASS = "pair-secret";
const AUTH = expectedAuthHeader(USER, PASS);
const TUNNEL_HOST = "abc123def456.opentunnel.xyz";

const silentLog: CompanionLogger = { info: () => {}, debug: () => {}, error: () => {} };

/** A stand-in for `OpenTunnelService` that attaches instantly. */
class FakeTunnel implements OpenTunnel {
  private state: OpenTunnelState = { state: "off" };
  private readonly listeners = new Set<(state: OpenTunnelState) => void>();
  get current(): OpenTunnelState {
    return this.state;
  }
  onChange(listener: (state: OpenTunnelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async start(): Promise<void> {
    this.set({ state: "on", hostname: TUNNEL_HOST, url: `https://${TUNNEL_HOST}` });
  }
  async stop(): Promise<void> {
    this.set({ state: "off" });
  }
  private set(next: OpenTunnelState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }
}

interface Started {
  server: CompanionServer;
  port: number;
}

async function startCompanion(tunnel = false): Promise<Started> {
  const started = await startOwned({
    configFor: (port) => ({
      enabled: true,
      hostname: "127.0.0.1",
      port,
      username: USER,
      password: PASS,
      cors: [],
      tunnel,
    }),
    serverFor: () =>
      new CompanionServer({
        log: silentLog,
        discoverEndpoint: async () => undefined,
        endpointHeaders: () => ({}),
        ...(tunnel ? { tunnelHome: process.cwd(), openTunnel: () => new FakeTunnel() } : {}),
      }),
  });
  return { server: started.server, port: started.port };
}

interface Res {
  status: number;
  json: unknown;
}

function req(
  port: number,
  method: string,
  path: string,
  opts: { host?: string; auth?: string; accept?: string } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.host) headers.Host = opts.host;
    if (opts.auth) headers.Authorization = opts.auth;
    if (opts.accept) headers.Accept = opts.accept;
    const r = http.request({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    r.on("error", reject);
    r.end();
  });
}

async function mint(port: number): Promise<{ code: string; expires_in: number; urls: string[] }> {
  const res = await req(port, "POST", "/opencode2/pair", { auth: AUTH });
  assert.equal(res.status, 200);
  return res.json as { code: string; expires_in: number; urls: string[] };
}

const running: CompanionServer[] = [];
after(async () => {
  await Promise.all(running.map((s) => s.stop().catch(() => undefined)));
});

describe("companion pairing", () => {
  it("requires auth to mint", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const res = await req(port, "POST", "/opencode2/pair");
    assert.equal(res.status, 401);
  });

  it("rejects expired, wrong-password and tampered pairing tokens", () => {
    const token = pairToken(PASS, 1_000_000);
    const [exp, sig] = token.split(".");
    assert.equal(verifyPairToken(token, PASS, 1_000_000), true);
    assert.equal(verifyPairToken(token, PASS, Number(exp) * 1000), false, "expired at its edge");
    assert.equal(verifyPairToken(token, "wrong-password", 1_000_000), false);
    const last = sig?.slice(-1) === "0" ? "1" : "0";
    assert.equal(verifyPairToken(`${exp}.${sig?.slice(0, -1)}${last}`, PASS, 1_000_000), false);
  });

  it("mints a short-lived, high-entropy code with dialable urls", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const minted = await mint(port);
    assert.match(minted.code, /^[A-Za-z0-9_-]{32,}$/);
    assert.equal(minted.expires_in, 300);
    assert.ok(minted.urls.length > 0);
    assert.ok(minted.urls[0]?.startsWith("http"));
  });

  it("redeems once without a password, then 401s the replay", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const { code } = await mint(port);

    const first = await req(port, "GET", `/opencode2/pair/${code}`, {
      accept: "application/json",
      auth: undefined,
    });
    assert.equal(first.status, 200);
    const body = first.json as { token: string; url: string; username: string };
    assert.equal(body.username, USER);
    assert.equal(body.url, `http://127.0.0.1:${port}`);
    assert.equal(verifyPairToken(body.token, PASS, Date.now()), true);

    const replay = await req(port, "GET", `/opencode2/pair/${code}`);
    assert.equal(replay.status, 401);
    assert.deepEqual(replay.json, { error: "invalid_code" });
  });

  it("gives an indistinguishable 401 for an unknown code", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const res = await req(port, "GET", `/opencode2/pair/${"z".repeat(32)}`);
    assert.equal(res.status, 401);
    assert.deepEqual(res.json, { error: "invalid_code" });
  });

  it("accepts the redeemed token as the Basic password", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const { code } = await mint(port);
    const redeemed = (await req(port, "GET", `/opencode2/pair/${code}`)).json as { token: string };

    const health = await req(port, "GET", "/opencode2/health", {
      auth: expectedAuthHeader(USER, redeemed.token),
    });
    assert.equal(health.status, 200);
    assert.equal((health.json as Record<string, unknown>).companion, true);
  });

  it("returns an https url when redeemed through the tunnel host", async () => {
    const { server, port } = await startCompanion(true);
    running.push(server);
    const { code } = await mint(port);
    const res = await req(port, "GET", `/opencode2/pair/${code}`, { host: TUNNEL_HOST });
    assert.equal(res.status, 200);
    assert.equal((res.json as { url: string }).url, `https://${TUNNEL_HOST}`);
  });

  it("lists paired devices and revokes one token without touching the password", async () => {
    const { server, port } = await startCompanion();
    running.push(server);
    const { code } = await mint(port);
    const redeemed = (await req(port, "GET", `/opencode2/pair/${code}`)).json as { token: string };
    const deviceId = redeemed.token.split(".")[1] ?? "";
    assert.match(deviceId, /^[0-9a-f]{32}$/);

    const listed = server.pairedDevices();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, deviceId);

    const before = await req(port, "GET", "/opencode2/health", {
      auth: expectedAuthHeader(USER, redeemed.token),
    });
    assert.equal(before.status, 200);

    assert.equal(server.revokePairedDevice(deviceId), true);
    const after = await req(port, "GET", "/opencode2/health", {
      auth: expectedAuthHeader(USER, redeemed.token),
    });
    assert.equal(after.status, 401);
    assert.deepEqual(server.pairedDevices(), []);

    // The master password still authenticates after a device is revoked.
    const password = await req(port, "GET", "/opencode2/health", { auth: AUTH });
    assert.equal(password.status, 200);
  });
});
