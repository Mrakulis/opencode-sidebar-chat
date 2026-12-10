/**
 * The login item's "is a companion already there?" probe.
 *
 * Split out of `./companionBoot` for one concrete reason: that module runs its
 * launcher at import time, so a unit test that imported it would write a
 * `last-attempt.json` into the source tree. These helpers are pure and take the
 * network only through `isCompanionServingAt`, which a test can drive against a
 * real loopback server.
 *
 * It exists because the login entry used to spawn unconditionally. At logon a
 * VS Code window is often already starting a host (or a peer login entry won
 * the race), so both processes bound the same second, one adopted the other's
 * port, and the user got two tray icons (measured 2026-11-03: 43 extras over 73
 * launches, bursts of up to six).
 */

import * as http from "node:http";

/**
 * Port the payload's host argv binds, or undefined when it names none.
 *
 * Read from argv rather than assumed, because a custom port is a setting: a
 * probe of the default port would miss the real host and spawn a duplicate.
 */
export function companionPortFromArgs(args: string[]): number | undefined {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== "--port") continue;
    const value = Number(args[i + 1]);
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
  }
  return undefined;
}

/** Bind address from the payload's host argv (the address the host will take). */
export function companionHostFromArgs(args: string[]): string {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "--host" && args[i + 1]) return args[i + 1] as string;
  }
  return "127.0.0.1";
}

/**
 * Address to probe for an existing host. A wildcard bind is not a dial target,
 * but the host answers on loopback as well, so that is what we dial.
 */
export function companionProbeAddress(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]")
    return "127.0.0.1";
  return trimmed;
}

/**
 * True when anything already answers the companion's health route.
 *
 * Any HTTP status counts, including the 401 from the auth gate: the only
 * question here is "is a companion already there?". Only a refused connection
 * or a timeout means the port is free.
 */
export function isCompanionServingAt(
  address: string,
  port: number,
  timeoutMs = 1_500,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const request = http.get(
      { host: address, port, path: "/opencode2/health", method: "GET", timeout: timeoutMs },
      (response) => {
        response.resume();
        done(true);
      },
    );
    request.on("timeout", () => {
      request.destroy();
      done(false);
    });
    request.on("error", () => done(false));
  });
}

/** The login-time duplicate check: spawn only when nothing answers. */
export async function existingCompanionProbe(args: string[]): Promise<boolean> {
  const port = companionPortFromArgs(args);
  // No readable port means we cannot prove a host is absent, and refusing to
  // spawn would be worse than the duplicate: keep the pre-existing behaviour.
  if (!port) return false;
  return isCompanionServingAt(companionProbeAddress(companionHostFromArgs(args)), port);
}
