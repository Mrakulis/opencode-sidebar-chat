/**
 * Voice sessions: the pure, vscode-free half.
 *
 * The optional voice feature (`opencode2.voice.enabled`, off by default) runs a
 * realtime speech session with a provider's speech model: audio in, audio out,
 * no text in between. It cannot live in the webview, because a VS Code webview
 * has no microphone (`getUserMedia` fails with "microphone is not allowed in
 * this document": the iframe carries no `allow="microphone"`, and the consent
 * API is still proposed, microsoft/vscode#323602). So the call runs in a real
 * browser page served by the companion, which is the one surface this repo
 * already owns for a client that is not VS Code.
 *
 * This module owns everything about that flow that is not I/O: which models the
 * daemon's broker accepts, which transport each engine speaks, the short-lived
 * single-use token that authorizes the page (the page cannot hold the
 * companion's Basic credentials), the transcript queue the extension drains, and
 * the pre-flight that decides whether to offer the feature at all. Routes live
 * in `companionVoiceRoutes.ts`, the page in `resources/voice/index.html`.
 *
 * The engine table mirrors upstream's broker at
 * `packages/ai/src/experimental/realtime.ts` (read at v2.0.32). It is a copy on
 * purpose: the extension holds a client that predates the operation, and the
 * transport rules are per-engine, so guessing them from a model id would produce
 * a 400 the user has to decode.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

/** The page the extension opens in the browser. */
export const VOICE_PAGE_PATH = "/opencode2/voice";

/** The page's one call to the daemon, brokered by the companion. */
export const VOICE_SESSION_PATH = "/opencode2/voice/session";

/** The daemon route the companion brokers that call to (open on 2.0.32). */
export const VOICE_DAEMON_SESSION_PATH = "/api/experimental/voice/session";

/** One final transcript segment, reported by the page. */
export const VOICE_TRANSCRIPT_PATH = "/opencode2/voice/transcript";

/**
 * One finished spoken request, reported by the page so it can be sent into the
 * session as a Voice delegation (see `voiceDelegation.ts`). This is the route
 * that makes a voice session act instead of only transcribe.
 */
export const VOICE_DELEGATE_PATH = "/opencode2/voice/delegate";

/** The call ended: stop draining. */
export const VOICE_END_PATH = "/opencode2/voice/session/end";

/** The extension's authenticated mint, and its drain. */
export const VOICE_TOKEN_PATH = "/opencode2/voice/token";
export const VOICE_PENDING_PATH = "/opencode2/voice/pending";

/** Dictation (2.6.0 transcription) uses its own token-authorised browser page. */
export const DICTATE_PAGE_PATH = "/opencode2/dictate";
export const DICTATE_TOKEN_PATH = "/opencode2/dictate/token";
export const DICTATE_TRANSCRIBE_PATH = "/opencode2/dictate/transcribe";
export const DICTATE_END_PATH = "/opencode2/dictate/end";
/** Largest JSON body accepted by the dictation transcribe route (base64 audio). */
export const DICTATE_BODY_LIMIT = 12 * 1024 * 1024;
/** Largest decoded recording accepted from the dictation page. */
export const DICTATE_AUDIO_MAX_BYTES = 8 * 1024 * 1024;

/**
 * What a native client asks before it starts a call: which engines exist, which
 * transports each accepts, and whether the server holds a usable key for each.
 *
 * Authenticated with the companion password rather than a voice token, because
 * this is the call *before* the call: a phone holds that password (it pairs with
 * it), while the browser page cannot and does not need this route.
 */
export const VOICE_MODELS_PATH = "/opencode2/voice/models";

/**
 * How the page presents its token. Deliberately not `Authorization`: the
 * companion reads that as the Basic password, and a voice token must never be
 * accepted as one.
 */
export const VOICE_TOKEN_HEADER = "x-opencode2-voice";
/** Header carrying the per-session callback capability returned by `/session`. */
export const VOICE_CALLBACK_HEADER = "x-opencode2-voice-callback";

/** A token is minted for one call, so it does not need to outlive one. */
export const VOICE_TOKEN_TTL_MS = 10 * 60 * 1000;

/** The page reports a call end; the extension stops polling then. */
export const VOICE_POLL_INTERVAL_MS = 2_000;

