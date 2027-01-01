/**
 * VS Code-facing wrapper around the vscode-free companion server core.
 *
 * The actual HTTP server, auth/CORS gate and daemon proxy live in
 * `./companionCore` so the same implementation can also run in a detached
 * host process (`./companionMain`) that outlives every VS Code window.
 * This file only adapts VS Code services into `CompanionHostDeps`.
 */

import * as vscode from "vscode";
import * as path from "node:path";
import { Service, type Endpoint } from "@opencode/client/service";
import { PairDeviceStore, type PairedDevice } from "./pairDevices";
import { isLoopback } from "./listenConfig";
import { ensureLoopbackToken } from "./loopbackToken";
import {
  CompanionServer,
  type CompanionLogger,
  type CompanionPairMint,
  type CompanionVoiceMint,
  type DialAddress,
} from "./companionCore";
import { registrationFiles } from "./flatpak";
import { Log } from "./log";
import { type ListenConfig } from "./listenConfig";
import { dictatePagePath, voicePagePath } from "./voice";
import type { DictationConfig, VoiceQueueItem } from "./voice";

/**
 * Read the companion server settings. All six fields live under the
 * `opencode2.server.listen*` namespace; `listenGlobal` is read separately by
 * the spawn controller because it selects *where* the server runs, not how.
 */
/** SecretStorage key for the companion password (SEC-04). */
export const COMPANION_PASSWORD_SECRET_KEY = "opencode2.companion.password";

let runtimeStorageDir: string | undefined;
let secretsStore: vscode.SecretStorage | undefined;
/** undefined until `initCompanionSecurity` runs; then the in-memory secret (possibly empty). */
let cachedSecretPassword: string | undefined;

/**
 * Initialize the password store and runtime dir. Migrates a legacy plaintext
 * `server.listenPassword` setting into SecretStorage once and removes it from
 * settings, so Settings Sync/backups no longer carry it.
 */
export async function initCompanionSecurity(
  secrets: vscode.SecretStorage,
  storageDir: string,
): Promise<void> {
  secretsStore = secrets;
  runtimeStorageDir = storageDir;
  const cfg = vscode.workspace.getConfiguration("opencode2");
  const legacy = cfg.get<string>("server.listenPassword", "") ?? "";
  let saved = "";
  try {
    saved = (await secrets.get(COMPANION_PASSWORD_SECRET_KEY)) ?? "";
  } catch {
    // SecretStorage unavailable: keep using the legacy setting, do not clear it.
    cachedSecretPassword = legacy;
    return;
  }
  if (!saved && legacy) {
    saved = legacy;
    try {
      await secrets.store(COMPANION_PASSWORD_SECRET_KEY, saved);
    } catch {
      // Keep the legacy setting when the secret could not be stored.
      cachedSecretPassword = saved;
      return;
    }
  }
  cachedSecretPassword = saved;
  if (legacy) {
    try {
      await cfg.update("server.listenPassword", undefined, vscode.ConfigurationTarget.Global);
    } catch {
      /* removing the legacy setting is best effort */
    }
  }
}

/** Persist the companion password (write-only from the UI). Empty clears it. */
export async function writeCompanionPassword(password: string): Promise<void> {
  const previous = cachedSecretPassword;
  if (secretsStore) {
    if (password) await secretsStore.store(COMPANION_PASSWORD_SECRET_KEY, password);
    else await secretsStore.delete(COMPANION_PASSWORD_SECRET_KEY);
  }
  cachedSecretPassword = password;
  if (previous !== undefined && previous !== password) {
    // A password change invalidates every paired token; drop the registry too
    // so the device list does not show now-dead entries.
    new PairDeviceStore(
      runtimeStorageDir ? path.join(runtimeStorageDir, "pairing-devices.json") : undefined,
    ).revokeAll(Date.now());
  }
  try {
    const cfg = vscode.workspace.getConfiguration("opencode2");
    if ((cfg.get<string>("server.listenPassword", "") ?? "") !== "") {
      await cfg.update("server.listenPassword", undefined, vscode.ConfigurationTarget.Global);
    }
  } catch {
    /* best effort */
  }
}

