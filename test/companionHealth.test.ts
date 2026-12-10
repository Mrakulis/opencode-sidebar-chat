import assert from "node:assert/strict";
import net from "node:net";
import { after, describe, it } from "node:test";
import {
  CompanionServer,
  probeCompanionHealth,
  probeCompanionHealthDetailed,
} from "../src/companionCore";
import type { CompanionLogger, CompanionHostDeps } from "../src/companionCore";
import type { ListenConfig } from "../src/listenConfig";

/**
 * The companion's `/opencode2/health` route is the phone's reconnect probe and
 * the extension's build check (`shouldReplaceHost`). Nothing asserted its JSON
 * contract, so a refactor could silently change what the phone parses.
 *
 * These tests drive the real `CompanionServer` over HTTP on a loopback port with
 * stubbed daemon discovery, which is what the audit (H1) asked for.
 */

const USER = "opencode";
const PASS = "test-secret";
const AUTH = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

const silentLog: CompanionLogger = {
  info: () => {},
  debug: () => {},
  error: () => {},
};

/** A port the OS just handed out and released, so the bind below cannot collide. */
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
}

async function startCompanion(
  discoverEndpoint: CompanionHostDeps["discoverEndpoint"],
  hostVersion = "1.2.3",
  deps: Pick<CompanionHostDeps, "startDaemon" | "daemonStartWaitMs" | "trayActive"> = {},
): Promise<Started> {
  const port = await freePort();
  const server = new CompanionServer({
    log: silentLog,
    discoverEndpoint,
    endpointHeaders: () => ({}),
    hostVersion,
    ...deps,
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
  return { server, url: `http://127.0.0.1:${port}`, cfg };
}

const running: CompanionServer[] = [];
after(async () => {
  await Promise.all(running.map((s) => s.stop().catch(() => undefined)));
});

describe("companion /opencode2/health contract", () => {
  it("requires auth", async () => {
    const { server, url } = await startCompanion(async () => undefined);
    running.push(server);

    const res = await fetch(`${url}/opencode2/health`);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /Basic/);
  });

  it("serves the phone-facing JSON contract with the daemon down", async () => {
    const { server, url } = await startCompanion(async () => undefined);
    running.push(server);

    const res = await fetch(`${url}/opencode2/health`, { headers: { Authorization: AUTH } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.companion, true);
    assert.equal(body.daemonUp, false);
    assert.equal(body.daemon, null);
    assert.equal(body.version, "1.2.3");
    assert.equal(body.bind, "127.0.0.1");
    assert.equal(typeof body.pid, "number");
    assert.equal(typeof body.port, "number");
    assert.equal(typeof body.startedAt, "number");
    assert.equal(typeof body.dialReachable, "boolean");
    assert.equal(typeof body.ptyChannels, "number");
    assert.ok(Array.isArray(body.dialUrls), "dialUrls must be an array");
  });

  it("reports the daemon up when discovery finds one", async () => {
    const { server, url } = await startCompanion(async () => ({ url: "http://127.0.0.1:9999" }));
    running.push(server);

    const res = await fetch(`${url}/opencode2/health`, { headers: { Authorization: AUTH } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    // The daemon is not really there; health only reports what discovery said.
    assert.equal(body.daemonUp, true);
    assert.equal(body.daemon, "http://127.0.0.1:9999");
  });

  it("rejects non-GET with an Allow header", async () => {
    const { server, url } = await startCompanion(async () => undefined);
    running.push(server);

    const res = await fetch(`${url}/opencode2/health`, {
      method: "POST",
      headers: { Authorization: AUTH },
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
  });
});

describe("companion health probe (host replacement)", () => {
  /**
   * The probe sits in the extension host and authenticates to its OWN companion
   * listener, so it must send the configured Basic credential. Without it the
   * route answers 401 and a detached background host reads as "in-process",
   * so an installed update never replaces it (seen live 2026-09-17).
   */
  it("authenticates and returns the payload", async () => {
    const { server, cfg } = await startCompanion(async () => undefined);
    running.push(server);

    const health = await probeCompanionHealth(cfg);
    assert.equal(health?.ok, true);
    assert.equal(health?.companion, true);
    assert.equal(health?.version, "1.2.3");
    assert.equal(typeof health?.pid, "number");
  });

  it("returns undefined for a wrong password", async () => {
    const { server, cfg } = await startCompanion(async () => undefined);
    running.push(server);

    const health = await probeCompanionHealth({ ...cfg, password: "not-the-password" });
    assert.equal(health, undefined);
  });

  /**
   * `undefined` used to mean three different things at once, and the panel read
   * every one of them as "another window" while Stop did nothing (the stop path
   * is gated on a 200). The detailed probe keeps the status so the reason can be
   * named: a 401 is a credential mismatch, a 404 is a build without the route.
   */
  it("keeps the status so a rejected probe is distinguishable from a dead port", async () => {
    const { server, cfg } = await startCompanion(async () => undefined);
    running.push(server);

    const ok = await probeCompanionHealthDetailed(cfg);
    assert.equal(ok.status, 200);
    assert.equal(ok.health?.ok, true);

    const rejected = await probeCompanionHealthDetailed({ ...cfg, password: "not-the-password" });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.health, undefined);

    // Nothing listening at all: no status, and no payload either.
    const empty = await probeCompanionHealthDetailed({ ...cfg, port: await freePort() });
    assert.equal(empty.status, undefined);
    assert.equal(empty.health, undefined);
  });

  it("reports whether the detached host has a tray icon", async () => {
    // A Linux desktop with no StatusNotifier host cannot draw the tray, and the
    // tray is the documented stop control for a background companion: the panel
    // has to be able to say that the control does not exist here.
    const { server, cfg } = await startCompanion(async () => undefined, "1.2.3", {
      trayActive: () => false,
    });
    running.push(server);

    const probe = await probeCompanionHealthDetailed(cfg);
    assert.equal(probe.health?.tray, false);
  });

  it("omits the tray field when the host has no tray at all (in-process)", async () => {
    const { server, cfg } = await startCompanion(async () => undefined);
    running.push(server);

    const probe = await probeCompanionHealthDetailed(cfg);
    assert.equal("tray" in (probe.health ?? {}), false);
  });
});

describe("companion daemon start route", () => {
  it("answers 503, not 502, when the started daemon never registers", async () => {
    // Discovery stays empty even after the starter resolves: the failure the
    // phone used to be told was a success (each tap stacking another daemon).
    // The status matters as much as the body: the Android app reads 502 as
    // `started = true` and 503 as `started = false`, so 502 would keep lying.
    const { server, url } = await startCompanion(async () => undefined, "1.2.3", {
      startDaemon: async () => {},
      daemonStartWaitMs: 50,
    });
    running.push(server);

    const res = await fetch(`${url}/opencode2/extension/start`, {
      method: "POST",
      headers: { Authorization: AUTH },
    });
    assert.equal(res.status, 503);
    assert.notEqual(res.status, 502); // the app's legacy "started" code
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.match(String(body.error), /did not register/);
    assert.equal(body.daemon, null);
  });

  it("answers 200 with the daemon url once discovery sees it", async () => {
    const { server, url } = await startCompanion(
      async () => ({ url: "http://127.0.0.1:9999" }),
      "1.2.3",
      {
        startDaemon: async () => {},
        daemonStartWaitMs: 50,
      },
    );
    running.push(server);

    const res = await fetch(`${url}/opencode2/extension/start`, {
      method: "POST",
      headers: { Authorization: AUTH },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.daemon, "http://127.0.0.1:9999");
  });
});