/** Hard stop for the drain, so a page that never reports end cannot poll forever. */
export const VOICE_POLL_MAX_MS = 90 * 60 * 1000;

/** Longest transcript segment we forward, in characters. */
export const VOICE_TEXT_LIMIT = 8_000;

/** Queued items kept before the oldest is dropped. */
export const VOICE_QUEUE_LIMIT = 200;

export type VoiceProvider = "openai" | "xai" | "google";
export type VoiceTransportKind = "webrtc" | "websocket";
export type VoiceEngineID = "openai-live" | "openai-realtime" | "xai-realtime" | "gemini-live";

/** One model family the daemon can broker, and what it accepts. */
export interface VoiceEngine {
  /** Upstream broker engine id (`voice.models[].engine`). */
  readonly id: VoiceEngineID;
  /** Bare family name; a versioned id is `<family>-<version>`. */
  readonly family: string;
  readonly provider: VoiceProvider;
  readonly transports: readonly VoiceTransportKind[];
}

/**
 * Upstream's `engines` table (`packages/ai/src/experimental/realtime.ts`), in
 * its own order (which is also the preference order when several engines are
 * available). `gpt-live` is WebRTC only, `grok-voice` (xAI realtime) is
 * WebSocket only, and Gemini Live is WebSocket only, so the transport is not a
 * free choice. Custom realtime models choose one of these engines through
 * `ModelInfo.realtime.protocol` and arrive from the daemon with `engine` set.
 */
export const VOICE_ENGINES: readonly VoiceEngine[] = [
  { id: "openai-live", family: "gpt-live", provider: "openai", transports: ["webrtc"] },
  {
    id: "openai-realtime",
    family: "gpt-realtime",
    provider: "openai",
    transports: ["webrtc", "websocket"],
  },
  { id: "xai-realtime", family: "grok-voice", provider: "xai", transports: ["websocket"] },
  { id: "gemini-live", family: "gemini-live", provider: "google", transports: ["websocket"] },
];

