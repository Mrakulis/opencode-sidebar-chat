/**
 * Extension-owned listen server — the vscode-free core.
 *
 * This is the same server that used to live inside `./extensionServer`, split
 * out so it can run in three different hosts:
 *   1. the VS Code extension host (thin wrapper in `./extensionServer`),
 *   2. a detached background host process (`./companionMain`), which keeps the
 *      companion reachable after every VS Code window closes,
 *   3. plain node tests.
 *
 * Nothing here may import `vscode`. Anything the core needs from the
 * environment (the daemon endpoint, a daemon starter, logging, user-facing
 * popups, settings writes) is injected through `CompanionHostDeps`.
 *
 * All server I/O stays in the extension host or the companion process — the
 * webview never talks HTTP (see AGENTS.md, V2 API rules P0).
 */

import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import { timingSafeEqual } from "node:crypto";
import { Transform } from "node:stream";
import {
  AuthThrottle,
  corsDecision,
  isWeakCompanionPassword,
  MIN_COMPANION_PASSWORD_LENGTH,
} from "./companionSecurity";
import {
  serveFsDelete,
  serveFsMkdir,
  serveFsRead,
  serveFsRename,
  serveFsStat,
  serveFsWrite,
} from "./companionFileRoutes";
import { servePtyInput, servePtyStream, type PtyRouteDeps } from "./companionPtyRoutes";
import { serveGoUsage, type GoUsageReader } from "./companionUsageRoute";
import { parsePtyRoute, PtyChannelRegistry } from "./ptyChannel";
import type { PtySocket } from "./ptyBridge";
import {
  expectedAuthHeader,
  formatListenUrl,
  isLoopback,
  isSseRequest,
  isSseResponse,
  parseBasicAuth,
  parseHostHeader,
  SSE_HEARTBEAT_MS,
  SSE_PING,
  type ListenConfig,
} from "./listenConfig";
import { readGoUsage as readHostGoUsage, GO_AUTH_ENTRY, GO_CONSOLE_INTEGRATION } from "./goUsage";
import { prefixedApiUrl } from "./serviceCompat";
import { OpenTunnelService, type OpenTunnel, type OpenTunnelFactory } from "./opentunnel";
import {
  mintPairCode,
  pairTokenForDevice,
  pairTokenDeviceId,
  PAIR_CODE_TTL_MS,
  PAIR_PATH,
  verifyPairToken,
} from "./pairing";
import { PairDeviceStore, type PairedDevice } from "./pairDevices";
import {
  createVoiceState,
  drainVoiceQueue,
  matchVoiceRoute,
  mintDictationToken,
  mintVoiceToken,
  parseVoiceMintBody,
  serveVoiceRoute,
  type VoiceRouteDeps,
  type VoiceRouteState,
} from "./companionVoiceRoutes";
import { BodyTooLargeError, readJsonBody } from "./companionHttp";
import {
  DICTATE_TOKEN_PATH,
  VOICE_MODELS_PATH,
  VOICE_PENDING_PATH,
  VOICE_TOKEN_PATH,
  describeVoiceModels,
  parseDictationConfigBody,
  parseVoiceModelsAnswer,
  voiceCredentialProviders,
  type DictationConfig,
  type VoiceModelsAnswer,
  type VoiceQueueItem,
} from "./voice";

/**
 * One address the phone can actually dial, with a human label for its
 * interface (`Wi-Fi`, `tailscale0`, ...). `bind` stays the raw setting — this
 * is display-only expansion, never a second source of truth.
 */
export interface DialAddress {
  url: string;
  address: string;
  /** Interface name, or "loopback". */
  label: string;
  /**
   * Where this address comes from. `tunnel` marks the optional public
   * `@opentunnel` hostname, which is ranked first because it is the one that
   * works from anywhere. Absent on plain interface addresses.
   */
  kind?: "local" | "tunnel";
}

/** Minimal logger contract; satisfied by both `Log` and a host-local shim. */
export interface CompanionLogger {
  info(message: string): void;
  debug(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

/**
 * How long the Go usage route waits for the daemon's credential store when it
 * looks for the signed-in console session. A stopped or wedged daemon must not
 * hold the route open: the stored API key is still a valid fallback.
 */
const CONSOLE_SESSION_TIMEOUT_MS = 4_000;

export interface CompanionHostDeps {
  log: CompanionLogger;
  /** Current daemon endpoint, or undefined when none is running. */
  discoverEndpoint: () => Promise<{ url: string } | undefined>;
  /** Auth headers to inject upstream for that endpoint. */
  endpointHeaders: (endpoint: { url: string }) => Record<string, string> | undefined;
  /**
   * Absolute path of `resources/voice/index.html`. The voice page is a static
   * asset shipped with the extension, read on every load so an updated build
   * serves an updated page. Absent in tests that do not exercise the voice
   * routes, which then answer a clear 500 instead of throwing.
   */
  voicePagePath?: string;
  /** Absolute path of `resources/dictate/index.html` (2.6.0 transcription page). */
  dictatePagePath?: string;
  /** Start the shared background daemon (`<cli> serve --service`). */
  startDaemon?: () => Promise<void>;
  /**
   * How long `/opencode2/extension/start` waits for a started daemon to
   * register before answering 503. Injectable so tests do not wait 20s.
   */
  daemonStartWaitMs?: number;
  /** User-facing error surface (VS Code popup, or stderr in the host process). */
  notify?: (message: string) => void;
  /** Fired after the listener starts/stops, for status reporting. */
  onLifecycle?: () => void;
  /**
   * How long to keep retrying a bind whose address does not exist *yet*
   * (`EADDRNOTAVAIL`) — a mesh/VPN address assigned after logon, for instance.
   *
   * The detached host is started by the login item, often seconds or minutes
   * before Tailscale/NordMeshnet/Netbird has its address; without this it gave
   * up instantly and the companion never came up (seen live 2026-09-15). The
   * in-process case leaves this at 0: someone is watching the drawer, so a wrong
   * bind should report itself immediately rather than hang the click.
   */
  waitForAddressMs?: number;
  /** Version of the running build, reported by `/opencode2/health`. */
  hostVersion?: string;
  /** Absolute path of the running bundle, reported by `/opencode2/health`. */
  hostScript?: string;
  /**
   * Whether this process managed to create its tray icon, reported by
   * `/opencode2/health`.
   *
   * Absent on the in-process server (there is no tray there by design). A
   * detached host on a Linux desktop with no StatusNotifier host, or on a
   * headless box, cannot draw one — and without this the panel showed a
   * background companion whose only stop control (the tray) did not exist,
   * with nothing saying so.
   */
  trayActive?: () => boolean;
  /**
   * Opens a WebSocket to the daemon. Defaults to Node's global `WebSocket` with
   * the service headers, which is what both hosts use; injectable for tests.
   */
  openSocket?: (url: string, headers: Record<string, string>) => PtySocket;
  /**
   * Directory the optional public tunnel stores its identity under. Enables
   * the tunnel; when absent the listen config's `tunnel` flag does nothing.
   */
  tunnelHome?: string;
  /** Builds the tunnel client. Overridable so tests need no SDK or network. */
  openTunnel?: OpenTunnelFactory;
  /** Shared paired-device registry (file-backed in production, memory in tests). */
  pairDeviceStore?: PairDeviceStore;
  /**
   * Reads the OpenCode Go account figures, for `GET /opencode2/usage/go`. The
   * phone cannot read the host's `auth.json`, so the companion answers this
   * one route on its behalf. Defaults to the real reader in `./goUsage`;
   * injectable so route tests never touch credentials or the network.
   */
  readGoUsage?: GoUsageReader;
}

/**
 * The integration rows out of whatever envelope the daemon used.
 *
 * The generated client unwraps `{ data: [...] }`, and list routes have answered
 * a bare array as well across builds, so both are accepted rather than one being
 * assumed. A row without a string `id` is dropped: it cannot name a provider.
 */
function integrationRows(
  json: unknown,
): Array<{ id: string; connections: Array<{ type?: string; method?: string }> }> {
  const list: unknown[] = (() => {
    if (Array.isArray(json)) return json;
    if (typeof json !== "object" || json === null) return [];
    const record = json as { data?: unknown; integrations?: unknown };
    if (Array.isArray(record.integrations)) return record.integrations;
    if (Array.isArray(record.data)) return record.data;
    const nested = (record.data as { integrations?: unknown } | null | undefined)?.integrations;
    return Array.isArray(nested) ? nested : [];
  })();
  const rows: Array<{ id: string; connections: Array<{ type?: string; method?: string }> }> = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as { id?: unknown; connections?: unknown };
    if (typeof row.id !== "string" || !row.id) continue;
    const connections = Array.isArray(row.connections)
      ? row.connections.filter(
          (entry): entry is { type?: string; method?: string } =>
            typeof entry === "object" && entry !== null,
        )
      : [];
    rows.push({ id: row.id, connections });
  }
  return rows;
}

/** True when the address exists on a local interface right now. */
export function hasLocalAddress(
  address: string,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = osNetworkInterfaces(),
): boolean {
  const wanted = address.trim().toLowerCase();
  if (!wanted || wanted === "0.0.0.0" || wanted === "::") return true;
  for (const addrs of Object.values(interfaces)) {
    for (const info of addrs ?? []) {
      if (info.address.trim().toLowerCase() === wanted) return true;
    }
  }
  return false;
}

/** What one call to a running companion answered. */
interface CompanionAnswer {
  status: number;
  /** Parsed JSON body; undefined when the body was empty or unreadable. */
  body?: unknown;
}

/**
 * One HTTP call to a running companion, with the configured credential.
 *
 * Every probe and control call in this module used to hand-roll the same
 * skeleton — normalise a wildcard bind to loopback, add Basic auth, settle once,
 * timeout and destroy — four times over. One implementation means one place to
 * get the next timeout, address or IPv6 detail right.
 */
function companionRequest(
  cfg: ListenConfig,
  path: string,
  opts: {
    method: "GET" | "POST";
    timeoutMs: number;
    body?: unknown;
    /** Send the configured Basic credential. Default true. */
    auth?: boolean;
    /** Resolve for any HTTP answer instead of only a 200. */
    keepStatus?: boolean;
  },
): Promise<CompanionAnswer | undefined> {
  const rawHost = cfg.hostname.trim();
  // Both wildcard forms are bind directives, not reachable targets.
  const host =
    rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
      ? "127.0.0.1"
      : rawHost || "127.0.0.1";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if ((opts.auth ?? true) && cfg.password) {
    headers.Authorization = expectedAuthHeader(cfg.username, cfg.password);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: CompanionAnswer | undefined): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    let request: http.ClientRequest;
    try {
      request = http.request(
        {
          hostname: host,
          port: cfg.port,
          path,
          method: opts.method,
          timeout: opts.timeoutMs,
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (!opts.keepStatus && status !== 200) {
            res.resume();
            finish(undefined);
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            let body: unknown;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = undefined;
            }
            finish(body === undefined ? { status } : { status, body });
          });
          res.on("error", () => finish({ status }));
        },
      );
    } catch {
      finish(undefined);
      return;
    }
    request.on("error", () => finish(undefined));
    request.on("timeout", () => {
      try {
        request.destroy();
      } catch {}
      finish(undefined);
    });
    try {
      request.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
    } catch {
      finish(undefined);
    }
  });
}

