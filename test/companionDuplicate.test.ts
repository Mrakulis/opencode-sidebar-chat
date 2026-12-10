import assert from "node:assert/strict";
import net from "node:net";
import { after, describe, it } from "node:test";
import { CompanionServer } from "../src/companionCore";
import type { CompanionLogger } from "../src/companionCore";
import type { ListenConfig } from "../src/listenConfig";

/**
 * `ownsPort` is what tells the detached host "you are a duplicate, exit" from
 * "you are the companion" (see `src/companionMain.ts`). Before it existed, a
 * second host took the silent-reuse path, looked healthy through `isRunning`,
 * then wrote its own pid into `companion.json` and created a second tray icon.
 *
 * Live evidence: 2026-11-03 11:46:39 spawned three hosts, one bind, three
 * "companion host ready" lines and three tray icons.
 */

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

function makeServer(): CompanionServer {
  return new CompanionServer({
    log: silentLog,
    discoverEndpoint: async () => undefined,
    endpointHeaders: () => ({}),
    hostVersion: "9.9.9",
  });
}

function configFor(port: number): ListenConfig {
  return {
    enabled: true,
    hostname: "127.0.0.1",
    port,
    username: "opencode",
    password: "test-secret",
    cors: [],
  };
}

const running: CompanionServer[] = [];
after(async () => {
  await Promise.all(running.map((s) => s.stop().catch(() => undefined)));
});

describe("companion ownsPort", () => {
  it("is true for the server that actually bound the port", async () => {
    const port = await freePort();
    const owner = makeServer();
    running.push(owner);
    await owner.start(configFor(port));

    assert.equal(owner.isRunning, true);
    assert.equal(owner.ownsPort, true);
  });

  it("is false for a second server that adopts the live listener", async () => {
    const port = await freePort();
    const owner = makeServer();
    const duplicate = makeServer();
    running.push(owner, duplicate);

    await owner.start(configFor(port));
    await duplicate.start(configFor(port));

    // Adopting still counts as "running" (that is the in-process window case),
    // so the duplicate-exit decision cannot be based on `isRunning`.
    assert.equal(duplicate.isRunning, true);
    assert.equal(duplicate.ownsPort, false);
    assert.equal(owner.ownsPort, true);
    assert.equal(duplicate.url, `http://127.0.0.1:${port}`);
  });

  it("does not stay false after the owner stops and the port is free again", async () => {
    const port = await freePort();
    const owner = makeServer();
    const duplicate = makeServer();
    running.push(duplicate);

    await owner.start(configFor(port));
    await duplicate.start(configFor(port));
    await owner.stop();
    await duplicate.stop();

    const fresh = makeServer();
    running.push(fresh);
    await fresh.start(configFor(port));
    assert.equal(fresh.ownsPort, true);
  });
});