function modelBareId(model: string): string {
  const id = model.trim();
  if (!id) return "";
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function modelMatchesEngine(model: string, engine: VoiceEngine): boolean {
  const id = model.trim();
  const bare = modelBareId(id);
  if (!bare) return false;
  if (id === engine.id || id.startsWith(`${engine.id}-`)) return true;
  if (bare === engine.id || bare.startsWith(`${engine.id}-`)) return true;
  if (id === engine.family || id.startsWith(`${engine.family}-`)) return true;
  if (bare === engine.family || bare.startsWith(`${engine.family}-`)) return true;
  if (engine.id === "gemini-live" && /^gemini-[0-9][^/]*-live(?:-|$)/i.test(bare)) return true;
  return false;
}

/** Matches a bare family, engine id, provider-prefixed id, and their versions. */
export function voiceEngineFor(model: string): VoiceEngine | undefined {
  const id = model.trim();
  if (!id) return undefined;
  return VOICE_ENGINES.find((engine) => modelMatchesEngine(id, engine));
}

/** Every model in a catalog that the broker accepts, in engine preference order. */
export function voiceModelsIn(models: readonly string[]): string[] {
  const chosen: string[] = [];
  for (const engine of VOICE_ENGINES) {
    for (const model of models) {
      const id = model.trim();
      if (!id) continue;
      if (modelMatchesEngine(id, engine)) chosen.push(id);
    }
  }
  return chosen;
}

/** Why a provider cannot start a call, in the words a client should show. */
export function voiceProviderKeyReason(provider: VoiceProvider): string {
  if (provider === "xai") {
    return "Voice needs an xAI API key on the server (a stored key or XAI_API_KEY).";
  }
  if (provider === "google") {
    return "Voice needs a Google API key on the server (a stored key or GEMINI_API_KEY).";
  }
  return "Voice needs an OpenAI API key on the server (a stored key or OPENAI_API_KEY). ChatGPT sign-in cannot start voice sessions.";
}

/** One engine as a client sees it. */
export interface VoiceModelRow {
  /** The value to send as `model` to the session route: the bare family name. */
  readonly model: string;
  /** Friendly display name from the daemon's `voice.models` row, when it sent one. */
  readonly name?: string;
  readonly provider: string;
  /** Broker engine id (`openai-live`, `openai-realtime`, `xai-realtime`, `gemini-live`). */
  readonly engine?: string;
  /** The transport to request, per engine: WebRTC only, WebSocket only, or both. */
  readonly transports: readonly VoiceTransportKind[];
  readonly available: boolean;
  /** Present only when unavailable: the sentence to show instead of a failed call. */
  readonly reason?: string;
  /** Console-hosted engines name the integration and workspace they belong to. */
  readonly integration?: string;
  readonly workspace?: string;
}

/** One engine exactly as the daemon reports it (`voice.models`, 2.1.3+). */
export interface VoiceDaemonModel {
  readonly model: string;
  /** Friendly display name (`VoiceModel.name`, 2.7.0). */
  readonly name?: string;
  readonly provider: string;
  /** Broker engine id (`VoiceModel.engine`, 2.7.0). */
  readonly engine?: string;
  readonly transports: readonly VoiceTransportKind[];
  readonly available: boolean;
  readonly integration?: string;
  readonly workspace?: string;
}

const VOICE_TRANSPORT_KINDS: ReadonlySet<string> = new Set(["webrtc", "websocket"]);

/**
 * Parse `voice.models`, keeping only rows a client could actually start: a model
 * id, a provider, and at least one transport this build understands. The daemon
 * is the authority on which engines exist, so nothing here hardcodes a family;
 * an unknown transport is dropped rather than guessed, because guessing it is
 * exactly the 400 the transport list exists to prevent.
 */
export function parseVoiceDaemonModels(value: unknown): VoiceDaemonModel[] {
  const rows = Array.isArray(value)
    ? value
    : typeof value === "object" &&
        value !== null &&
        Array.isArray((value as { models?: unknown }).models)
      ? (value as { models: unknown[] }).models
      : [];
  const out: VoiceDaemonModel[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const model = typeof record.model === "string" ? record.model.trim() : "";
    const provider = typeof record.provider === "string" ? record.provider.trim() : "";
    if (!model || !provider) continue;
    const transports = Array.isArray(record.transports)
      ? record.transports.filter(
          (kind): kind is VoiceTransportKind =>
            typeof kind === "string" && VOICE_TRANSPORT_KINDS.has(kind),
        )
      : [];
    if (transports.length === 0) continue;
    out.push({
      model,
      ...(typeof record.name === "string" && record.name.trim()
        ? { name: record.name.trim() }
        : {}),
      provider,
      ...(typeof record.engine === "string" && record.engine.trim()
        ? { engine: record.engine.trim() }
        : {}),
      transports,
      available: record.available === true,
      ...(typeof record.integration === "string" ? { integration: record.integration } : {}),
      ...(typeof record.workspace === "string" ? { workspace: record.workspace } : {}),
    });
  }
  return out;
}

/** One `voice.models` answer: the engines plus the daemon's preferred default. */
export interface VoiceModelsAnswer {
  readonly models: VoiceDaemonModel[];
  readonly default?: string;
}

/**
 * Parse a whole `voice.models` answer: the rows plus the daemon's own preferred
 * default. The default is kept separately because it is the daemon's order, not
 * ours to recompute, and it is only usable when it names a row that is actually
 * available.
 */
export function parseVoiceModelsAnswer(value: unknown): VoiceModelsAnswer {
  const models = parseVoiceDaemonModels(value);
  const preferred =
    typeof value === "object" &&
    value !== null &&
    typeof (value as { default?: unknown }).default === "string"
      ? (value as { default: string }).default.trim()
      : "";
  return preferred ? { models, default: preferred } : { models };
}

/** Why a provider cannot start a call, for providers we have no specific copy for. */
export function voiceProviderGenericReason(provider: string): string {
  return `Voice needs a stored ${provider} API key on the server (or the provider's environment variable).`;
}

/** The sentence to show for a provider that cannot start a call. */
function voiceProviderReason(provider: string): string {
  return provider === "openai" || provider === "xai" || provider === "google"
    ? voiceProviderKeyReason(provider)
    : voiceProviderGenericReason(provider);
}

/** What `GET /opencode2/voice/models` answers. */
export interface VoiceModelsView {
  readonly models: readonly VoiceModelRow[];
  /** The engine to try first: the first available one, in preference order. */
  readonly default?: string;
}

/**
 * The engine list for a native client.
 *
 * Two sources, in this order. When the daemon answers `voice.models` (2.1.3+),
 * that list is the truth: the daemon knows every engine its broker can start,
 * including ones this build's table predates (Gemini Live, Console-hosted
 * GPT-Live), and it resolves availability itself. The local `VOICE_ENGINES`
 * table is the fallback for daemons that answer 404 for the route, where
 * availability is then resolved from the keys the server holds.
 *
 * The local table is also the guardrail for this extension's own page, which
 * drives three engine families; see `planVoiceSession`. Reporting the daemon's
 * full list here does not claim the page can speak a new engine's protocol: this
 * route is what a native client asks, and the phone has its own engine table.
 */
export function describeVoiceModels(input: {
  credentialedProviders: readonly string[];
  /** The daemon's parsed answer (`parseVoiceModelsAnswer`), when it serves the route. */
  daemon?: VoiceModelsAnswer;
}): VoiceModelsView {
  if (input.daemon && input.daemon.models.length > 0) {
    const models = input.daemon.models.map((row): VoiceModelRow => ({
      model: row.model,
      ...(row.name ? { name: row.name } : {}),
      provider: row.provider,
      ...(row.engine ? { engine: row.engine } : {}),
      transports: row.transports,
      available: row.available,
      ...(row.available ? {} : { reason: voiceProviderReason(row.provider) }),
      ...(row.integration ? { integration: row.integration } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
    }));
    const preferred = models.find((row) => row.model === input.daemon?.default && row.available);
    const first = preferred ?? models.find((row) => row.available);
    return { models, ...(first ? { default: first.model } : {}) };
  }
  const models = VOICE_ENGINES.map((engine): VoiceModelRow => {
    const available = input.credentialedProviders.includes(engine.provider);
    return {
      model: engine.family,
      provider: engine.provider,
      transports: engine.transports,
      available,
      ...(available ? {} : { reason: voiceProviderKeyReason(engine.provider) }),
    };
  });
  const first = models.find((row) => row.available);
  return { models, ...(first ? { default: first.model } : {}) };
}

/**
 * What the UI should say, and which model to use.
 *
 * `credentialedProviders` are the integrations the server holds a usable key
 * for: upstream resolves a `key`-type credential (a stored key or the provider's
 * environment variable) and refuses anything else, so a ChatGPT sign-in cannot
 * start a voice session and saying otherwise would send the user to a dead end.
 */
export type VoiceSessionPlan =
  | {
      kind: "ok";
      model: string;
      /** Broker engine id, when the daemon supplied one (2.7+). */
      engine?: VoiceEngineID;
      /** Transport the browser page should open for this engine. */
      transport?: VoiceTransportKind;
    }
  | { kind: "unavailable"; reason: string };

function engineIdOf(row: VoiceDaemonModel): VoiceEngineID | undefined {
  if (row.engine && VOICE_ENGINES.some((engine) => engine.id === row.engine)) {
    return row.engine as VoiceEngineID;
  }
  const matched = voiceEngineFor(row.model);
  if (matched) return matched.id;
  if (row.provider === "google") return "gemini-live";
  if (row.provider === "xai") return "xai-realtime";
  if (row.transports.includes("webrtc")) return "openai-live";
  if (row.transports.includes("websocket")) return "xai-realtime";
  return undefined;
}

/** The transport this build's browser page can drive for one engine. */
export function voicePageTransport(
  engine: VoiceEngineID,
  transports: readonly VoiceTransportKind[],
): VoiceTransportKind | undefined {
  const has = (kind: VoiceTransportKind): boolean => transports.includes(kind);
  if (engine === "openai-live") return has("webrtc") ? "webrtc" : undefined;
  if (engine === "openai-realtime") {
    if (has("webrtc")) return "webrtc";
    return has("websocket") ? "websocket" : undefined;
  }
  if (engine === "xai-realtime" || engine === "gemini-live") {
    return has("websocket") ? "websocket" : undefined;
  }
  return undefined;
}

export function planVoiceSession(input: {
  enabled: boolean;
  preferred?: string;
  models: readonly string[];
  credentialedProviders: readonly string[];
  /**
   * The daemon's own `voice.models` answer (2.1.3+). When present, availability
   * and the engine/transport choice come from the daemon, which is what lets
   * Console-hosted GPT-Live and custom realtime providers start too. The
   * local table remains the fallback for older daemons.
   */
  daemon?: VoiceModelsAnswer;
}): VoiceSessionPlan {
  if (!input.enabled) {
    return {
      kind: "unavailable",
      reason: "Voice is turned off. Turn on Voice sessions in settings to use it.",
    };
  }
  const wanted = input.preferred?.trim();
  if (input.daemon && input.daemon.models.length > 0) {
    const playable = input.daemon.models.flatMap((row) => {
      if (!row.available) return [];
      const engine = engineIdOf(row);
      if (!engine) return [];
      const transport = voicePageTransport(engine, row.transports);
      if (!transport) return [];
      return [{ row, engine, transport }];
    });
    if (playable.length === 0) {
      return {
        kind: "unavailable",
        reason:
          "No voice model on the server is ready to start. Add a provider key (or connect OpenCode Console), then try again.",
      };
    }
    const wantedEngine = wanted ? voiceEngineFor(wanted) : undefined;
    const preferred = wanted
      ? (playable.find((item) => item.row.model === wanted) ??
        (wantedEngine ? playable.find((item) => item.engine === wantedEngine.id) : undefined))
      : undefined;
    const daemonDefault = input.daemon.default
      ? playable.find((item) => item.row.model === input.daemon?.default)
      : undefined;
    const chosen = preferred ?? daemonDefault ?? playable[0]!;
    return {
      kind: "ok",
      model: chosen.row.model,
      engine: chosen.engine,
      transport: chosen.transport,
    };
  }
  const available = voiceModelsIn(input.models);
  const fallback = available[0];
  if (!fallback) {
    return {
      kind: "unavailable",
      reason:
        "No voice-capable model was found in the model catalog. Voice needs gpt-live, gpt-realtime, grok-voice or gemini-live from a configured provider.",
    };
  }
  const preferredEngine = wanted ? voiceEngineFor(wanted) : undefined;
  const preferred = wanted
    ? available.includes(wanted)
      ? wanted
      : preferredEngine
        ? available.find((m) => voiceEngineFor(m)?.id === preferredEngine.id)
        : undefined
    : undefined;
  const model = preferred ?? fallback;
  const engine = voiceEngineFor(model);
  if (!engine) {
    return {
      kind: "unavailable",
      reason: `Unsupported voice model: ${model}`,
    };
  }
  if (!input.credentialedProviders.includes(engine.provider)) {
    return {
      kind: "unavailable",
      reason: voiceProviderKeyReason(engine.provider),
    };
  }
  return { kind: "ok", model };
}

/**
 * The token the browser page carries: `<exp>.<nonce>.<hmac>`, where the HMAC
 * covers `exp.nonce` and is keyed by the companion password, so verification
 * needs no state and a password change invalidates every outstanding link.
 *
 * The nonce is not decoration. The pairing token's shape is
 * `<exp>.<hmac>` over its own expiry, which is fine there (a minted code is
 * random, and the token is a long-lived credential), but a voice token is
 * consumed exactly once: two mints in the same second would otherwise produce
 * the same string, so the second page would be blocked as "already used" and one
 * user's token would be another's. Measured by `scripts/voice-probe.mjs`.
 */
export type VoiceTokenPurpose = "voice" | "dictate";

export function voiceToken(
  password: string,
  nowMs: number,
  nonce?: string,
  purpose: VoiceTokenPurpose = "voice",
): string {
  const exp = Math.floor((nowMs + VOICE_TOKEN_TTL_MS) / 1000);
  const unique = nonce ?? randomBytes(12).toString("hex");
  return `${exp}.${unique}.${sign(password, `${exp}.${unique}.${purpose}`)}`;
}

/** The token's expiry in ms, or undefined when it is malformed. */
export function voiceTokenExpiryMs(token: string): number | undefined {
  const dot = token.indexOf(".");
  if (dot <= 0) return undefined;
  const expPart = token.slice(0, dot);
  if (!/^\d{1,12}$/.test(expPart)) return undefined;
  return Number(expPart) * 1000;
}

/** True when `token` is well-formed, unexpired and signed for `password` and purpose. */
export function verifyVoiceToken(
  token: string,
  password: string,
  nowMs: number,
  purpose: VoiceTokenPurpose = "voice",
): boolean {
  const expiry = voiceTokenExpiryMs(token);
  if (expiry === undefined || expiry <= nowMs) return false;
  const dot = token.indexOf(".");
  const rest = token.slice(dot + 1);
  const inner = rest.indexOf(".");
  if (inner <= 0) return false;
  const expPart = token.slice(0, dot);
  const nonce = rest.slice(0, inner);
  const signature = rest.slice(inner + 1);
  const expected = sign(password, `${expPart}.${nonce}.${purpose}`);
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Spent tokens, by expiry.
 *
 * The session mint is single-use: a token that leaks (a browser history entry,
 * a referrer) must not be able to spend a provider key a second time. Expired
 * entries are dropped on every write, and the map has a cap so a long-running
 * companion cannot grow one without bound.
 */
export function markVoiceTokenUsed(
  used: Map<string, number>,
  token: string,
  nowMs: number,
  limit = 100,
): void {
  for (const [key, expiry] of used) {
    if (expiry <= nowMs) used.delete(key);
  }
  used.set(token, voiceTokenExpiryMs(token) ?? nowMs + VOICE_TOKEN_TTL_MS);
  while (used.size > limit) {
    const oldest = used.keys().next();
    if (oldest.done) break;
    used.delete(oldest.value);
  }
}

export type VoiceQueueItem =
  | { kind: "transcript"; role: "user" | "assistant"; text: string; raw?: true; at: number }
  /**
   * A spoken request to run. `text` is already the canonical delegation prompt
   * (built by `buildVoiceDelegation`), so whoever sends it does not rebuild it
   * and cannot drift from the shape the timeline parses.
   */
  | { kind: "delegation"; instruction: string; framing?: string; text: string; at: number }
  | { kind: "end"; at: number };

/** Append an item, dropping the oldest when the queue is full. */
export function pushVoiceItem(queue: VoiceQueueItem[], item: VoiceQueueItem): VoiceQueueItem[] {
  const next = [...queue, item];
  return next.length > VOICE_QUEUE_LIMIT ? next.slice(next.length - VOICE_QUEUE_LIMIT) : next;
}

/** A validated transcript body from the page. */
export function parseVoiceTranscript(
  value: unknown,
): { role: "user" | "assistant"; text: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { role?: unknown; text?: unknown };
  if (record.role !== "user" && record.role !== "assistant") return undefined;
  if (typeof record.text !== "string") return undefined;
  const text = record.text.trim().slice(0, VOICE_TEXT_LIMIT);
  if (!text) return undefined;
  return { role: record.role, text };
}

/** A validated session request from the page, before it is forwarded. */
export function parseVoiceSessionRequest(
  value: unknown,
): { model: string; transport: Record<string, unknown> } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { model?: unknown; transport?: unknown };
  if (typeof record.model !== "string" || !record.model.trim()) return undefined;
  const transport = record.transport;
  if (typeof transport !== "object" || transport === null) return undefined;
  const kind = (transport as { type?: unknown }).type;
  if (kind === "websocket") return { model: record.model.trim(), transport: { type: "websocket" } };
  if (kind !== "webrtc") return undefined;
  const sdp = (transport as { sdp?: unknown }).sdp;
  if (typeof sdp !== "string" || !sdp.trim()) return undefined;
  const dcid = (transport as { dcid?: unknown }).dcid;
  const out: Record<string, unknown> = { type: "webrtc", sdp };
  if (typeof dcid === "number" && Number.isInteger(dcid) && dcid >= 0) out.dcid = dcid;
  return { model: record.model.trim(), transport: out };
}

/** The URL the extension opens: the page, its token, and the chosen model. */
export function voicePageUrl(
  base: string,
  token: string,
  model: string,
  options?: { engine?: string; transport?: string },
): string {
  const url = new URL(`${base.replace(/\/+$/, "")}${VOICE_PAGE_PATH}`);
  url.searchParams.set("t", token);
  if (model) url.searchParams.set("model", model);
  if (options?.engine) url.searchParams.set("engine", options.engine);
  if (options?.transport) url.searchParams.set("transport", options.transport);
  return url.toString();
}

/** The page asset, resolved from the bundled `dist/` directory. */
export function voicePagePath(distDir: string): string {
  return join(distDir, "..", "resources", "voice", "index.html");
}

/** The dictation page asset, resolved from the bundled `dist/` directory. */
export function dictatePagePath(distDir: string): string {
  return join(distDir, "..", "resources", "dictate", "index.html");
}

/** The URL the extension opens for a dictation page. */
export function dictatePageUrl(base: string, token: string): string {
  const url = new URL(`${base.replace(/\/+$/, "")}${DICTATE_PAGE_PATH}`);
  url.searchParams.set("t", token);
  return url.toString();
}

export interface DictationConfig {
  model: { providerID: string; id: string };
  language?: string;
}

/** Validate the body of POST /opencode2/dictate/token. */
export function parseDictationConfigBody(value: unknown): DictationConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as { model?: unknown; language?: unknown };
  if (typeof record.model !== "object" || record.model === null || Array.isArray(record.model)) {
    return undefined;
  }
  const model = record.model as { providerID?: unknown; id?: unknown };
  if (typeof model.providerID !== "string" || !model.providerID.trim()) return undefined;
  if (typeof model.id !== "string" || !model.id.trim()) return undefined;
  const out: DictationConfig = {
    model: { providerID: model.providerID.trim(), id: model.id.trim() },
  };
  if (record.language !== undefined) {
    if (typeof record.language !== "string") return undefined;
    const language = record.language.trim();
    if (language) out.language = language;
  }
  return out;
}

/** The API key style upstream resolves: a stored key or the provider's env var. */
export function voiceCredentialProviders(
  integrations: ReadonlyArray<{
    id: string;
    connections?: ReadonlyArray<{ type?: string; method?: string }>;
  }>,
): string[] {
  const out: string[] = [];
  for (const integration of integrations) {
    const usable = (integration.connections ?? []).some(
      (connection) => connection.type === "env" || connection.method === "key",
    );
    if (usable) out.push(integration.id);
  }
  return out;
}

/** Longest accepted provider session config, in bytes of JSON. */
export const VOICE_SESSION_MAX_BYTES = 8_192;

/** A validated provider session config: `{...session, model}` is what the daemon sends. */
export function checkVoiceSessionConfig(
  value: unknown,
):
  | { kind: "empty" }
  | { kind: "ok"; config: Record<string, unknown> }
  | { kind: "error"; message: string } {
  if (value === undefined || value === null || value === "") return { kind: "empty" };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { kind: "error", message: "Voice session config must be a JSON object." };
  }
  const config = value as Record<string, unknown>;
  if (voiceSessionConfigBytes(config) > VOICE_SESSION_MAX_BYTES) {
    return {
      kind: "error",
      message: `Voice session config is larger than ${VOICE_SESSION_MAX_BYTES} bytes.`,
    };
  }
  return { kind: "ok", config };
}