/**
 * Silent cross-host reuse probe: true when *something* already answers on the
 * companion port (another VS Code window, or a detached global host started by
 * one). Any HTTP status — even 401 from our own auth gate — counts as
 * "served"; only refused/timeout counts as free. A `0.0.0.0` bind is probed
 * via loopback.
 */
export async function isCompanionServing(cfg: ListenConfig): Promise<boolean> {
  // No credential: the point is only "did anything answer?", and a 401 counts.
  const answer = await companionRequest(cfg, "/opencode2/health", {
    method: "GET",
    timeoutMs: 1500,
    auth: false,
  });
  return answer !== undefined;
}

/** Health payload as reported by the companion host (see `/opencode2/health`). */
export interface CompanionHealth {
  ok?: boolean;
  companion?: boolean;
  daemonUp?: boolean;
  daemon?: string | null;
  pid?: number;
  startedAt?: number | null;
  /** Build that is answering (absent on hosts older than 0.6.84). */
  version?: string | null;
  bind?: string;
  port?: number;
  dialUrls?: Array<{ url: string; address: string; label: string; kind?: "local" | "tunnel" }>;
  dialReachable?: boolean;
  /** Additive: the optional public tunnel's state (`off` when not configured). */
  tunnel?: { state: string; url?: string; error?: string };
  /**
   * Additive: whether the detached host has a live tray icon. `false` means
   * there is no tray control on this desktop, so the panel must offer the stop.
   */
  tray?: boolean;
  ptyChannels?: number;
}

/**
 * Read `/opencode2/health` from a live companion, optionally with auth. Unlike
 * `isCompanionServing` (which only answers "is anything there?" and deliberately
 * counts a 401 as served) this returns the payload, so the extension can tell a
 * detached host from an in-process listener, read its build, and adopt it.
 *
 * The health route sits behind the same Basic-auth gate as every other
 * `/opencode2/*` path, so the probe MUST send the configured credential. An
 * unauthenticated probe gets 401, which reads as "not a detached host" and left
 * a stale background companion serving forever (seen live 2026-09-17: a 1.0.1
 * host survived two installed updates because this probe never got a 200).
 */
export function probeCompanionHealth(
  cfg: ListenConfig,
  timeoutMs = 1500,
): Promise<CompanionHealth | undefined> {
  return probeCompanionHealthDetailed(cfg, timeoutMs).then((probe) => probe.health);
}

/**
 * What a health probe actually found: the HTTP status when anything answered,
 * and the parsed payload when it was a 200.
 */
export interface CompanionHealthProbe {
  /** Status of the answer; `undefined` when nothing answered at all. */
  status?: number;
  /** Parsed payload — present only for a 200 with a readable JSON body. */
  health?: CompanionHealth;
}

/**
 * The same probe as `probeCompanionHealth`, keeping the HTTP status.
 *
 * `undefined` used to mean three different things at once — nothing answered,
 * the auth gate rejected us (401), or the route does not exist on that build
 * (404) — and every one of them was reported to the user as "another window"
 * while Stop did nothing, because the stop path is gated on a 200. A caller
 * that has to explain *why* a running companion cannot be identified needs the
 * status, not a bare `undefined`.
 */
export function probeCompanionHealthDetailed(
  cfg: ListenConfig,
  timeoutMs = 1500,
): Promise<CompanionHealthProbe> {
  return companionRequest(cfg, "/opencode2/health", {
    method: "GET",
    timeoutMs,
    keepStatus: true,
  }).then((answer): CompanionHealthProbe => {
    if (!answer) return {};
    // A 200 with an unreadable body keeps the status and drops the payload, so
    // callers still know something is listening.
    const health =
      answer.body && typeof answer.body === "object" ? (answer.body as CompanionHealth) : undefined;
    return health ? { status: answer.status, health } : { status: answer.status };
  });
}

/** What `POST /opencode2/pair` returns: a single-use code and where to redeem it. */
export interface CompanionPairMint {
  code: string;
  /** Seconds the code stays valid. */
  expires_in: number;
  /** Dialable base URLs a QR can be built from (the tunnel leads when on). */
  urls: string[];
}

/** What `POST /opencode2/voice/token` returns. */
export interface CompanionVoiceMint {
  token: string;
  ttlMs: number;
}

/**
 * One authenticated JSON call to a running companion.
 *
 * Both voice calls the extension must make in global mode go through this: the
 * detached host owns the token state and the transcript queue, so the RPC has to
 * reach it over HTTP, with the configured credential, exactly like
 * `mintPairOverHttp`. A failure resolves `undefined` rather than throwing: the
 * caller decides what the user should be told.
 */
async function companionJsonCall(
  cfg: ListenConfig,
  path: string,
  method: "GET" | "POST",
  timeoutMs: number,
  body?: unknown,
): Promise<unknown | undefined> {
  const answer = await companionRequest(cfg, path, {
    method,
    timeoutMs,
    ...(body === undefined ? {} : { body }),
  });
  return answer?.body;
}

/** Mint a dictation token in the detached companion. */
export async function mintDictationOverHttp(
  cfg: ListenConfig,
  config: DictationConfig,
  timeoutMs = 4000,
): Promise<CompanionVoiceMint | undefined> {
  const parsed = await companionJsonCall(cfg, DICTATE_TOKEN_PATH, "POST", timeoutMs, config);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as { token?: unknown; ttlMs?: unknown };
  if (typeof record.token !== "string" || !record.token) return undefined;
  if (typeof record.ttlMs !== "number") return undefined;
  return { token: record.token, ttlMs: record.ttlMs };
}

/** Mint a voice token in the detached companion. */
export async function mintVoiceOverHttp(
  cfg: ListenConfig,
  session?: Record<string, unknown>,
  timeoutMs = 4000,
): Promise<CompanionVoiceMint | undefined> {
  const parsed = await companionJsonCall(
    cfg,
    VOICE_TOKEN_PATH,
    "POST",
    timeoutMs,
    session ? { session } : {},
  );
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as { token?: unknown; ttlMs?: unknown };
  if (typeof record.token !== "string" || !record.token) return undefined;
  if (typeof record.ttlMs !== "number") return undefined;
  return { token: record.token, ttlMs: record.ttlMs };
}

/** Drain what the voice page reported, from the detached companion. */
export async function drainVoiceOverHttp(
  cfg: ListenConfig,
  timeoutMs = 4000,
): Promise<VoiceQueueItem[] | undefined> {
  const parsed = await companionJsonCall(cfg, VOICE_PENDING_PATH, "GET", timeoutMs);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const items = (parsed as { items?: unknown }).items;
  return Array.isArray(items) ? (items as VoiceQueueItem[]) : undefined;
}

/**
 * Ask a running companion to mint a pairing code, over HTTP with the configured
 * credential.
 *
 * Global mode runs the companion in a detached process, so the extension host
 * cannot mint in that process's memory directly; the drawer's RPC uses this.
 * In-process mode mints on the object itself and never calls this.
 */
export async function mintPairOverHttp(
  cfg: ListenConfig,
  timeoutMs = 4000,
): Promise<CompanionPairMint | undefined> {
  const parsed = await companionJsonCall(cfg, "/opencode2/pair", "POST", timeoutMs, {});
  return isPairMint(parsed) ? parsed : undefined;
}

function isPairMint(value: unknown): value is CompanionPairMint {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.code === "string" &&
    typeof v.expires_in === "number" &&
    Array.isArray(v.urls) &&
    v.urls.every((u) => typeof u === "string")
  );
}

/**
 * How long to wait for a freshly started daemon to register before reporting
 * the start as failed. Mirrors `controller.waitForDiscovery` (30s) with a
 * shorter ceiling, because the phone is holding an HTTP request open meanwhile.
 */
const DAEMON_START_WAIT_MS = 20_000;

/** Poll discovery until the daemon registers after a start (bounded). */
async function waitForDaemonEndpoint(
  discoverEndpoint: () => Promise<{ url: string } | undefined>,
  timeoutMs = DAEMON_START_WAIT_MS,
): Promise<{ url: string } | undefined> {
  const deadline = Date.now() + timeoutMs;
  let delay = Math.min(400, timeoutMs);
  for (;;) {
    const endpoint = await discoverEndpoint();
    if (endpoint) return endpoint;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 1.7, 2000);
  }
}

/**
 * Expand a configured bind address into the URLs a phone can dial.
 *
 * `listenHostname` is the single source of truth (see AGENTS.md): a concrete
 * address passes through verbatim, and only the `0.0.0.0` wildcard is expanded
 * — because "0.0.0.0" is a bind directive, not something you can type into the
 * phone. Loopback yields a single candidate plus `reachable:false` so callers
 * can warn instead of handing over a dead URL.
 */
