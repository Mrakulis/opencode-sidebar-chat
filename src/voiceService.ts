/**
 * The extension-side voice orchestrator.
 *
 * `voice.open` decides whether the machine can do a voice session at all (the
 * feature switch, a model the daemon's broker accepts, and a provider key the
 * server already holds), asks the companion to mint the page's one-time token,
 * opens the page in the user's browser, and then watches for what the page
 * reports: finished spoken requests (sent into the session as Voice
 * delegations), final transcript segments, and a call end.
 *
 * Everything crossing the webview is text only. The token goes into the URL and
 * never into a reply, because the webview is not a place for a credential, and
 * the provider key never leaves the daemon.
 *
 * All I/O is injected, so the loop's rules (drain, batch, stop on end, give up
 * after three unanswered drains, hard deadline) are unit tested without a
 * browser, a companion or a timer.
 */

import {
  VOICE_POLL_INTERVAL_MS,
  VOICE_POLL_MAX_MS,
  formatVoiceSegment,
  parseVoiceSessionConfigJson,
  planVoiceSession,
  voicePageUrl,
  type DictationConfig,
  type VoiceModelsAnswer,
  type VoiceQueueItem,
} from "./voice";
import type { SpeechDictateResult, VoiceOpenResult } from "./protocol";

export interface VoiceLogger {
  info(message: string): void;
  debug(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface VoiceServiceDeps {
  /** `opencode2.voice.enabled`, read at call time so a toggle takes effect now. */
  enabled(): boolean;
  /** `opencode2.voice.model`; empty means "the first eligible model". */
  preferredModel(): string;
  /** Model ids from the daemon's catalog. */
  catalogue(): Promise<string[]>;
  /** Integrations the server holds a usable key (or environment variable) for. */
  credentialedProviders(): Promise<string[]>;
  /**
   * The daemon's own voice models (`voice.models`, 2.1.3+), when the route is
   * available. Optional so older hosts/tests keep the local-table fallback.
   */
  daemonModels?(): Promise<VoiceModelsAnswer | undefined>;
  /** The companion's address, and whether it can serve the page at all. */
  companionBaseUrl(): Promise<string | undefined>;
  /**
   * The provider session config, as the setting stores it (JSON text, empty when
   * unset). It is validated here and handed to the companion at mint time, so the
   * browser page never decides it.
   */
  sessionConfigJson(): string;
  /** Mint the page's token: in-process, or through the detached host. */
  mintToken(
    session?: Record<string, unknown>,
  ): Promise<{ token: string; ttlMs: number } | undefined>;
  /** Mint a purpose-bound dictation token carrying the chosen model. */
  mintDictation(config: DictationConfig): Promise<{ token: string; ttlMs: number } | undefined>;
  /** URL for the companion's dictation page plus its token. */
  dictatePageUrl(base: string, token: string): string;
  /** Drain what the page reported; `undefined` means the companion did not answer. */
  drain(): Promise<VoiceQueueItem[] | undefined>;
  /** Open the page in the user's browser. */
  open(url: string): Promise<void>;
  log: VoiceLogger;
  /**
   * Final transcript text for the composer (already formatted, never sent), a
   * spoken request to send into the session, and the end of a watched call.
   * All are attached by the host once a sidebar exists (`setSink`), so the
   * service can be built before one does.
   */
  onTranscript?(text: string): void;
  onDelegation?(delegation: VoiceDelegationItem): void;
  onEnd?(reason: "ended" | "timeout" | "lost", mode: "voice" | "dictate"): void;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/** How many unanswered drains in a row count as "the companion is gone". */
const VOICE_DRAIN_FAILURES = 3;

/**
 * One spoken request to send into the session.
 *
 * `text` is the canonical prompt (header plus JSON body, built by
 * `buildVoiceDelegation`). Callers send that verbatim, so what the transcript
 * stores is exactly what the timeline parses back into a Voice message.
 */
export interface VoiceDelegationItem {
  instruction: string;
  framing?: string;
  text: string;
}

export type VoiceSink = {
  onTranscript(text: string): void;
  onDelegation(delegation: VoiceDelegationItem): void;
  onEnd(reason: "ended" | "timeout" | "lost", mode: "voice" | "dictate"): void;
};

export class VoiceService {
  private running = false;
  /** Synchronous guard so two rapid open() calls cannot both mint and open. */
  private opening = false;
  private deadline = 0;
  private failures = 0;
  private timer: unknown;
  private mode: "voice" | "dictate" = "voice";
  private sink: VoiceSink;

  constructor(private readonly deps: VoiceServiceDeps) {
    this.sink = {
      onTranscript: deps.onTranscript ?? (() => undefined),
      onDelegation: deps.onDelegation ?? (() => undefined),
      onEnd: deps.onEnd ?? (() => undefined),
    };
  }

  /**
   * Attach the real sink. The dispatcher builds the service before a sidebar
   * exists, and the sidebar is what can post into the composer, so wiring the
   * two happens after both are constructed.
   */
  setSink(sink: VoiceSink): void {
    this.sink = sink;
  }

  /** True while a started call is being watched. */
  get watching(): boolean {
    return this.running;
  }

  /**
   * Decide, explain, mint, open, watch.
   *
   * The reply the webview gets never contains the token or the URL: both are
   * one-time credentials, and a webview should not hold either. The reason
   * strings are user-facing and are also what the browser page shows if the
   * daemon refuses later (its own message is more precise and wins there).
   */
  async open(): Promise<VoiceOpenResult> {
    if (this.running || this.opening) {
      return {
        kind: "unavailable",
        reason: "A voice session is already open. Finish that one, or close its browser tab.",
      };
    }
    this.opening = true;
    try {
      return await this.openNow();
    } finally {
      this.opening = false;
    }
  }

  private async openNow(): Promise<VoiceOpenResult> {
    let models: string[];
    let providers: string[];
    let daemon: VoiceModelsAnswer | undefined;
    try {
      [models, providers, daemon] = await Promise.all([
        this.deps.catalogue(),
        this.deps.credentialedProviders(),
        this.deps.daemonModels
          ? this.deps.daemonModels().catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
    } catch (error) {
      this.deps.log.error("voice: catalogue read failed", error);
      return {
        kind: "unavailable",
        reason: "The OpenCode service is not reachable, so voice cannot start.",
      };
    }

    const plan = planVoiceSession({
      enabled: this.deps.enabled(),
      preferred: this.deps.preferredModel(),
      models,
      credentialedProviders: providers,
      ...(daemon && daemon.models.length > 0 ? { daemon } : {}),
    });
    if (plan.kind === "unavailable") {
      this.deps.log.debug(`voice: not offered (${plan.reason})`);
      return plan;
    }

    const base = await this.deps.companionBaseUrl();
    if (!base) {
      return {
        kind: "unavailable",
        reason:
          "The companion server is not running, and it is what serves the voice page. Start it from the Companion drawer, then try again.",
      };
    }

    // The session config is a setting and is validated before anything is
    // minted: an unusable one is a refusal with the parser's own message, not a
    // session that fails after the browser has already asked for the microphone.
    const sessionConfig = parseVoiceSessionConfigJson(this.deps.sessionConfigJson());
    if (sessionConfig.kind === "error") {
      return { kind: "unavailable", reason: sessionConfig.message };
    }

    const minted = await this.deps.mintToken(
      sessionConfig.kind === "ok" ? sessionConfig.config : undefined,
    );
    if (!minted) {
      return {
        kind: "unavailable",
        reason:
          "The companion did not answer the voice request. Check that it is running, then try again.",
      };
    }

    try {
      await this.deps.open(
        voicePageUrl(base, minted.token, plan.model, {
          ...(plan.engine ? { engine: plan.engine } : {}),
          ...(plan.transport ? { transport: plan.transport } : {}),
        }),
      );
    } catch (error) {
      return {
        kind: "unavailable",
        reason: `The voice page could not be opened in your browser: ${describeError(error)}`,
      };
    }

    this.start(this.now(), "voice");
    this.deps.log.info(`voice: page opened for ${plan.model}`);
    return { kind: "ok", model: plan.model };
  }

  /**
   * Open the companion's dictation page and watch for raw transcripts. Shares
   * the single watch loop with a voice call, so one page is active at a time.
   */
  async dictate(config: DictationConfig): Promise<SpeechDictateResult> {
    if (this.running || this.opening) {
      return {
        kind: "unavailable",
        reason:
          "A voice or dictation page is already open. Finish that one, or close its browser tab.",
      };
    }
    this.opening = true;
    try {
      const base = await this.deps.companionBaseUrl();
      if (!base) {
        return {
          kind: "unavailable",
          reason:
            "The companion server is not running, and it is what serves the dictation page. Start it from the Companion drawer, then try again.",
        };
      }
      const minted = await this.deps.mintDictation(config);
      if (!minted) {
        return {
          kind: "unavailable",
          reason:
            "The companion did not answer the dictation request. Check that it is running, then try again.",
        };
      }
      try {
        await this.deps.open(this.deps.dictatePageUrl(base, minted.token));
      } catch (error) {
        return {
          kind: "unavailable",
          reason: `The dictation page could not be opened in your browser: ${describeError(error)}`,
        };
      }
      this.start(this.now(), "dictate");
      this.deps.log.info("dictation: page opened");
      return { kind: "ok" };
    } finally {
      this.opening = false;
    }
  }

  /** Begin watching (also the seam the tests drive directly). */
  start(now = this.now(), mode: "voice" | "dictate" = "voice"): void {
    if (this.timer !== undefined) {
      this.clear(this.timer);
      this.timer = undefined;
    }
    this.mode = mode;
    this.running = true;
    this.failures = 0;
    this.deadline = now + VOICE_POLL_MAX_MS;
    this.arm(VOICE_POLL_INTERVAL_MS);
  }

  /** Stop watching without reporting an end (window disposal). */
  stop(): void {
    if (this.timer !== undefined) this.clear(this.timer);
    this.timer = undefined;
    this.running = false;
  }

  /** Explicit cancel from the host/UI; false when there was nothing to cancel. */
  cancel(): boolean {
    if (!this.running) return false;
    this.stop();
    return true;
  }

  /** One drain. Public so a test can drive the loop without a timer. */
  async poll(): Promise<void> {
    if (!this.running) return;
    if (this.now() >= this.deadline) {
      this.finish("timeout");
      return;
    }
    const items = await this.deps.drain();
    if (items === undefined) {
      // The companion restarted, stopped, or never answered. Three in a row is
      // a dead watch, not a hiccup, and a silent loop would leave the user
      // wondering why their transcript never arrived.
      this.failures += 1;
      this.deps.log.debug(`voice: drain unanswered (${this.failures})`);
      if (this.failures >= VOICE_DRAIN_FAILURES) {
        this.finish("lost");
        return;
      }
    } else {
      this.failures = 0;
      const lines: string[] = [];
      const delegations: VoiceDelegationItem[] = [];
      let ended = false;
      for (const item of items) {
        if (item.kind === "end") {
          ended = true;
        } else if (item.kind === "delegation") {
          delegations.push({
            instruction: item.instruction,
            ...(item.framing ? { framing: item.framing } : {}),
            text: item.text,
          });
        } else {
          lines.push(item.raw === true ? item.text : formatVoiceSegment(item.role, item.text));
        }
      }
      // Delegations first: each one is a prompt the user already spoke and
      // expects to run, while a transcript is staged text. Sending in this order
      // keeps a draft from being staged underneath a prompt that is on its way.
      for (const delegation of delegations) this.sink.onDelegation(delegation);
      if (lines.length > 0) this.sink.onTranscript(lines.join("\n"));
      if (ended) {
        this.finish("ended");
        return;
      }
    }
    if (this.running) this.arm(VOICE_POLL_INTERVAL_MS);
  }

  private finish(reason: "ended" | "timeout" | "lost"): void {
    const mode = this.mode;
    this.stop();
    this.deps.log.info(`${mode}: session ${reason}`);
    this.sink.onEnd(reason, mode);
  }

  private arm(delayMs: number): void {
    const run = (): void => void this.poll();
    this.timer = this.deps.setTimer ? this.deps.setTimer(run, delayMs) : setTimeout(run, delayMs);
  }

  private clear(handle: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(handle);
    else clearTimeout(handle as NodeJS.Timeout);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

/** One line for the log and the reason strings; never carries a token. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "unknown error";
}
