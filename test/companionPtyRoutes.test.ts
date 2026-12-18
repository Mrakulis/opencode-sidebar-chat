import assert from "node:assert/strict";
import http from "node:http";
import { after, describe, it } from "node:test";
import { parsePtyRoute, type PtyChannelRegistry } from "../src/ptyChannel";
import { servePtyInput, servePtyStream, type PtyRouteDeps } from "../src/companionPtyRoutes";

/**
 * Wire contract for the companion terminal routes: cursor resume headers and
 * raw input. The pty channel is faked so no daemon is needed.
 */
describe("companion pty routes", () => {
  const servers: http.Server[] = [];
  after(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function startRoute(
    output: string,
    written: Buffer[],
  ): Promise<{ base: string; url: (path: string) => string }> {
    const data = Buffer.from(output);
    let readOnce = false;
    const channels = {
      has: () => true,
      attach: async () => ({ ok: true }),
      read: (_id: string, cursor?: number) => {
        if (readOnce) {
          return {
            data: Buffer.alloc(0),
            from: data.length,
            to: data.length,
            dropped: 0,
            closed: true,
            reconnected: false,
          };
        }
        readOnce = true;
        const from = cursor === undefined ? 0 : Math.min(cursor, data.length);
        return {
          data: data.subarray(from),
          from,
          to: data.length,
          dropped: 0,
          closed: true,
          reconnected: false,
        };
      },
      addReader: () => () => undefined,
      wait: async () => undefined,
      write: async (_id: string, bytes: Buffer) => {
        written.push(Buffer.from(bytes));
        return true;
      },
    } as unknown as PtyChannelRegistry;
    const deps: PtyRouteDeps = {
      log: { info: () => {}, debug: () => {}, error: () => {} },
      ptyChannels: channels,
      discoverEndpoint: async () => undefined,
      endpointHeaders: () => undefined,
    };
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      const route = parsePtyRoute(pathname);
      if (!route) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (route.action === "stream") {
        void servePtyStream(deps, req, res, route.ptyID);
      } else {
        void servePtyInput(deps, req, res, route.ptyID, () => undefined);
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;
    return { base, url: (p) => `${base}${p}` };
  }

  it("reads from cursor N and returns the tail with the contract headers", async () => {
    const { base, url } = await startRoute("hello world\n", []);
    const res = await fetch(url("/opencode2/pty/pty_1/stream?cursor=6"));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "world\n");
    assert.equal(res.headers.get("x-opencode2-cursor"), "6");
    assert.equal(res.headers.get("x-opencode2-dropped"), "0");
    assert.equal(res.headers.get("x-opencode2-closed"), "1");
    void base;
  });

  it("returns the whole tail when no cursor is given", async () => {
    const { url } = await startRoute("abc", []);
    const res = await fetch(url("/opencode2/pty/pty_1/stream"));
    assert.equal(await res.text(), "abc");
    assert.equal(res.headers.get("x-opencode2-cursor"), "0");
  });

  it("writes posted bytes into the channel", async () => {
    const written: Buffer[] = [];
    const { url } = await startRoute("", written);
    const res = await fetch(url("/opencode2/pty/pty_1/input"), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "ls -la\n",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, written: 7 });
    assert.equal(written.length, 1);
    assert.equal(written[0]?.toString("utf8"), "ls -la\n");
  });
});