export function describeDialAddresses(
  hostname: string,
  port: number,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = osNetworkInterfaces(),
): { urls: DialAddress[]; reachable: boolean } {
  const host = hostname.trim() || "127.0.0.1";
  if (host !== "0.0.0.0" && host !== "::") {
    return {
      urls: [{ url: formatListenUrl(host, port), address: host, label: labelForHost(host) }],
      reachable: !isLoopback(host),
    };
  }
  // Wildcard: enumerate real addresses. Prefer IPv4 — it is what a phone on a
  // LAN or Tailscale tailnet can route to without extra configuration.
  const out: DialAddress[] = [];
  const seen = new Set<string>();
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const info of addrs ?? []) {
      if (info.internal) continue;
      // `family` is "IPv4" | "IPv6" on modern node, but the legacy numeric
      // form (4 | 6) still appears — normalize before comparing.
      const family = String(info.family);
      if (family !== "IPv4" && family !== "4") continue;
      const address = info.address;
      if (!address || seen.has(address)) continue;
      if (!isDialableAddress(address)) continue;
      seen.add(address);
      out.push({ url: formatListenUrl(address, port), address, label: name });
    }
  }
  // Best first: a CGNAT tailnet address works from anywhere, a private LAN
  // address works at home, anything else is a long shot. Without this the
  // primary row (and the tray's "copy this URL") was whatever the OS happened
  // to enumerate first — an unplugged adapter, typically.
  out.sort((a, b) => dialRank(a.address, a.label) - dialRank(b.address, b.label));
  return { urls: out, reachable: out.length > 0 };
}

/**
 * True when another device could plausibly reach this address.
 *
 * `os.networkInterfaces()` happily reports addresses nobody can dial: APIPA /
 * link-local (`169.254.0.0/16`, what a disconnected adapter falls back to —
 * including a Tailscale adapter that is not connected), loopback and
 * multicast/broadcast ranges. Advertising one of those as the phone's URL is
 * worse than saying nothing, so they are dropped.
 */
export function isDialableAddress(address: string): boolean {
  const octets = address.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return false; // "this network"
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // APIPA / link-local
  if (a >= 224) return false; // multicast + broadcast
  return true;
}

/**
 * Sort key for a dialable address: lower is more likely to work.
 *
 * A **mesh/VPN address wins**: Tailscale, NordMeshnet/NordLynx, Netbird,
 * ZeroTier and WireGuard addresses are reachable from anywhere, which is what a
 * phone needs. Interface *names* are a heuristic, not a truth — host-only and
 * virtual adapters (VirtualBox, VMware, Hyper-V, Docker, WSL) are reachable only
 * from this machine, so when a name looks virtual the address is pushed below
 * the real ones. Nothing is ever dropped for its name: the user can still see
 * and copy every candidate.
 */
export function dialRank(address: string, interfaceName = ""): number {
  const [a, b] = address.split(".").map((part) => Number(part)) as [number, number];
  const mesh =
    /tailscale|nordlynx|nordvpn|meshnet|netbird|zerotier|wireguard|openvpn|(^|\W)wg\d|tun\d|tap\d/i.test(
      interfaceName,
    );
  const virtual = /virtual|vmware|vbox|hyper-?v|docker|wsl|vethernet|bluetooth|loopback/i.test(
    interfaceName,
  );
  const cgnat = a === 100 && b >= 64 && b <= 127; // Tailscale/Netbird/Nord CGNAT
  const private4 = a === 10 || a === 192 || (a === 172 && b >= 16 && b <= 31);
  const tier = mesh ? 0 : cgnat ? 1 : private4 ? 2 : 3;
  return tier + (virtual ? 3 : 0);
}

/** Interface name for a concrete host; loopback and mDNS names get a label. */
function labelForHost(host: string): string {
  return isLoopback(host) ? "loopback" : host;
}

/** Split out so tests can inject a fake interface table. */
function osNetworkInterfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  return os.networkInterfaces();
}

/** Retry cadence while waiting for a configured bind address to appear. */
const ADDRESS_RETRY_MS = 2_000;

/** Cap on a request body forwarded to the daemon (connections are authenticated). */
const PROXY_BODY_LIMIT_BYTES = 64 * 1024 * 1024;

/** Baseline headers placed on every companion response before routing. */
function applyBaselineSecurityHeaders(res: http.ServerResponse): void {
  if (res.headersSent) return;
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
}

/**
 * The companion HTTP server: auth + CORS gate, extension-owned control routes,
 * and a streaming proxy to the local Opencode daemon.
 *
 * Lifecycle is serialized by `lifecycle` so concurrent start/stop calls (a
 * settings write landing while `companion.update` starts the server) cannot
 * race into double creation, spurious EADDRINUSE warnings or leaked listeners.
 */
export class CompanionServer {
  private server?: http.Server;
  private activeConfig?: ListenConfig;
  private activeUrl?: string;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private startedAt?: number;
  private reading: DialAddress[] = [];
  private readable = false;
  /** Optional public tunnel; owned by whichever host actually binds the port. */
  private tunnel?: OpenTunnel;
  /** Hostname the tunnel currently answers on, for the loopback Host gate. */
  private tunnelHost?: string;
  /** Live pairing codes: single-use, short TTL, in this process's memory. */
  private readonly pairCodes = new Map<string, { expiresAt: number }>();
  /**
   * Voice state (queue + spent tokens). Held on the instance so it lives in the
   * process that serves the routes, exactly like `pairCodes`: in global mode
   * that is the detached host, and the extension reaches it over HTTP.
   */
  private readonly voiceState: VoiceRouteState = createVoiceState();
  private readonly ptyChannels: PtyChannelRegistry;
  /** Per-source-IP failed Basic-auth limiter (process-local; one host owns the port). */
  private readonly authThrottle = new AuthThrottle();
  private readonly deviceStore: PairDeviceStore;

  constructor(private readonly deps: CompanionHostDeps) {
    this.deviceStore = deps.pairDeviceStore ?? new PairDeviceStore();
    // The daemon's pty is a WebSocket with no REST pair, so the companion owns
    // the socket and serves a resumable byte stream from it (ptyChannel.ts).
    this.ptyChannels = new PtyChannelRegistry({
      openSocket:
        deps.openSocket ??
        // Cast the constructor: the DOM `WebSocket` type has no options arg, but
        // Node's global (undici) accepts `{ headers }`. Both lib sets must compile.
        ((url, headers) =>
          new (WebSocket as unknown as new (u: string, options?: unknown) => unknown)(url, {
            headers,
          }) as unknown as PtySocket),
      endpoint: async () => {
        const endpoint = await this.deps.discoverEndpoint();
        if (!endpoint) return undefined;
        return { url: endpoint.url, headers: this.deps.endpointHeaders(endpoint) };
      },
      log: (message) => this.deps.log.debug(message),
    });
  }

  /** Dependency bundle for the extracted pty route module (see `companionPtyRoutes`). */
  private ptyRouteDeps(): PtyRouteDeps {
    return {
      log: this.deps.log,
      ptyChannels: this.ptyChannels,
      discoverEndpoint: () => this.deps.discoverEndpoint(),
      endpointHeaders: (endpoint) => this.deps.endpointHeaders(endpoint),
    };
  }

