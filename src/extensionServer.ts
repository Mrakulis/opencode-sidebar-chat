/**
 * VS Code-facing wrapper around the vscode-free companion server core.
 *
 * The actual HTTP server, auth/CORS gate and daemon proxy live in
 * `./companionCore` so the same implementation can also run in a detached
 * host process (`./companionMain`) that outlives every VS Code window.
 * This file only adapts VS Code services into `CompanionHostDeps`.
 */

import * as vscode from "vscode";
import { Service, type Endpoint } from "@opencode/client/service";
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
export function readListenConfig(): ListenConfig {
  const cfg = vscode.workspace.getConfiguration("opencode2");
  return {
    enabled: cfg.get<boolean>("server.listenEnabled", false),
    hostname: cfg.get<string>("server.listenHostname", "127.0.0.1").trim() || "127.0.0.1",
    port: cfg.get<number>("server.listenPort", 12421) ?? 12421,
    username: cfg.get<string>("server.listenUsername", "opencode").trim() || "opencode",
    password: cfg.get<string>("server.listenPassword", "") ?? "",
    cors: cfg.get<string[]>("server.listenCors", []) ?? [],
    tunnel: cfg.get<boolean>("server.listenTunnel", false),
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

  constructor(log: Log, daemonStarter?: () => Promise<void>, tunnelHome?: string) {
    this.core = new CompanionServer({
      log: asLogger(log),
      discoverEndpoint: () => discoverLocalEndpoint(log),
      endpointHeaders: (endpoint) => Service.headers(endpoint as Endpoint),
      startDaemon: daemonStarter,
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