/**
 * The session config as the setting stores it (a JSON string).
 *
 * The daemon merges this into the session it asks the provider for
 * (`{...session, model}`), which is the only way to switch on what a call needs
 * but the broker does not turn on itself. Input transcription is the one that
 * matters here: a provider only transcribes the user's speech when asked, so
 * without this the transcript carries the assistant's half only. The shape is
 * the provider's own and is passed through verbatim rather than modelled: a
 * wrong field produces the provider's error, which the page shows.
 */
export function parseVoiceSessionConfigJson(
  raw: string,
):
  | { kind: "empty" }
  | { kind: "ok"; config: Record<string, unknown> }
  | { kind: "error"; message: string } {
  const text = raw.trim();
  if (!text) return { kind: "empty" };
  if (Buffer.byteLength(text, "utf8") > VOICE_SESSION_MAX_BYTES) {
    return {
      kind: "error",
      message: `Voice session config is larger than ${VOICE_SESSION_MAX_BYTES} bytes.`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unparseable";
    return { kind: "error", message: `Voice session config is not valid JSON: ${detail}` };
  }
  return checkVoiceSessionConfig(parsed);
}

function voiceSessionConfigBytes(config: Record<string, unknown>): number {
  try {
    return Buffer.byteLength(JSON.stringify(config), "utf8");
  } catch {
    // A cyclic or otherwise unserialisable object cannot be forwarded either.
    return Number.MAX_SAFE_INTEGER;
  }
}

/** One line for the composer: the same labels the page's copy uses. */
export function formatVoiceSegment(role: "user" | "assistant", text: string): string {
  return `${role === "user" ? "You" : "Assistant"}: ${text}`;
}

/** HMAC over `value`, keyed by the companion password (see pairing.ts). */
function sign(password: string, value: string): string {
  return createHmac("sha256", password).update(value).digest("hex");
}
