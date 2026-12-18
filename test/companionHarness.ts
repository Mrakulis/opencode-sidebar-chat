import net from "node:net";
import type { CompanionServer } from "../src/companionCore";
import type { ListenConfig } from "../src/listenConfig";

/**
 * Shared test helpers for the companion suites.
 *
 * `freePort` alone has a race: the OS hands out a port, `close` releases it,
 * and a parallel test worker can take it before our server binds. `startOwned`
 * retries on a fresh port when the bind was adopted instead of owned.
 */

/** A port the OS just handed out and released. */
export async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export async function startOwned(options: {
  configFor(port: number): ListenConfig;
  serverFor(config: ListenConfig): CompanionServer;
}): Promise<{ server: CompanionServer; cfg: ListenConfig; port: number; url: string }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = await freePort();
    const cfg = options.configFor(port);
    const server = options.serverFor(cfg);
    await server.start(cfg);
    if (server.ownsPort) {
      return { server, cfg, port, url: `http://127.0.0.1:${port}` };
    }
    await server.stop().catch(() => undefined);
  }
  throw new Error("could not bind a companion test port after 8 attempts");
}
