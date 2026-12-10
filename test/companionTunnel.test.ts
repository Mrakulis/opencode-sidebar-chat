import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { after, describe, it } from "node:test";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger } from "../src/companionCore";
import type { ListenConfig } from "../src/listenConfig";
import type { OpenTunnel, OpenTunnelOptions, OpenTunnelState } from "../src/opentunnel";

/**
 * The optional public tunnel changes one security-critical rule: a loopback bind
 * normally rejects any non-loopback `Host` (DNS-rebinding guard), but the tunnel
 * forwards to loopback while carrying its own `<id>.opentunnel.xyz` Host. These
 * tests pin the exception to exactly that hostname — and prove the tunnel URL
 * leads the dial list — without touching the network or the SDK.
 */

const USER = "opencode";
const PASS = "test-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");
const TUNNEL_HOST = "abc123def456.opentunnel.xyz";
const FOREIGN_HOST = "evil.example.com";

const silentLog: CompanionLogger = { info: () => {}, debug: () => {}, error: () => {} };

/** A stand-in for `OpenTunnelService` that attaches instantly. */
class FakeTunnel implements OpenTunnel {
  private state: OpenTunnelState = { state: "off" };
  private readonly listeners = new Set<(state: OpenTunnelState) => void>();
  readonly options: OpenTunnelOptions;

  constructor(options: OpenTunnelOptions) {
    this.options = options;
  }

  get current(): OpenTunnelState {
    return this.state;
  }

  onChange(listener: (state: OpenTunnelState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    this.update({ state: "on", hostname: TUNNEL_HOST, url: `https://${TUNNEL_HOST}` });
  }

  async stop(): Promise<void> {
    this.update({ state: "off" });
  }

  private update(next: OpenTunnelState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface Started {
  server: CompanionServer;
  url: string;
  cfg: ListenConfig;
  tunnel?: FakeTunnel;
}

async function startCompanion(tunnel: boolean): Promise<Started> {
  const port = await freePort();
  let built: FakeTunnel | undefined;
  const server = new CompanionServer({
    log: silentLog,
    discoverEndpoint: async () => undefined,
    endpointHeaders: () => ({}),
    tunnelHome: tmpdir(),
    openTunnel: (options) => {
      built = new FakeTunnel(options);
      return built;
    },
  });
  const cfg: ListenConfig = {
    enabled: true,
    hostname: "127.0.0.1",
    port,
    username: USER,
    password: PASS,
    cors: [],
    tunnel,
  };
  await server.start(cfg);
  return { server, url: `http://127.0.0.1:${port}`, cfg, tunnel: built };
}

/** GET /opencode2/health with an explicit Host header (fetch forbids Host). */
function getWithHost(url: string, host: string): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: "/opencode2/health",
        method: "GET",
        headers: { Host: host, Authorization: AUTH },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const running: CompanionServer[] = [];
after(async () => {
  await Promise.all(running.map((s) => s.stop().catch(() => undefined)));
});

describe("companion public tunnel", () => {
  it("forwards to loopback and leads the dial list", async () => {
    const { server, tunnel } = await startCompanion(true);
    running.push(server);

    assert.equal(tunnel?.options.target, `127.0.0.1:${server.activeListenConfig?.port}`);
    assert.equal(server.dialUrls[0]?.url, `https://${TUNNEL_HOST}`);
    assert.equal(server.dialUrls[0]?.kind, "tunnel");
    assert.equal(server.dialUrls[0]?.label, "Tunnel");
    // The tunnel makes the companion reachable even though the bind is loopback.
    assert.equal(server.dialReachable, true);
    assert.equal(server.tunnelState.state, "on");
  });

  it("reports the tunnel in /opencode2/health", async () => {
    const { server, url } = await startCompanion(true);
    running.push(server);

    const res = await fetch(`${url}/opencode2/health`, { headers: { Authorization: AUTH } });
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body.tunnel, { state: "on", url: `https://${TUNNEL_HOST}` });
  });

  it("accepts the tunnel hostname on a loopback bind", async () => {
    const { server, url } = await startCompanion(true);
    running.push(server);
    assert.equal(await getWithHost(url, TUNNEL_HOST), 200);
  });

  it("still rejects a foreign Host on a loopback bind", async () => {
    const { server, url } = await startCompanion(true);
    running.push(server);
    assert.equal(await getWithHost(url, FOREIGN_HOST), 403);
  });

  it("rejects any non-loopback Host when the tunnel is off", async () => {
    const { server, url, tunnel } = await startCompanion(false);
    running.push(server);
    assert.equal(tunnel, undefined);
    assert.equal(server.tunnelState.state, "off");
    assert.equal(server.dialUrls[0]?.kind, undefined);
    assert.equal(await getWithHost(url, TUNNEL_HOST), 403);
  });
});