export function readListenConfig(): ListenConfig {
  const cfg = vscode.workspace.getConfiguration("opencode2");
  const hostname = cfg.get<string>("server.listenHostname", "127.0.0.1").trim() || "127.0.0.1";
  const tunnel = cfg.get<boolean>("server.listenTunnel", false);
  const legacySetting = cfg.get<string>("server.listenPassword", "") ?? "";
  const userPassword =
    cachedSecretPassword !== undefined ? cachedSecretPassword || legacySetting : legacySetting;
  let password = userPassword;
  let generatedPassword = false;
  if (!userPassword && !tunnel && isLoopback(hostname) && runtimeStorageDir) {
    const token = ensureLoopbackToken(runtimeStorageDir);
    if (token) {
      password = token;
      generatedPassword = true;
    }
  }
  return {
    enabled: cfg.get<boolean>("server.listenEnabled", false),
    hostname,
    port: cfg.get<number>("server.listenPort", 12421) ?? 12421,
    username: cfg.get<string>("server.listenUsername", "opencode").trim() || "opencode",
    password,
    ...(generatedPassword ? { generatedPassword: true } : {}),
    cors: cfg.get<string[]>("server.listenCors", []) ?? [],
    tunnel,
  };
}

/** True when the companion should survive closing every VS Code window. */
export function readListenGlobal(): boolean {
  return vscode.workspace.getConfiguration("opencode2").get<boolean>("server.listenGlobal", false);
}

export async function discoverLocalEndpoint(log: Log): Promise<Endpoint | undefined> {
  for (const file of registrationFiles()) {
    const found = await Service.discover({ file }).catch((error: unknown) => {
      log.debug(`extensionServer discover ${file} failed`, error);
      return undefined;
    });
    if (found) return found;
  }
  return undefined;
}

/** `Log` already satisfies the core's narrower logger contract. */
function asLogger(log: Log): CompanionLogger {
  return log;
}

export class ExtensionServer implements vscode.Disposable {
  private readonly core: CompanionServer;
  private readonly deviceStore: PairDeviceStore;

  constructor(log: Log, daemonStarter?: () => Promise<void>, tunnelHome?: string) {
    this.deviceStore = new PairDeviceStore(
      tunnelHome ? path.join(tunnelHome, "pairing-devices.json") : undefined,
    );
    this.core = new CompanionServer({
      log: asLogger(log),
      discoverEndpoint: () => discoverLocalEndpoint(log),
      endpointHeaders: (endpoint) => Service.headers(endpoint as Endpoint),
      startDaemon: daemonStarter,
      pairDeviceStore: this.deviceStore,
      // The optional voice page: a static asset of this extension, resolved from
      // the bundle (dist/) so in-process and detached hosts find the same file.
      voicePagePath: voicePagePath(__dirname),
      dictatePagePath: dictatePagePath(__dirname),
      // The tunnel identity (token, key, cert) lives in global storage, never
      // in the user's home directory.
      tunnelHome,
      notify: (message) => {
        void vscode.window.showErrorMessage(message);
      },
    });
  }

  get url(): string | undefined {
    return this.core.url;
  }

  get isRunning(): boolean {
    return this.core.isRunning;
  }

  get startedAtMs(): number | undefined {
    return this.core.startedAtMs;
  }

  get dialUrls(): DialAddress[] {
    return this.core.dialUrls;
  }

  get dialReachable(): boolean {
    return this.core.dialReachable;
  }

  /** Additive: the public tunnel's live state (`off` when not configured). */
  get tunnelState(): { state: string; url?: string; error?: string } {
    return this.core.tunnelState;
  }

  /** Mint a single-use pairing code (see `CompanionServer.mintPair`). */
  mintPair(): CompanionPairMint {
    return this.core.mintPair();
  }

  /** Listed paired devices (new-format tokens) from the shared registry. */
  pairedDevices(now = Date.now()): PairedDevice[] {
    return this.deviceStore.list(now);
  }

  /** Revoke one paired device; a detached host sees it on its next auth check. */
  revokePairedDevice(id: string, now = Date.now()): boolean {
    return this.deviceStore.revoke(id, now);
  }

  /** Mint the optional voice page's token (see `CompanionServer.mintVoice`). */
  mintVoice(session?: Record<string, unknown>): CompanionVoiceMint {
    return this.core.mintVoice(session);
  }

  /** Mint a purpose-bound dictation token (see `CompanionServer.mintDictation`). */
  mintDictation(config: DictationConfig): CompanionVoiceMint {
    return this.core.mintDictation(config);
  }

  /** Drain what the voice page reported (see `CompanionServer.drainVoice`). */
  drainVoice(): VoiceQueueItem[] {
    return this.core.drainVoice();
  }

  /** Start from the current settings (or an explicit config override). */
  start(config?: ListenConfig): Promise<void> {
    return this.core.start(config ?? readListenConfig());
  }

  stop(): Promise<void> {
    return this.core.stop();
  }

  dispose(): void {
    void this.stop();
  }
}
