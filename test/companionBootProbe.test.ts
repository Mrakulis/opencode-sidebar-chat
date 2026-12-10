import assert from "node:assert/strict";
import * as http from "node:http";
import net from "node:net";
import { after, describe, it } from "node:test";
import {
  companionHostFromArgs,
  companionPortFromArgs,
  companionProbeAddress,
  existingCompanionProbe,
  isCompanionServingAt,
} from "../src/companionBootProbe";

/**
 * The login entry used to spawn unconditionally, so at logon it raced the VS
 * Code windows (and any peer login entry) into the same port. These cover the
 * gate that now decides "something already answers, do not spawn", including
 * the argv parsing it depends on: a wrong port would read as "free" and spawn
 * the duplicate anyway.
 */

const ARGS = [
  "--host",
  "0.0.0.0",
  "--port",
  "12421",
  "--user",
  "opencode",
  "--settings",
  "/tmp/settings.json",
];

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const servers: http.Server[] = [];
after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

/** A loopback listener that answers any request with `status`. */
async function listener(status: number): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => {
    res.statusCode = status;
    res.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, port };
}

describe("companion boot duplicate probe", () => {
  it("reads the port and bind address out of the payload argv", () => {
    assert.equal(companionPortFromArgs(ARGS), 12421);
    assert.equal(companionHostFromArgs(ARGS), "0.0.0.0");
    assert.equal(companionPortFromArgs(["--host", "127.0.0.1"]), undefined);
    assert.equal(companionPortFromArgs(["--port", "not-a-number"]), undefined);
    assert.equal(companionPortFromArgs(["--port"]), undefined);
    assert.equal(companionHostFromArgs([]), "127.0.0.1");
  });

  it("dials loopback for a wildcard bind and the address otherwise", () => {
    assert.equal(companionProbeAddress("0.0.0.0"), "127.0.0.1");
    assert.equal(companionProbeAddress("::"), "127.0.0.1");
    assert.equal(companionProbeAddress(""), "127.0.0.1");
    assert.equal(companionProbeAddress(" 100.64.0.7 "), "100.64.0.7");
  });

  it("counts any HTTP answer as serving, including the auth gate", async () => {
    const { port } = await listener(401);
    assert.equal(await isCompanionServingAt("127.0.0.1", port), true);
  });

  it("treats a closed port as free", async () => {
    const port = await freePort();
    assert.equal(await isCompanionServingAt("127.0.0.1", port), false);
  });

  it("skips the spawn when a companion answers the payload's port", async () => {
    const { port } = await listener(200);
    const args = ["--host", "127.0.0.1", "--port", String(port)];
    assert.equal(await existingCompanionProbe(args), true);
  });

  it("spawns when the payload's port is free", async () => {
    const port = await freePort();
    const args = ["--host", "127.0.0.1", "--port", String(port)];
    assert.equal(await existingCompanionProbe(args), false);
  });

  it("spawns when the payload names no port (cannot prove anything is there)", async () => {
    assert.equal(await existingCompanionProbe(["--host", "127.0.0.1"]), false);
  });
});