  /**
   * The daemon's own usage limits (`GET /api/experimental/usage/limits`, 2.2.0+),
   * for the Go usage route. `undefined` covers no daemon, an older daemon that
   * answers a bare 404, a timeout and a non-JSON body, and the reader then falls
   * back to the account endpoint exactly as it always did.
   */
  private async daemonUsageLimits(): Promise<unknown> {
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint) return undefined;
    const headers = this.deps.endpointHeaders(endpoint);
    try {
      const res = await fetch(prefixedApiUrl(endpoint.url, "/api/experimental/usage/limits"), {
        headers: { ...(headers ?? {}), accept: "application/json" },
        signal: AbortSignal.timeout(CONSOLE_SESSION_TIMEOUT_MS),
      });
      if (!res.ok) return undefined;
      return (await res.json()) as unknown;
    } catch {
      return undefined;
    }
  }

  /**
   * The signed-in OpenCode Console session's access token, for the Go usage
   * route (see `goUsage.ts` for why the session works there and why an expired
   * API key must not mask it).
   *
   * The detached host has no typed daemon client, so this is one small
   * authenticated GET against the daemon's own credential store. Everything
   * unexpected - no daemon, an older daemon without the route, not signed in -
   * answers `undefined`, and the reader falls back to the stored key.
   */
  private async daemonConsoleAccessToken(): Promise<string | undefined> {
    const rows = await this.daemonCredentials();
    const consoleRows = rows.filter((row) => row.integrationID === GO_CONSOLE_INTEGRATION);
    const chosen = consoleRows.find((row) => row.active === true) ?? consoleRows[0];
    const value = chosen?.value as { type?: unknown; access?: unknown } | undefined;
    if (value?.type !== "oauth" || typeof value.access !== "string") return undefined;
    const token = value.access.trim();
    return token.length > 0 ? token : undefined;
  }

  /**
   * The `opencode-go` API key from the daemon's credential store, for a machine
   * that uses a key and never signs in.
   *
   * Current daemons keep credentials in SQLite (`opencode.db` -> `credential`)
   * and stopped writing `auth.json` (MEASURED 2026-11-27: that file was four
   * months stale on this machine while the table was current), so reading only
   * that file is how a key-only machine reported `kind:"none"` and hid the Go
   * section. As narrow as `daemonConsoleAccessToken`: only the `opencode-go`
   * integration, only a `key` credential, only its key.
   */
  private async daemonGoKey(): Promise<string | undefined> {
    const rows = await this.daemonCredentials();
    const goRows = rows.filter((row) => row.integrationID === GO_AUTH_ENTRY);
    const chosen = goRows.find((row) => row.active === true) ?? goRows[0];
    const value = chosen?.value as { type?: unknown; key?: unknown } | undefined;
    if (value?.type !== "key" || typeof value.key !== "string") return undefined;
    const key = value.key.trim();
    return key.length > 0 ? key : undefined;
  }

  /** The daemon's stored credentials, or `[]`. Shared by the two narrow readers above. */
  private async daemonCredentials(): Promise<Array<Record<string, unknown>>> {
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint) return [];
    const headers = this.deps.endpointHeaders(endpoint);
    try {
      const res = await fetch(prefixedApiUrl(endpoint.url, "/api/credential"), {
        headers: { ...(headers ?? {}), accept: "application/json" },
        signal: AbortSignal.timeout(CONSOLE_SESSION_TIMEOUT_MS),
      });
      if (!res.ok) return [];
      const body = (await res.json()) as unknown;
      const data =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as { data?: unknown }).data
          : body;
      return Array.isArray(data)
        ? data.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
        : [];
    } catch {
      return [];
    }
  }

  get url(): string | undefined {
    return this.activeUrl;
  }

  get isRunning(): boolean {
    return !!this.server?.listening || !!this.activeUrl;
  }

  /**
   * True only when THIS instance really bound the port.
   *
   * `isRunning` is also true after the silent-reuse paths (`EADDRINUSE`, or a
   * probe that found a live companion), because an in-process window listener
   * should happily adopt a background host. The detached host is the opposite
   * case: adopting means it owns no socket at all, so it must not declare
   * itself the companion (see `./companionMain`).
   */
  get ownsPort(): boolean {
    return this.server?.listening === true;
  }

  /** Epoch ms when the listener came up; undefined while stopped. */
  get startedAtMs(): number | undefined {
    return this.startedAt;
  }

  /**
   * Phone-dialable URLs for the active bind. Empty when the bind is a wildcard
   * with no routable interface (fail closed rather than advertise `0.0.0.0`).
   */
  get dialUrls(): DialAddress[] {
    return this.reading;
  }

  /** False when the active bind cannot be reached by another device. */
  get dialReachable(): boolean {
    return this.readable;
  }

  get activeListenConfig(): ListenConfig | undefined {
    return this.activeConfig;
  }

  /** Current public-tunnel state, for the host's runtime file and `/health`. */
  get tunnelState(): { state: string; url?: string; error?: string } {
    const current = this.tunnel?.current;
    if (!current) return { state: "off" };
    return {
      state: current.state,
      ...(current.url ? { url: current.url } : {}),
      ...(current.error ? { error: current.error } : {}),
    };
  }

  start(config: ListenConfig): Promise<void> {
    const run = this.lifecycle.then(() => this.doStart(config));
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  stop(): Promise<void> {
    const run = this.lifecycle.then(() => this.doStop());
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  /**
   * Bind, waiting out an address that does not exist yet.
   *
   * `EADDRNOTAVAIL` is not a mistake to report at once: a companion bound to a
   * VPN address (Tailscale, WireGuard, corporate VPN) is started at logon,
   * where that address is often assigned seconds later. `EADDRINUSE` is
   * different — another host holds the port — and is left to the caller.
   */
  private async listenWithAddressWait(server: http.Server, cfg: ListenConfig): Promise<void> {
    const waitMs = this.deps.waitForAddressMs ?? 0;
    const deadline = Date.now() + waitMs;
    let announced = false;
    for (;;) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onListenError = (err: Error): void => reject(err);
          server.once("error", onListenError);
          server.listen(cfg.port, cfg.hostname, () => {
            server.off("error", onListenError);
            resolve();
          });
        });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const waitable = code === "EADDRNOTAVAIL" || code === "ENODEV";
        if (!waitable || Date.now() >= deadline) throw error;
        if (!announced) {
          announced = true;
          this.deps.log.info(
            `bind ${cfg.hostname}:${cfg.port} not available yet (${code}); waiting up to ` +
              `${Math.round(waitMs / 1000)}s for the interface`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, ADDRESS_RETRY_MS));
      }
    }
  }

  /** Adopt an existing listener on the configured port (no second bind). */
  private adoptServing(cfg: ListenConfig, reason: string): void {
    this.activeConfig = cfg;
    this.activeUrl = formatListenUrl(cfg.hostname, cfg.port);
    this.adoptDialAddresses(cfg);
    this.startedAt = Date.now();
    this.deps.log.debug(`Extension server ${reason} at ${this.activeUrl}`);
    this.deps.onLifecycle?.();
  }

  private async doStart(cfg: ListenConfig): Promise<void> {
    if (!cfg.enabled) {
      await this.doStop();
      return;
    }

    // Guard: 0.0.0.0 without a user password is refused (an auto-generated
    // loopback token only satisfies a loopback bind).
    if (!isLoopback(cfg.hostname) && (!cfg.password || cfg.generatedPassword)) {
      const msg = `Extension server refused to bind ${cfg.hostname}:${cfg.port} without a password. Set opencode2.server.listenPassword or use 127.0.0.1`;
      this.deps.log.error(msg);
      this.deps.notify?.(msg);
      await this.doStop();
      return;
    }

    // Guard: the public tunnel publishes even a loopback bind, so it needs a password too
    if (cfg.tunnel && (!cfg.password || cfg.generatedPassword)) {
      const msg = `Extension server refused to enable the public tunnel without a password. Set opencode2.server.listenPassword or disable the tunnel`;
      this.deps.log.error(msg);
      this.deps.notify?.(msg);
      await this.doStop();
      return;
    }

    // Short passwords still work, but warn where a network attacker could guess
    // them; the drawer also shows this warning before the server is started.
    if (
      !cfg.generatedPassword &&
      isWeakCompanionPassword(cfg.password) &&
      (!isLoopback(cfg.hostname) || cfg.tunnel)
    ) {
      this.deps.log.info(
        `companion password is shorter than the recommended ${MIN_COMPANION_PASSWORD_LENGTH} characters`,
      );
    }

    // If already running with same config, keep it
    if (
      this.server?.listening &&
      this.activeConfig &&
      this.activeConfig.hostname === cfg.hostname &&
      this.activeConfig.port === cfg.port &&
      this.activeConfig.username === cfg.username &&
      this.activeConfig.password === cfg.password &&
      !!this.activeConfig.generatedPassword === !!cfg.generatedPassword &&
      JSON.stringify(this.activeConfig.cors) === JSON.stringify(cfg.cors)
    ) {
      // Same listener; still reconcile the tunnel so toggling it in settings
      // (which lands here) attaches or detaches without rebinding the port.
      await this.syncTunnel(cfg);
      return;
    }

    await this.doStop();

    // Cross-host silent reuse: another host may already serve this port. Adopt
    // its URL instead of binding a second time (same port can't bind twice) —
    // no popup, just a debug log.
    if (await isCompanionServing(cfg)) {
      this.activeConfig = cfg;
      this.activeUrl = formatListenUrl(cfg.hostname, cfg.port);
      this.adoptDialAddresses(cfg);
      this.startedAt = Date.now();
      this.deps.log.debug(`Extension server already served at ${this.activeUrl}; reusing`);
      this.deps.onLifecycle?.();
      return;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res, cfg);
    });

    // requestTimeout bounds how long a client may take to send the request
    // (including its body); headersTimeout bounds the headers. The idle socket
    // timeout stays disabled so a long-running proxied request (an agent turn
    // waiting for the daemon) is not cut off; SSE streams carry the 15s `: ping`
    // heartbeat and set per-stream timeouts explicitly.
    server.requestTimeout = 300_000;
    server.headersTimeout = 60_000;
    server.keepAliveTimeout = 30_000;
    server.timeout = 0;
    server.on("connection", (socket) => {
      try {
        socket.setKeepAlive(true, 15_000);
        socket.setNoDelay(true);
      } catch {}
    });

    // Single notification path: there is no permanent handler during listen,
    // so a failed bind is logged + shown exactly once here before the
    // rejection surfaces to the caller (command progress / drawer).
    await this.listenWithAddressWait(server, cfg).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === "EADDRINUSE") {
        // Lost the race after the probe (two hosts starting together): adopt
        // the winner silently instead of warning + throwing.
        this.adoptServing(cfg, `port ${cfg.port} already in use; reusing existing host`);
        return;
      } else {
        this.deps.log.error(`Extension server error: ${err?.message ?? String(err)}`, err);
        this.deps.notify?.(`Extension server error: ${err?.message ?? String(err)}`);
      }
      throw err;
    });

    // EADDRINUSE adopt path above set activeUrl without a successful listen —
    // do not store the failed listener; the shared host serves the port.
    if (!server.listening) return;

    // Runtime errors after a successful listen.
    server.on("error", (err: NodeJS.ErrnoException) => {
      this.deps.log.error(`Extension server error: ${err.message}`, err);
      this.deps.notify?.(`Extension server error: ${err.message}`);
    });

    this.server = server;
    this.activeConfig = cfg;
    const url = formatListenUrl(cfg.hostname, cfg.port);
    this.activeUrl = url;
    this.startedAt = Date.now();
    this.adoptDialAddresses(cfg);
    this.deps.log.info(
      `Extension server listening at ${url} (auth: ${
        cfg.generatedPassword ? "local token" : cfg.password ? "password" : "none"
      })`,
    );
    // Attach the public tunnel (if configured) only after a real bind: this
    // host owns the port, so it is the one that may claim the route.
    await this.syncTunnel(cfg);
    for (const d of this.reading) this.deps.log.info(`  dialable: ${d.url} (${d.label})`);
    this.deps.onLifecycle?.();
  }

  /**
   * Recompute the addresses a phone could dial for the active bind.
   *
   * Called on start, on every health request and whenever the host notices the
   * interface table changed. A snapshot taken at start is what put a dead APIPA
   * address in front of users (`169.254.1.1 (Tailscale)` — the mesh adapter
   * before its tunnel came up) and never learned the working address later.
   */
  refreshDialAddresses(): DialAddress[] {
    const cfg = this.activeConfig;
    if (!cfg) return [];
    this.adoptDialAddresses(cfg);
    return this.reading;
  }

  private adoptDialAddresses(cfg: ListenConfig): void {
    const { urls, reachable } = describeDialAddresses(cfg.hostname, cfg.port);
    // The tunnel works from anywhere, so it leads even a tailnet address — but
    // only when it is actually attached; a pending/errored tunnel adds nothing.
    const tunnel = this.tunnelEntry();
    this.reading = tunnel ? [tunnel, ...urls] : urls;
    this.readable = reachable || !!tunnel;
  }

  /** The public tunnel as a dial entry, once it is attached. */
  private tunnelEntry(): DialAddress | undefined {
    const current = this.tunnel?.current;
    if (current?.state !== "on" || !current.url || !current.hostname) return undefined;
    return { url: current.url, address: current.hostname, label: "Tunnel", kind: "tunnel" };
  }

  /**
   * Reconcile the optional public tunnel with the active listen config.
   *
   * Only the host that actually bound the port owns the tunnel: a route belongs
   * to one bridge at a time, so a second host attaching the same route would be
   * rejected (`route_conflict`). Callers therefore only invoke this on the
   * owning path, never on the adopt path.
   */
  private async syncTunnel(cfg: ListenConfig): Promise<void> {
    if (!cfg.tunnel || !this.deps.tunnelHome) {
      await this.stopTunnel();
      this.refreshDialAddresses();
      return;
    }
    await this.startTunnel(cfg);
  }

  private async startTunnel(cfg: ListenConfig): Promise<void> {
    if (this.tunnel || !this.deps.tunnelHome) return;
    // 0.0.0.0 is a bind directive, not a reachable target: forward to loopback.
    const host = cfg.hostname.trim();
    const target = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const factory = this.deps.openTunnel ?? ((options) => new OpenTunnelService(options));
    const tunnel = factory({
      log: this.deps.log,
      home: this.deps.tunnelHome,
      target: `${target}:${cfg.port}`,
    });
    this.tunnel = tunnel;
    tunnel.onChange((state) => {
      this.tunnelHost = state.hostname;
      this.refreshDialAddresses();
      this.deps.onLifecycle?.();
    });
    await tunnel.start();
    this.tunnelHost = tunnel.current.hostname;
    this.refreshDialAddresses();
    this.deps.onLifecycle?.();
  }

  private async stopTunnel(): Promise<void> {
    const tunnel = this.tunnel;
    this.tunnel = undefined;
    this.tunnelHost = undefined;
    if (!tunnel) return;
    await tunnel.stop().catch((error) => this.deps.log.debug("tunnel stop failed", error));
  }

  /**
   * Mint a voice token (see `companionVoiceRoutes.ts`): ten minutes of life, one
   * session, keyed by the companion password. Same placement rule as `mintPair`,
   * so the extension calls this in-process or, in global mode, over
   * `POST /opencode2/voice/token` in the detached host.
   */
  mintVoice(session?: Record<string, unknown>): CompanionVoiceMint {
    return mintVoiceToken(
      { password: this.activeConfig?.password ?? "", state: this.voiceState },
      session,
    );
  }

  /** Mint a purpose-bound dictation token carrying the chosen model. */
  mintDictation(config: DictationConfig): CompanionVoiceMint {
    return mintDictationToken(
      { password: this.activeConfig?.password ?? "", state: this.voiceState },
      config,
    );
  }

  /**
   * Drain what the voice page reported. Draining, not reading, so a poll that
   * repeats (or an extension reload) cannot insert the same transcript into the
   * composer twice.
   */
  drainVoice(): VoiceQueueItem[] {
    return drainVoiceQueue({ state: this.voiceState });
  }

  /**
   * The engines a native client may start.
   *
   * First read the daemon's own list (`GET /api/experimental/voice/models`,
   * 2.1.3+): it knows every engine its broker can start, including ones this
   * build's table predates, and it resolves availability itself, so one request
   * answers everything. Only when that route is absent (an older daemon answers
   * 404) or unusable do we fall back to the integration read plus the local
   * `VOICE_ENGINES` table, which is what the route answered before 2.1.3.
   *
   * Both calls use the daemon's own credential; neither passes one through.
   */
  private async voiceModels(): Promise<{ status: number; body: unknown }> {
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint) {
      return {
        status: 503,
        body: {
          _tag: "ServiceUnavailableError",
          message:
            "No local OpenCode service is running. Start it from the extension or the companion, then try again.",
        },
      };
    }
    const headers: Record<string, string> = { accept: "application/json" };
    const auth = this.deps.endpointHeaders(endpoint);
    if (auth?.authorization) headers.authorization = auth.authorization;
    try {
      const answer = await this.daemonVoiceModels(endpoint.url, headers);
      if (answer.models.length > 0) {
        return {
          status: 200,
          body: describeVoiceModels({
            credentialedProviders: [],
            daemon: answer,
          }),
        };
      }
      const response = await fetch(prefixedApiUrl(endpoint.url, "/api/integration"), { headers });
      if (!response.ok) {
        return {
          status: 502,
          body: {
            _tag: "ServiceUnavailableError",
            message: `The OpenCode service answered ${response.status} for its integrations, so voice availability cannot be read right now.`,
          },
        };
      }
      const json: unknown = await response.json();
      return {
        status: 200,
        body: describeVoiceModels({
          credentialedProviders: voiceCredentialProviders(integrationRows(json)),
        }),
      };
    } catch (error) {
      this.deps.log.error("voice models read failed", error);
      return {
        status: 502,
        body: {
          _tag: "ServiceUnavailableError",
          message: "The companion could not reach the OpenCode service.",
        },
      };
    }
  }

  /**
   * The daemon's own engine list, or an empty list when it does not serve the
   * route (pre-2.1.3, which answers 404) or answers something unparseable. A
   * 404 is the expected fallback, not a failure worth surfacing: the caller then
   * reads integrations instead.
   */
  private async daemonVoiceModels(
    baseUrl: string,
    headers: Record<string, string>,
  ): Promise<VoiceModelsAnswer> {
    try {
      const response = await fetch(prefixedApiUrl(baseUrl, "/api/experimental/voice/models"), {
        headers,
      });
      if (!response.ok) {
        if (response.status !== 404) {
          this.deps.log.info(
            `voice: the daemon answered ${response.status} for its engine list; using the local table`,
          );
        }
        return { models: [] };
      }
      return parseVoiceModelsAnswer(await response.json());
    } catch (error) {
      this.deps.log.info(
        `voice: the daemon's engine list was unreachable; using the local table (${String(error)})`,
      );
      return { models: [] };
    }
  }

  /** The voice routes' dependencies, with the daemon forward bound. */
  private voiceRouteDeps(): VoiceRouteDeps {
    return {
      password: this.activeConfig?.password ?? "",
      pagePath: this.deps.voicePagePath ?? "",
      ...(this.deps.dictatePagePath ? { dictatePagePath: this.deps.dictatePagePath } : {}),
      state: this.voiceState,
      forward: (path, body) => this.forwardVoiceSession(path, body),
      log: this.deps.log,
    };
  }

  /**
   * Broker the page's one request to the daemon and hand its answer back
   * verbatim, status included. The daemon's 400 and 503 bodies are the most
   * precise thing a user can be shown ("voice needs a stored OpenAI key; ChatGPT
   * sign-in cannot start voice sessions"), so nothing here rewrites them. The
   * provider key never enters this path: the daemon uses it, the page gets a
   * transport.
   */
  private async forwardVoiceSession(
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint) {
      return {
        status: 502,
        body: {
          _tag: "ServiceUnavailableError",
          message:
            "No local OpenCode service is running. Start it in VS Code, then reopen the voice link.",
        },
      };
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    const auth = this.deps.endpointHeaders(endpoint);
    if (auth?.authorization) headers.authorization = auth.authorization;
    try {
      const response = await fetch(prefixedApiUrl(endpoint.url, path), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        // A non-JSON body means a proxy or a build older than the route; pass
        // the reason on as a message rather than losing it in a generic error.
        parsed = {
          _tag: "ServiceUnavailableError",
          message: text.slice(0, 400) || `HTTP ${response.status}`,
        };
      }
      return { status: response.status, body: parsed };
    } catch (error) {
      this.deps.log.error("voice session forward failed", error);
      return {
        status: 502,
        body: {
          _tag: "ServiceUnavailableError",
          message: "The companion could not reach the OpenCode service.",
        },
      };
    }
  }

  /**
   * Mint a single-use pairing code.
   *
   * The drawer calls this through the `companion.pair` RPC; in global mode the
   * RPC reaches the detached host over `POST /opencode2/pair`, which calls this
   * same method, so the code always lives in the process that can redeem it.
   */
  mintPair(now = Date.now()): CompanionPairMint {
    for (const [code, entry] of this.pairCodes) {
      if (entry.expiresAt <= now) this.pairCodes.delete(code);
    }
    const code = mintPairCode();
    this.pairCodes.set(code, { expiresAt: now + PAIR_CODE_TTL_MS });
    return {
      code,
      expires_in: Math.round(PAIR_CODE_TTL_MS / 1000),
      urls: this.refreshDialAddresses().map((d) => d.url),
    };
  }

  /**
   * Redeem a pairing code, once.
   *
   * The entry is consumed whether or not it was still valid, so a replay can
   * never succeed. `rawHost` keeps the port; the scheme is `https` only for our
   * own tunnel, which terminates TLS locally and forwards plain HTTP.
   */
  private redeemPair(
    code: string,
    rawHost: string,
    tunneled: boolean,
    now: number,
    label?: string,
  ): { token: string; url: string; username: string } | undefined {
    const cfg = this.activeConfig;
    if (!cfg) return undefined;
    const entry = this.pairCodes.get(code);
    if (!entry) return undefined;
    this.pairCodes.delete(code);
    if (entry.expiresAt <= now) return undefined;
    const device = this.deviceStore.issue(now, label);
    this.deps.log.info("pairing: code redeemed");
    return {
      token: pairTokenForDevice(cfg.password, device.id, now),
      url: `${tunneled ? "https" : "http"}://${rawHost}`,
      username: cfg.username,
    };
  }

  /** Devices currently paired (new-format tokens); legacy tokens are not listed. */
  pairedDevices(now = Date.now()): PairedDevice[] {
    return this.deviceStore.list(now);
  }

  /** Revoke one paired device; its token stops authenticating immediately. */
  revokePairedDevice(id: string, now = Date.now()): boolean {
    const revoked = this.deviceStore.revoke(id, now);
    if (revoked) this.deps.log.info(`pairing: device revoked (${id})`);
    return revoked;
  }

  /** The static password OR a valid pairing token may open the gate. */
  private isAuthorized(req: http.IncomingMessage, cfg: ListenConfig): boolean {
    const auth = req.headers.authorization as string | undefined;
    const expected = expectedAuthHeader(cfg.username, cfg.password);
    const a = Buffer.from(auth ?? "");
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
    const parsed = parseBasicAuth(auth);
    if (!parsed || parsed.username !== cfg.username) return false;
    const now = Date.now();
    if (!verifyPairToken(parsed.password, cfg.password, now)) return false;
    const deviceId = pairTokenDeviceId(parsed.password);
    // Legacy `<exp>.<hmac>` tokens have no device id and stay valid until expiry
    // or a password change. New tokens must still be in the active registry.
    return deviceId === undefined || this.deviceStore.isActive(deviceId, now);
  }

  private async doStop(): Promise<void> {
    // Terminal channels hold sockets to the daemon; close them first so a
    // stopped companion leaves no attached reader or upstream socket behind.
    this.ptyChannels.closeAll();
    // A fresh listener starts with a clean auth-failure slate.
    this.authThrottle.reset();
    // Detach the public tunnel too: a stopped companion must not keep publishing
    // a hostname that forwards to a port nobody serves.
    await this.stopTunnel();
    const s = this.server;
    this.server = undefined;
    this.activeUrl = undefined;
    this.activeConfig = undefined;
    this.startedAt = undefined;
    this.reading = [];
    this.readable = false;
    if (!s) return;
    await new Promise<void>((resolve) => {
      try {
        s.close(() => resolve());
      } catch {
        resolve(); // not running (e.g. closed before listen resolved)
      }
      // force close after 2s
      setTimeout(() => {
        try {
          s.closeAllConnections?.();
        } catch {}
        resolve();
      }, 2000).unref?.();
    });
    this.deps.log.info("Extension server stopped");
    this.deps.onLifecycle?.();
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    cfg: ListenConfig,
  ): Promise<void> {
    try {
      applyBaselineSecurityHeaders(res);
      await this.handleRequestInner(req, res, cfg);
    } catch (e) {
      // Never leave a request hanging: an unexpected throw (e.g. a malformed
      // discovery URL) used to become an unhandled rejection + dead socket.
      this.deps.log.error("extensionServer request handler failed", e);
      if (!res.headersSent) {
        const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
        const policy = corsDecision(cfg.cors, origin, !!cfg.password);
        if (policy.allowed) {
          if (policy.wildcard) {
            res.setHeader("Access-Control-Allow-Origin", "*");
          } else if (policy.reflectOrigin) {
            res.setHeader("Access-Control-Allow-Origin", policy.reflectOrigin);
            res.setHeader("Access-Control-Allow-Credentials", "true");
          }
          res.setHeader("Vary", "Origin");
        }
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal server error");
      } else {
        try {
          res.end();
        } catch {}
      }
    }
  }

  private async handleRequestInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    cfg: ListenConfig,
  ): Promise<void> {
    // Host header validation first: a DNS-rebinding request resolves to this
    // port but arrives with a foreign Host and NO Origin header, which the
    // Origin gate below cannot catch. HTTP/1.1 requires Host; loopback binds
    // must see a loopback host. Non-loopback binds (password mandatory)
    // accept any Host — LAN/Tailscale names are legitimate there and the
    // Basic auth gates them.
    const hostHeader = parseHostHeader(req.headers.host);
    if (!hostHeader) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing Host header");
      return;
    }
    if (isLoopback(cfg.hostname) && !isLoopback(hostHeader)) {
      // A loopback bind must reject a foreign Host (DNS rebinding). The one
      // exception is our own public tunnel: it forwards to loopback but carries
      // its `<id>.opentunnel.xyz` Host, which would otherwise 403 every phone
      // request. Only that exact hostname is allowed.
      const tunnelHost = this.tunnelHost?.toLowerCase();
      if (!tunnelHost || hostHeader.toLowerCase() !== tunnelHost) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Suspicious Host header (possible DNS rebinding)");
        return;
      }
    }

    const pathname = (req.url ?? "/").split("?")[0] ?? "/";

    // Pairing redeem: the ONE route that answers without the password, so it
    // sits after the Host guard (DNS rebinding) and before the Origin and auth
    // gates. A high-entropy, single-use code with a 5-minute TTL is what
    // protects it, not the gate. The code is never logged.
    if (pathname.startsWith(PAIR_PATH)) {
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
        res.end("Method Not Allowed: GET /opencode2/pair/{code}");
        return;
      }
      const code = pathname.slice(PAIR_PATH.length);
      const rawHost = (req.headers.host ?? "").trim();
      const tunneled =
        !!this.tunnelHost && hostHeader.toLowerCase() === this.tunnelHost.toLowerCase();
      const userAgent =
        typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
      const redeemed = this.redeemPair(code, rawHost, tunneled, Date.now(), userAgent);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      // One indistinguishable body for unknown AND replayed codes.
      res.writeHead(redeemed ? 200 : 401);
      res.end(JSON.stringify(redeemed ?? { error: "invalid_code" }));
      return;
    }

    // CORS preflight handling. A wildcard is NEVER reflected with credentials:
    // listed origins get an exact credentialed reflection, a wildcard gets
    // literal `*` without credentials and only while a password gates the API.
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const cors = corsDecision(cfg.cors, origin, !!cfg.password);
    const corsAllowed = cors.allowed;

    const setCorsHeaders = (): void => {
      if (!cors.allowed) return;
      if (cors.wildcard) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.removeHeader("Access-Control-Allow-Credentials");
      } else if (cors.reflectOrigin) {
        res.setHeader("Access-Control-Allow-Origin", cors.reflectOrigin);
        res.setHeader("Access-Control-Allow-Credentials", "true");
      }
      res.setHeader("Vary", "Origin");
    };

    // Voice page routes. The optional voice feature runs in a real browser (a
    // VS Code webview has no microphone), and a browser cannot send the
    // companion's Basic password on a top-level navigation, so these routes are
    // authorised by a short-lived single-use token instead and therefore sit
    // BEFORE the gate, exactly like the pairing redeem above. They sit before the
    // Origin gate too, because the page's own same-origin POSTs would otherwise
    // need the caller's origin in `cors`; `sameOrigin()` inside the route module
    // is the equivalent guard. Opt-in by construction: nothing calls these
    // unless the user turned voice on and opened the page.
    const voiceRoute = pathname ? matchVoiceRoute(pathname) : undefined;
    if (voiceRoute) {
      await serveVoiceRoute(this.voiceRouteDeps(), voiceRoute, req, res, setCorsHeaders);
      return;
    }

    if (req.method === "OPTIONS") {
      setCorsHeaders();
      if (corsAllowed) {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        // Fixed allowlist: never echo arbitrary Access-Control-Request-Headers.
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Authorization, X-OpenCode2-Voice",
        );
        // Cache preflight so browser clients stop re-preflighting every request.
        res.setHeader("Access-Control-Max-Age", "600");
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // Browser "simple requests" (GET / text/plain POST) skip preflight, so an
    // Origin we did not allow must never be proxied — the daemon auth is
    // injected here server-side and CORS alone only blocks reading responses.
    if (origin && !corsAllowed) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Origin not allowed");
      return;
    }

    // Auth: the static password OR a valid pairing token, both timing-safe.
    // Failed attempts are throttled per source IP and blocked sources get 429
    // with Retry-After on further wrong guesses. A CORRECT credential is still
    // accepted while an IP is blocked so a guessing attacker behind the public
    // tunnel cannot lock the owner's own health probes or phone out.
    if (cfg.password) {
      const clientIp = req.socket.remoteAddress ?? "unknown";
      const now = Date.now();
      const retryMs = this.authThrottle.retryAfterMs(clientIp, now);
      if (this.isAuthorized(req, cfg)) {
        this.authThrottle.succeed(clientIp);
      } else if (retryMs > 0) {
        const seconds = Math.max(1, Math.ceil(retryMs / 1000));
        this.deps.log.info(`companion auth throttled from ${clientIp} (retry after ${seconds}s)`);
        setCorsHeaders();
        res.setHeader("Retry-After", String(seconds));
        res.writeHead(429, { "Content-Type": "text/plain" });
        res.end("Too many failed authentication attempts");
        return;
      } else {
        this.authThrottle.fail(clientIp, now);
        this.deps.log.info(`companion auth failed from ${clientIp}`);
        setCorsHeaders();
        res.setHeader("WWW-Authenticate", 'Basic realm="OpenCode"');
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
    }

    // Extension-owned control routes (handled locally, not proxied)
    // Lets the phone start the daemon the same way the Start button does.
    // Mint a pairing code (authenticated): the drawer's RPC calls this, and in
    // global mode the RPC reaches the detached host through this same route.
    if (pathname === DICTATE_TOKEN_PATH) {
      if (req.method !== "POST") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST" });
        res.end(`Method Not Allowed: POST ${DICTATE_TOKEN_PATH}`);
        return;
      }
      setCorsHeaders();
      let minted: { token: string; ttlMs: number } | undefined;
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const config = parseDictationConfigBody(body);
        if (!config) {
          res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(
            JSON.stringify({
              _tag: "InvalidRequestError",
              message: "A dictation token needs a model { providerID, id }.",
            }),
          );
          return;
        }
        minted = this.mintDictation(config);
      } catch (error) {
        res.writeHead(error instanceof BodyTooLargeError ? 413 : 400, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            _tag: "InvalidRequestError",
            message: "Malformed dictation token request.",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(minted));
      return;
    }
    if (pathname === VOICE_TOKEN_PATH) {
      // Authenticated, extension-only: the page cannot reach this, and must not
      // (minting is what a compromised page would want). In global mode the
      // extension's RPC reaches the detached host over this same route, so the
      // token always lives where it will be redeemed.
      if (req.method !== "POST") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST" });
        res.end(`Method Not Allowed: POST ${VOICE_TOKEN_PATH}`);
        return;
      }
      setCorsHeaders();
      let minted: { token: string; ttlMs: number } | undefined;
      try {
        // The body is optional and carries the provider session config, which is
        // extension policy (a setting), not something the browser page may set.
        const body = await readJsonBody(req, 16 * 1024);
        const parsed = parseVoiceMintBody(body);
        if (!parsed) {
          res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(
            JSON.stringify({
              _tag: "InvalidRequestError",
              message: "The voice session config must be a JSON object under 8 KB.",
            }),
          );
          return;
        }
        minted = this.mintVoice(parsed.session);
      } catch (error) {
        res.writeHead(error instanceof BodyTooLargeError ? 413 : 400, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            _tag: "InvalidRequestError",
            message: "Malformed voice token request.",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(minted));
      return;
    }
    if (pathname === VOICE_PENDING_PATH) {
      // What the page reported, drained. Authenticated like every other control
      // route: the extension polls this while a call is open.
      if (req.method !== "GET") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
        res.end(`Method Not Allowed: GET ${VOICE_PENDING_PATH}`);
        return;
      }
      setCorsHeaders();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ items: drainVoiceQueue({ state: this.voiceState }) }));
      return;
    }
    if (pathname === VOICE_MODELS_PATH) {
      // Before a native client starts a call it has to know which engines exist
      // and which ones this server can actually run: the transport is per engine
      // (WebRTC only, WebSocket only, or both), so guessing produces a 400 the
      // user has to decode. The phone holds the companion password, so this is
      // authenticated like every other control route rather than token-gated
      // like the browser page's routes.
      if (req.method !== "GET") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
        res.end(`Method Not Allowed: GET ${VOICE_MODELS_PATH}`);
        return;
      }
      const models = await this.voiceModels();
      setCorsHeaders();
      res.writeHead(models.status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(models.body));
      return;
    }
    if (pathname === "/opencode2/pair") {
      if (req.method !== "POST") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST" });
        res.end("Method Not Allowed: POST /opencode2/pair");
        return;
      }
      setCorsHeaders();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(this.mintPair()));
      return;
    }
    // Phone reconnect probe: auth'd, never 502s. Lets the companion app
    // distinguish "companion down" (TCP refuse) from "daemon down"
    // (`daemonUp:false`) from "idle SSE drop" (health ok, just resubscribe).
    if (pathname === "/opencode2/health") {
      if (req.method !== "GET") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
        res.end("Method Not Allowed: GET /opencode2/health");
        return;
      }
      const ep = await this.deps.discoverEndpoint();
      // Recompute the dialable addresses on every health request: a mesh/VPN
      // adapter often has no address yet when the companion starts, so a list
      // captured once advertises a dead URL and never picks up the real one.
      this.refreshDialAddresses();
      setCorsHeaders();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          companion: true,
          daemonUp: !!ep,
          daemon: ep?.url ?? null,
          // Additive fields (AGENTS.md: the phone's parser tolerates unknown
          // keys). `bind` is the raw setting — the source of truth — while
          // `dialUrls` is the display-only expansion of a wildcard bind.
          pid: process.pid,
          startedAt: this.startedAt ?? null,
          // Which build is answering: lets the extension replace a host left
          // running by an older install (see `shouldReplaceHost`).
          version: this.deps.hostVersion ?? null,
          // Absolute path of the bundle that is answering. Additive: lets the
          // extension prove the host launched from the installed folder, which
          // a matching version string alone cannot.
          script: this.deps.hostScript ?? null,
          bind: cfg.hostname,
          port: cfg.port,
          dialUrls: this.reading,
          dialReachable: this.readable,
          // Additive: the optional public tunnel's state, so the tray/panel can
          // explain "tunnel starting" without a second probe.
          tunnel: this.tunnelState,
          // Additive: whether a tray icon exists in this process. A Linux
          // desktop with no StatusNotifier host cannot show one, and the panel
          // then has to be the way to stop the companion.
          ...(this.deps.trayActive ? { tray: this.deps.trayActive() } : {}),
          // Attached terminal channels, so a stuck phone terminal is visible
          // from the panel without reading the log.
          ptyChannels: this.ptyChannels.activeCount,
          // File-workspace capability flags. Additive: the phone ignores
          // unknown keys, and a client can show "editing needs a newer
          // extension" instead of failing a Save with a 404.
          fsRead: true,
          fsStat: true,
          fsWrite: true,
          fsRename: true,
          fsDelete: true,
        }),
      );
      return;
    }
    if (pathname === "/opencode2/extension/start" || pathname === "/opencode2/start") {
      if (req.method !== "POST") {
        setCorsHeaders();
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST" });
        res.end("Method Not Allowed: POST /opencode2/extension/start");
        return;
      }
      if (!this.deps.startDaemon) {
        setCorsHeaders();
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Daemon starter not available");
        return;
      }
      try {
        await this.deps.startDaemon();
        const ep = await waitForDaemonEndpoint(
          this.deps.discoverEndpoint,
          this.deps.daemonStartWaitMs ?? DAEMON_START_WAIT_MS,
        );
        setCorsHeaders();
        if (!ep) {
          // The starter resolving means "a process was spawned", NOT "the
          // daemon is reachable". Claiming success here is how the phone was
          // told a start worked while discovery stayed blind and every tap
          // stacked another daemon (seen live 2026-09-17).
          //
          // 503, never 502: the Android app maps 502 to `started = true` (a
          // legacy reading of "companion answered but the daemon was still
          // coming up"), so a 502 here would report a failure as a success.
          // 503 is mapped to `started = false` on both of the app's code paths.
          const error = `The daemon did not register within ${Math.round(
            DAEMON_START_WAIT_MS / 1000,
          )}s of starting it. Check the companion log.`;
          this.deps.log.error(`remote daemon start failed: ${error}`);
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error,
              url: this.activeUrl ?? formatListenUrl(cfg.hostname, cfg.port),
              daemon: null,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        // `url` must be reachable by the caller (the companion itself) — the
        // daemon endpoint is loopback-only and goes out as informational.
        res.end(
          JSON.stringify({
            ok: true,
            url: this.activeUrl ?? formatListenUrl(cfg.hostname, cfg.port),
            daemon: ep.url,
          }),
        );
      } catch (e) {
        this.deps.log.error("remote daemon start failed", e);
        setCorsHeaders();
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Start failed. Check the companion log for details.");
      }
      return;
    }

    // Folder creation for the phone client. The V2 daemon's fs surface is
    // READ-ONLY (find/list/read — no mkdir), so the app asks the companion,
    // which runs in the PC extension host and can create the directory itself.
    // The Host/Origin/Basic-auth gates above have already passed by here.
    if (pathname === "/opencode2/fs/mkdir") {
      await serveFsMkdir(this.deps.log, req, res, setCorsHeaders);
      return;
    }

    // File workspace for the phone client, all extension-owned for the same
    // reason as mkdir: the daemon's fs surface is read-only (find/list/read)
    // and its one write route is experimental with no metadata or conflict
    // concept. `read` answers text plus the hash to save back (so a client can
    // merge into a real file instead of rewriting it from `config.get`); `stat`
    // decides editability and detects external change; `write` saves atomically
    // under an optional hash precondition; `rename` and `delete` cover typos and
    // mistakes. The Host/Origin/Basic-auth gates above have already passed by
    // here, so the auth gate is the only boundary.
    if (pathname === "/opencode2/fs/read") {
      await serveFsRead(this.deps.log, req, res, setCorsHeaders);
      return;
    }
    if (pathname === "/opencode2/fs/stat") {
      await serveFsStat(this.deps.log, req, res, setCorsHeaders);
      return;
    }
    if (pathname === "/opencode2/fs/write") {
      await serveFsWrite(this.deps.log, req, res, setCorsHeaders);
      return;
    }
    if (pathname === "/opencode2/fs/rename") {
      await serveFsRename(this.deps.log, req, res, setCorsHeaders);
      return;
    }
    if (pathname === "/opencode2/fs/delete") {
      await serveFsDelete(this.deps.log, req, res, setCorsHeaders);
      return;
    }

    // OpenCode Go usage for the phone. There is no daemon route for it: the
    // numbers come from OpenCode's own endpoint, authenticated either by the
    // signed-in console session (the common case: no API key needed) or by the
    // key the CLI stores, and the app cannot read either. So the extension
    // reads them and serves the same `GoUsageState` the webview's `usage.go`
    // RPC returns. `?force=1` is the app's refresh chip; everything else is
    // memoised by `goUsage.ts`, so a polling screen costs one upstream read a
    // minute. The Host, Origin and Basic-auth gates above have already passed
    // by here.
    if (pathname === "/opencode2/usage/go") {
      await serveGoUsage(
        {
          readGoUsage:
            this.deps.readGoUsage ??
            ((opts) =>
              readHostGoUsage({
                ...opts,
                session: () => this.daemonConsoleAccessToken(),
                storedKey: () => this.daemonGoKey(),
                limits: () => this.daemonUsageLimits(),
              })),
          log: this.deps.log,
        },
        req,
        res,
        setCorsHeaders,
      );
      return;
    }

    // Terminal channels for remote clients. The daemon's pty is a WebSocket
    // that a phone cannot hold (backgrounding drops it and the daemon keeps no
    // replay), so the companion owns the socket and serves a resumable byte
    // stream instead — see ptyChannel.ts. The Host, Origin and Basic-auth gates
    // above have already passed by here.
    const ptyRoute = pathname ? parsePtyRoute(pathname) : undefined;
    if (ptyRoute) {
      const ptyDeps = this.ptyRouteDeps();
      if (ptyRoute.action === "stream") await servePtyStream(ptyDeps, req, res, ptyRoute.ptyID);
      else await servePtyInput(ptyDeps, req, res, ptyRoute.ptyID, setCorsHeaders);
      return;
    }

    // Unknown /opencode2/* paths are extension-owned namespace: fail locally
    // with a clear 404 instead of forwarding the typo to the daemon (which
    // would surface an unrelated daemon 404 and misdirect debugging).
    if (pathname === "/opencode2" || pathname?.startsWith("/opencode2/")) {
      setCorsHeaders();
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found: unknown /opencode2/ route (extension-owned namespace)");
      return;
    }

    // Discover local daemon (SSE streaming is chunked pipe, no polling — reliable route)
    const sseDownstream = isSseRequest(req.method, req.url, req.headers.accept);
    if (sseDownstream) {
      // Idle SSE sockets must never hit a server idle timeout, and TCP
      // keep-alive + Nagle-off keeps wakeups prompt for notifications.
      try {
        req.socket.setKeepAlive(true, 15_000);
        req.socket.setNoDelay(true);
      } catch {}
      try {
        req.setTimeout(0);
        res.setTimeout(0);
      } catch {}
    }
    const endpoint = await this.deps.discoverEndpoint();
    if (!endpoint) {
      setCorsHeaders();
      res.writeHead(502, { "Content-Type": "text/plain", "Retry-After": "2" });
      res.end(
        "No local Opencode service available. Is it running? Try 'Restart Background Service' in VS Code.",
      );
      return;
    }

    // Build upstream request
    const targetUrl = new URL(endpoint.url);
    const targetPath = req.url ?? "/";

    // Prepare upstream headers: copy incoming, strip hop-by-hop, inject daemon auth
    const upstreamHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (
        lk === "host" ||
        lk === "connection" ||
        lk === "keep-alive" ||
        lk === "proxy-connection" ||
        lk === "transfer-encoding" ||
        lk === "upgrade"
      )
        continue;
      if (lk === "origin" || lk === "referer") continue; // don't leak
      upstreamHeaders[k] = v as string | string[] | undefined;
    }
    // inject daemon auth, overriding any incoming Authorization
    const daemonHeaders = this.deps.endpointHeaders(endpoint);
    if (daemonHeaders?.authorization)
      upstreamHeaders["authorization"] = daemonHeaders.authorization;
    else delete upstreamHeaders["authorization"];
    upstreamHeaders["host"] = targetUrl.host;

    const isHttps = targetUrl.protocol === "https:";
    const proxyMod = isHttps ? https : http;
    let bodyTooLarge = false;

    const proxyReq = proxyMod.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        path: targetPath,
        method: req.method,
        headers: upstreamHeaders as Record<string, string | string[]>,
      },
      (proxyRes) => {
        setCorsHeaders();
        const sse = sseDownstream || isSseResponse(proxyRes.headers["content-type"]);
        // Filter hop-by-hop response headers
        const outHeaders: Record<string, string | string[] | number | undefined> = {};
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const lk = k.toLowerCase();
          if (
            lk === "connection" ||
            lk === "keep-alive" ||
            lk === "proxy-authenticate" ||
            lk === "proxy-authorization" ||
            lk === "te" ||
            lk === "trailer" ||
            lk === "transfer-encoding" ||
            lk === "upgrade" ||
            // The companion's CORS policy is authoritative; never forward a
            // daemon or upstream access-control-* header.
            lk.startsWith("access-control-")
          )
            continue;
          // SSE streams are endless — a stale upstream content-length would
          // pin the phone at "waiting for N bytes" forever.
          if (sse && lk === "content-length") continue;
          outHeaders[k] = v as string | string[] | undefined;
        }
        if (sse) {
          outHeaders["content-type"] = "text/event-stream";
          outHeaders["cache-control"] = "no-cache";
          outHeaders["connection"] = "keep-alive";
          outHeaders["x-accel-buffering"] = "no";
        }
        if (cors.allowed) {
          if (cors.wildcard) {
            outHeaders["access-control-allow-origin"] = "*";
            delete outHeaders["access-control-allow-credentials"];
          } else if (cors.reflectOrigin) {
            outHeaders["access-control-allow-origin"] = cors.reflectOrigin;
            outHeaders["access-control-allow-credentials"] = "true";
          }
          outHeaders["vary"] = "Origin";
        }
        res.writeHead(proxyRes.statusCode ?? 502, outHeaders as Record<string, string | string[]>);
        if (!sse) {
          proxyRes.pipe(res);
          return;
        }
        // SSE keep-alive: while the daemon is quiet, middleboxes (NAT, mobile
        // radio, Tailscale) kill the idle socket. Inject a spec no-op comment
        // every SSE_HEARTBEAT_MS so the same socket that carries notifications
        // stays open. Skipped whenever upstream recently sent real bytes.
        try {
          res.flushHeaders?.();
        } catch {}
        const startedAt = Date.now();
        let bytes = 0;
        let lastUpstreamAt = Date.now();
        let ended = false;
        const clientIp = req.socket.remoteAddress ?? "?";
        // Log the pathname only: query strings can carry tokens (voice ?t=,
        // pairing codes) and must not be persisted in companion.log.
        this.deps.log.info(`extensionServer SSE open (${clientIp} ${pathname})`);
        const onData = (chunk: Buffer): void => {
          bytes += chunk.length;
          lastUpstreamAt = Date.now();
        };
        proxyRes.on("data", onData);
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const done = (reason: string): void => {
          if (ended) return;
          ended = true;
          if (heartbeat) {
            try {
              clearInterval(heartbeat);
            } catch {}
            heartbeat = undefined;
          }
          try {
            proxyRes.off("data", onData);
          } catch {}
          this.deps.log.info(
            `extensionServer SSE close (${clientIp} ${pathname} after ${Math.round((Date.now() - startedAt) / 1000)}s, ${bytes}B, ${reason})`,
          );
        };
        heartbeat = setInterval(() => {
          if (ended || res.writableEnded || res.destroyed) {
            done("client-gone");
            return;
          }
          if (Date.now() - lastUpstreamAt < SSE_HEARTBEAT_MS) return;
          // Backpressure: a full buffer means a slow/gone client — skip this
          // tick and retry next interval rather than piling up pings.
          try {
            res.write(SSE_PING);
          } catch {
            done("heartbeat-write-failed");
            try {
              proxyReq.destroy();
            } catch {}
          }
        }, SSE_HEARTBEAT_MS);
        try {
          heartbeat.unref?.();
        } catch {}
        proxyRes.on("end", () => {
          done("upstream-end");
          try {
            res.end();
          } catch {}
        });
        proxyRes.on("error", () => {
          done("upstream-error");
          try {
            res.end();
          } catch {}
        });
        res.on("close", () => {
          done(res.writableEnded ? "completed" : "client-abort");
          if (!res.writableEnded) {
            try {
              proxyReq.destroy();
            } catch {}
          }
        });
        proxyRes.pipe(res);
      },
    );

    try {
      proxyReq.setTimeout(0);
      proxyReq.setNoDelay?.(true);
    } catch {}
    proxyReq.on("socket", (socket) => {
      try {
        socket.setKeepAlive(true, 15_000);
        socket.setNoDelay(true);
      } catch {}
    });

    proxyReq.on("error", (err) => {
      this.deps.log.debug(`extensionServer proxy error: ${err.message}`, err);
      if (bodyTooLarge) return; // already answered 413 by the body limiter
      if (!res.headersSent) {
        setCorsHeaders();
        res.writeHead(502, { "Content-Type": "text/plain" });
        // Do not echo upstream/OS error text to remote clients; the detail is
        // in the companion log above.
        res.end("Upstream error");
      } else {
        try {
          res.end();
        } catch {}
      }
    });

    // Cap the proxied request body. Authenticated clients can otherwise stream
    // an unbounded body to the daemon; local daemon routes have their own
    // limits, but the proxy itself must stay bounded.
    let proxiedBytes = 0;
    const bodyLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        proxiedBytes += chunk.length;
        if (proxiedBytes > PROXY_BODY_LIMIT_BYTES) {
          bodyTooLarge = true;
          callback(new Error("request body too large"));
          return;
        }
        callback(null, chunk);
      },
    });
    bodyLimit.on("error", () => {
      try {
        req.unpipe(bodyLimit);
      } catch {}
      try {
        req.resume();
      } catch {}
      try {
        proxyReq.destroy();
      } catch {}
      if (!res.headersSent) {
        setCorsHeaders();
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Request body too large");
      }
    });

    // Abort propagation policy (agent-survival fix): a phone drop must never
    // kill a started run. POST/PUT/PATCH/DELETE are fire-and-forget upstream —
    // the daemon ties the turn to that request's lifecycle, so destroying it
    // on client close cancels the agent. Only safe reads (GET/HEAD/OPTIONS)
    // and SSE streams propagate the abort; mutating requests run to
    // completion even when the downstream is gone (nginx
    // proxy_ignore_client_abort semantics).
    // (SSE streams register their own close handler with logging above.)
    const method = (req.method ?? "GET").toUpperCase();
    const isMutating =
      method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    const abortUpstream = (): void => {
      try {
        bodyLimit.destroy();
      } catch {}
      try {
        proxyReq.destroy();
      } catch {}
    };
    if (!sseDownstream && !isMutating) {
      res.on("close", () => {
        if (!res.writableEnded) abortUpstream();
      });
      req.on("error", abortUpstream);
    } else if (isMutating) {
      // Detach the dead downstream so a late upstream response doesn't throw
      // into a closed socket; the upstream itself is left to finish.
      res.on("close", () => {
        try {
          req.unpipe?.(bodyLimit);
          bodyLimit.destroy();
          // A half-sent body would leave proxyReq waiting for the rest forever.
          if (!req.complete) proxyReq.destroy();
        } catch {}
      });
    } else {
      req.on("error", abortUpstream);
    }

    // Stream request body through the size-limiting transform.
    req.pipe(bodyLimit).pipe(proxyReq);
  }
}
