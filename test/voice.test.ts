/**
 * Voice: the pure rules, the token, the transcript queue, and the extension-side
 * watch loop. No browsers, no servers, no timers.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VOICE_QUEUE_LIMIT,
  VOICE_TOKEN_TTL_MS,
  checkVoiceSessionConfig,
  describeVoiceModels,
  formatVoiceSegment,
  markVoiceTokenUsed,
  parseVoiceSessionConfigJson,
  parseVoiceDaemonModels,
  parseVoiceModelsAnswer,
  parseVoiceSessionRequest,
  parseVoiceTranscript,
  planVoiceSession,
  pushVoiceItem,
  verifyVoiceToken,
  voiceCredentialProviders,
  voiceEngineFor,
  voiceModelsIn,
  voicePagePath,
  voicePageUrl,
  dictatePagePath,
  dictatePageUrl,
  parseDictationConfigBody,
  voiceToken,
  voiceTokenExpiryMs,
  VOICE_ENGINES,
  type VoiceQueueItem,
} from "../src/voice";
import { VoiceService, type VoiceDelegationItem, type VoiceServiceDeps } from "../src/voiceService";
import { buildVoiceDelegation } from "../src/voiceDelegation";
import { matchVoiceRoute } from "../src/companionVoiceRoutes";

const NOW = 1_700_000_000_000;
const PASSWORD = "companion-secret";

test("voice and dictation tokens are purpose-separated", () => {
  const voice = voiceToken(PASSWORD, NOW, "nonce-1", "voice");
  const dictate = voiceToken(PASSWORD, NOW, "nonce-2", "dictate");
  assert.equal(verifyVoiceToken(voice, PASSWORD, NOW, "voice"), true);
  assert.equal(verifyVoiceToken(voice, PASSWORD, NOW, "dictate"), false);
  assert.equal(verifyVoiceToken(dictate, PASSWORD, NOW, "dictate"), true);
  assert.equal(verifyVoiceToken(dictate, PASSWORD, NOW, "voice"), false);
  assert.equal(verifyVoiceToken(voice, PASSWORD, NOW), true, "default purpose stays voice");
});

test("dictation config and page helpers validate model and build URL", () => {
  assert.deepEqual(
    parseDictationConfigBody({ model: { providerID: "openai", id: "whisper" }, language: "en" }),
    { model: { providerID: "openai", id: "whisper" }, language: "en" },
  );
  assert.equal(parseDictationConfigBody({}), undefined);
  assert.equal(parseDictationConfigBody({ model: { providerID: "", id: "x" } }), undefined);
  assert.equal(
    parseDictationConfigBody({ model: { providerID: "a", id: "b" }, language: 3 }),
    undefined,
  );
  assert.match(dictatePagePath("dist"), /resources[\\/]dictate[\\/]index\.html$/);
  const url = new URL(dictatePageUrl("http://127.0.0.1:12421/", "tok"));
  assert.equal(url.pathname, "/opencode2/dictate");
  assert.equal(url.searchParams.get("t"), "tok");
});

test("engine lookup accepts a bare family and its versions, and nothing else", () => {
  assert.equal(voiceEngineFor("gpt-realtime")?.provider, "openai");
  assert.equal(voiceEngineFor("gpt-realtime-2.1")?.provider, "openai");
  assert.equal(voiceEngineFor("gpt-live")?.provider, "openai");
  assert.equal(voiceEngineFor("grok-voice")?.provider, "xai");
  assert.equal(voiceEngineFor("grok-voice-3")?.provider, "xai");
  assert.equal(voiceEngineFor("grokvoice"), undefined, "the family is dash-separated");
  assert.equal(voiceEngineFor("grok-voice3"), undefined);
  assert.equal(voiceEngineFor("claude-opus-5"), undefined);
  assert.equal(voiceEngineFor(""), undefined);
});

test("the transport rules match the broker: gpt-live is WebRTC only, grok-voice is WebSocket only", () => {
  assert.deepEqual(voiceEngineFor("gpt-live-2")?.transports, ["webrtc"]);
  assert.deepEqual(voiceEngineFor("grok-voice-1")?.transports, ["websocket"]);
  assert.deepEqual(voiceEngineFor("gpt-realtime-2")?.transports, ["webrtc", "websocket"]);
});

test("catalogue filtering keeps engine order, not catalogue order", () => {
  const models = ["grok-voice-3", "claude-opus-5", "gpt-realtime-2.1", "gpt-live-2"];
  assert.deepEqual(voiceModelsIn(models), ["gpt-live-2", "gpt-realtime-2.1", "grok-voice-3"]);
});

test("the discovery view reports transports and availability, and defaults to the first usable engine", () => {
  const none = describeVoiceModels({ credentialedProviders: [] });
  assert.equal(none.default, undefined);
  assert.equal(none.models.length, VOICE_ENGINES.length);
  assert.equal(
    none.models.every((row) => !row.available && typeof row.reason === "string"),
    true,
  );

  const openaiOnly = describeVoiceModels({ credentialedProviders: ["openai"] });
  assert.equal(
    openaiOnly.default,
    "gpt-live",
    "engine order decides the default, not the provider order",
  );
  assert.deepEqual(
    openaiOnly.models.map((row) => [row.model, row.provider, row.available]),
    [
      ["gpt-live", "openai", true],
      ["gpt-realtime", "openai", true],
      ["grok-voice", "xai", false],
      ["gemini-live", "google", false],
    ],
  );
  assert.deepEqual(openaiOnly.models[0]?.transports, ["webrtc"]);
  assert.deepEqual(openaiOnly.models[1]?.transports, ["webrtc", "websocket"]);
  assert.deepEqual(openaiOnly.models[2]?.transports, ["websocket"]);
  assert.deepEqual(openaiOnly.models[3]?.transports, ["websocket"]);
  assert.equal(openaiOnly.models[0]?.reason, undefined);

  const xaiOnly = describeVoiceModels({ credentialedProviders: ["xai"] });
  assert.equal(xaiOnly.default, "grok-voice");
  assert.match(xaiOnly.models[0]?.reason ?? "", /OpenAI API key/);
});

test("plan refuses a disabled feature, an empty catalogue, and a missing key", () => {
  const models = ["gpt-realtime-2.1"];
  assert.deepEqual(
    planVoiceSession({ enabled: false, models, credentialedProviders: ["openai"] }),
    {
      kind: "unavailable",
      reason: "Voice is turned off. Turn on Voice sessions in settings to use it.",
    },
  );
  assert.equal(
    planVoiceSession({
      enabled: true,
      models: ["claude-opus-5"],
      credentialedProviders: ["openai"],
    }).kind,
    "unavailable",
  );
  const noKey = planVoiceSession({ enabled: true, models, credentialedProviders: [] });
  assert.equal(noKey.kind, "unavailable");
  assert.match(noKey.kind === "unavailable" ? noKey.reason : "", /OpenAI API key/);
  assert.match(noKey.kind === "unavailable" ? noKey.reason : "", /ChatGPT sign-in/);
});

test("plan prefers the first eligible model, and honours an explicit choice", () => {
  const models = ["gpt-realtime-2.1", "grok-voice-3"];
  assert.deepEqual(
    planVoiceSession({ enabled: true, models, credentialedProviders: ["openai", "xai"] }),
    { kind: "ok", model: "gpt-realtime-2.1" },
  );
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      preferred: "grok-voice-3",
      models,
      credentialedProviders: ["openai", "xai"],
    }),
    { kind: "ok", model: "grok-voice-3" },
  );
  // A pinned model the broker does not know is ignored, not used.
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      preferred: "claude-opus-5",
      models,
      credentialedProviders: ["openai", "xai"],
    }),
    { kind: "ok", model: "gpt-realtime-2.1" },
  );
  // A known family that the catalog does not offer must also fall back.
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      preferred: "gpt-live",
      models: ["grok-voice-3"],
      credentialedProviders: ["openai", "xai"],
    }),
    { kind: "ok", model: "grok-voice-3" },
  );
});

test("only a key type connection (or an env var) counts as a usable provider key", () => {
  const providers = voiceCredentialProviders([
    { id: "openai", connections: [{ type: "oauth", method: "oauth" }] },
    { id: "xai", connections: [{ type: "env" }] },
    { id: "groq", connections: [{ method: "key" }] },
    { id: "empty" },
  ]);
  assert.deepEqual(providers, ["xai", "groq"]);
});

test("two tokens minted in the same instant are different, and both verify", () => {
  // The reason the token carries a nonce: a deterministic token would make the
  // second page look like a replay of the first, and one user's link would open
  // another's session. Measured by `scripts/voice-probe.mjs`.
  const a = voiceToken(PASSWORD, NOW);
  const b = voiceToken(PASSWORD, NOW);
  assert.notEqual(a, b);
  assert.equal(verifyVoiceToken(a, PASSWORD, NOW), true);
  assert.equal(verifyVoiceToken(b, PASSWORD, NOW), true);
  assert.equal(voiceTokenExpiryMs(a), NOW + VOICE_TOKEN_TTL_MS);
});

test("a voice token round trips, expires, and rejects tampering and other passwords", () => {
  const token = voiceToken(PASSWORD, NOW);
  assert.equal(verifyVoiceToken(token, PASSWORD, NOW), true);
  assert.equal(voiceTokenExpiryMs(token), NOW + VOICE_TOKEN_TTL_MS);
  assert.equal(
    verifyVoiceToken(token, PASSWORD, NOW + VOICE_TOKEN_TTL_MS),
    false,
    "expired at its own edge",
  );
  assert.equal(verifyVoiceToken(token, "other-secret", NOW), false);
  assert.equal(verifyVoiceToken(`${token}x`, PASSWORD, NOW), false);
  const [exp, nonce, signature] = token.split(".");
  // A forged expiry does not re-sign the nonce, so the signature no longer fits.
  assert.equal(verifyVoiceToken(`99999999999.${nonce}.${signature}`, PASSWORD, NOW), false);
  assert.equal(verifyVoiceToken(`${exp}.${nonce}`, PASSWORD, NOW), false, "no signature");
  assert.equal(verifyVoiceToken(`${exp}..${signature}`, PASSWORD, NOW), false, "no nonce");
  assert.equal(verifyVoiceToken("garbage", PASSWORD, NOW), false);
  assert.equal(verifyVoiceToken(".abc", PASSWORD, NOW), false);
});

test("spent tokens are remembered, pruned by expiry, and capped", () => {
  const used = new Map<string, number>();
  const a = voiceToken(PASSWORD, NOW);
  markVoiceTokenUsed(used, a, NOW);
  assert.equal(used.has(a), true);
  // An expired entry is dropped on the next write, so the map cannot grow with
  // tokens that can no longer authorise anything.
  const later = NOW + VOICE_TOKEN_TTL_MS + 1;
  markVoiceTokenUsed(used, voiceToken(PASSWORD, later), later);
  assert.equal(used.has(a), false);
  for (let i = 0; i < 5; i += 1) markVoiceTokenUsed(used, voiceToken(PASSWORD, later), later, 2);
  assert.ok(used.size <= 2);
});

test("the transcript queue is capped, oldest first", () => {
  let queue: VoiceQueueItem[] = [];
  for (let i = 0; i < VOICE_QUEUE_LIMIT + 5; i += 1) {
    queue = pushVoiceItem(queue, { kind: "transcript", role: "user", text: `t${i}`, at: i });
  }
  assert.equal(queue.length, VOICE_QUEUE_LIMIT);
  const first = queue[0];
  assert.equal(first?.kind === "transcript" ? first.text : "", "t5");
});

test("a transcript body is validated before it is queued", () => {
  assert.deepEqual(parseVoiceTranscript({ role: "user", text: " hi " }), {
    role: "user",
    text: "hi",
  });
  assert.equal(parseVoiceTranscript({ role: "system", text: "hi" }), undefined);
  assert.equal(parseVoiceTranscript({ role: "user", text: "   " }), undefined);
  assert.equal(parseVoiceTranscript({ role: "user" }), undefined);
  assert.equal(parseVoiceTranscript(null), undefined);
  const long = parseVoiceTranscript({ role: "assistant", text: "x".repeat(20_000) });
  assert.equal(long?.text.length, 8_000);
});

test("a session request is validated, and a WebRTC data channel id survives only when sane", () => {
  assert.deepEqual(
    parseVoiceSessionRequest({
      model: "gpt-realtime-2.1",
      transport: { type: "webrtc", sdp: "v=0" },
    }),
    { model: "gpt-realtime-2.1", transport: { type: "webrtc", sdp: "v=0" } },
  );
  assert.deepEqual(
    parseVoiceSessionRequest({
      model: "gpt-realtime-2.1",
      transport: { type: "webrtc", sdp: "v=0", dcid: 7 },
    }),
    { model: "gpt-realtime-2.1", transport: { type: "webrtc", sdp: "v=0", dcid: 7 } },
  );
  assert.deepEqual(
    parseVoiceSessionRequest({ model: "m", transport: { type: "webrtc", sdp: "s", dcid: -1 } }),
    { model: "m", transport: { type: "webrtc", sdp: "s" } },
  );
  // Unknown transport fields are dropped: this body is forwarded to the daemon.
  assert.deepEqual(
    parseVoiceSessionRequest({ model: " m ", transport: { type: "websocket", url: "wss://evil" } }),
    { model: "m", transport: { type: "websocket" } },
  );
  assert.equal(
    parseVoiceSessionRequest({ model: "", transport: { type: "websocket" } }),
    undefined,
  );
  assert.equal(parseVoiceSessionRequest({ model: "m", transport: { type: "webrtc" } }), undefined);
  assert.equal(parseVoiceSessionRequest({ model: "m" }), undefined);
});

test("the page URL carries the token and the model, encoded", () => {
  const url = voicePageUrl("http://127.0.0.1:12421/", "abc.def", "gpt-realtime-2.1");
  assert.equal(url, "http://127.0.0.1:12421/opencode2/voice?t=abc.def&model=gpt-realtime-2.1");
  const bare = voicePageUrl("http://host:1", "t", "");
  assert.equal(bare, "http://host:1/opencode2/voice?t=t");
});

test("the page asset resolves beside the bundle", () => {
  const resolved = voicePagePath("C:\\ext\\dist");
  assert.match(resolved.replace(/\\/g, "/"), /\/ext\/resources\/voice\/index\.html$/);
});

test("segments are labelled the way the page's copy labels them", () => {
  assert.equal(formatVoiceSegment("user", "hello"), "You: hello");
  assert.equal(formatVoiceSegment("assistant", "hi there"), "Assistant: hi there");
});

test("the provider session config is optional, and only a JSON object under the cap is accepted", () => {
  assert.deepEqual(parseVoiceSessionConfigJson(""), { kind: "empty" });
  assert.deepEqual(parseVoiceSessionConfigJson("   "), { kind: "empty" });
  assert.deepEqual(parseVoiceSessionConfigJson('{"audio":{"input":{}}}'), {
    kind: "ok",
    config: { audio: { input: {} } },
  });
  const bad = parseVoiceSessionConfigJson("{nope");
  assert.equal(bad.kind, "error");
  assert.match(bad.kind === "error" ? bad.message : "", /not valid JSON/);
  assert.equal(parseVoiceSessionConfigJson("[1,2]").kind, "error");
  assert.equal(parseVoiceSessionConfigJson('"text"').kind, "error");
  const huge = parseVoiceSessionConfigJson(`{"a":"${"x".repeat(9_000)}"}`);
  assert.equal(huge.kind, "error");
  assert.match(huge.kind === "error" ? huge.message : "", /larger than/);
});

test("the wire form of the session config is checked the same way", () => {
  assert.deepEqual(checkVoiceSessionConfig(undefined), { kind: "empty" });
  assert.equal(checkVoiceSessionConfig([]).kind, "error");
  assert.deepEqual(checkVoiceSessionConfig({ voice: "alloy" }), {
    kind: "ok",
    config: { voice: "alloy" },
  });
});

test("open() carries the session config to the mint, and refuses a broken one", async () => {
  const seen: Array<Record<string, unknown> | undefined> = [];
  const withConfig = harness({
    sessionConfigJson: () => '{"audio":{"input":{"transcription":{"model":"gpt-4o-transcribe"}}}}',
    mintToken: async (session) => {
      seen.push(session);
      return { token: "tok", ttlMs: VOICE_TOKEN_TTL_MS };
    },
  });
  await withConfig.service.open();
  assert.deepEqual(seen, [{ audio: { input: { transcription: { model: "gpt-4o-transcribe" } } } }]);
  withConfig.service.stop();

  let minted = 0;
  const broken = harness({
    sessionConfigJson: () => "{oops",
    mintToken: async () => {
      minted += 1;
      return { token: "tok", ttlMs: VOICE_TOKEN_TTL_MS };
    },
  });
  const refused = await broken.service.open();
  assert.equal(refused.kind, "unavailable");
  assert.match(refused.kind === "unavailable" ? refused.reason : "", /not valid JSON/);
  assert.equal(minted, 0, "a broken config never reaches the companion");
});

// ---- the watch loop --------------------------------------------------------

interface Harness {
  service: VoiceService;
  transcripts: string[];
  delegations: VoiceDelegationItem[];
  ends: string[];
  endModes: Array<string | undefined>;
  pending: VoiceQueueItem[][];
  next: () => Promise<void>;
  timers: number;
}

function harness(overrides: Partial<VoiceServiceDeps> = {}): Harness {
  const transcripts: string[] = [];
  const delegations: VoiceDelegationItem[] = [];
  const ends: string[] = [];
  const endModes: Array<string | undefined> = [];
  const pending: VoiceQueueItem[][] = [];
  const timers: Array<() => void> = [];
  let clock = NOW;
  const deps: VoiceServiceDeps = {
    enabled: () => true,
    preferredModel: () => "",
    catalogue: async () => ["gpt-realtime-2.1"],
    credentialedProviders: async () => ["openai"],
    companionBaseUrl: async () => "http://127.0.0.1:12421",
    sessionConfigJson: () => "",
    mintToken: async () => ({ token: "tok", ttlMs: VOICE_TOKEN_TTL_MS }),
    mintDictation: async () => ({ token: "dtok", ttlMs: VOICE_TOKEN_TTL_MS }),
    dictatePageUrl,
    drain: async () => (pending.length > 0 ? pending.shift() : []),
    open: async () => undefined,
    log: { info: () => undefined, debug: () => undefined, error: () => undefined },
    onTranscript: (text) => transcripts.push(text),
    onDelegation: (delegation) => delegations.push(delegation),
    onEnd: (reason, mode) => {
      ends.push(reason);
      endModes.push(mode);
    },
    now: () => clock,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => undefined,
    ...overrides,
  };
  const service = new VoiceService(deps);
  return {
    service,
    transcripts,
    delegations,
    ends,
    endModes,
    pending,
    timers: timers.length,
    // Drive the most recently armed timer.
    next: async () => {
      const fn = timers.pop();
      assert.ok(fn, "a poll was armed");
      fn();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test("open() mints, opens once, and never returns the token", async () => {
  const seen: string[] = [];
  const h = harness({ open: async (url) => void seen.push(url) });
  const result = await h.service.open();
  assert.deepEqual(result, { kind: "ok", model: "gpt-realtime-2.1" });
  assert.equal(seen.length, 1);
  assert.match(seen[0] ?? "", /\/opencode2\/voice\?t=tok&model=gpt-realtime-2\.1$/);
  assert.equal(JSON.stringify(result).includes("tok"), false, "the token stays out of the reply");
  assert.equal(h.service.watching, true);
  h.service.stop();
});

test("open() explains every refusal instead of opening a page", async () => {
  let opened = 0;
  const open = async (): Promise<void> => void (opened += 1);

  const disabled = harness({ enabled: () => false, open });
  assert.equal((await disabled.service.open()).kind, "unavailable");

  const noCatalog = harness({
    catalogue: async () => {
      throw new Error("daemon down");
    },
    open,
  });
  const catalogueFailure = await noCatalog.service.open();
  assert.match(
    catalogueFailure.kind === "unavailable" ? catalogueFailure.reason : "",
    /not reachable/,
  );

  const noKey = harness({ credentialedProviders: async () => [], open });
  assert.equal((await noKey.service.open()).kind, "unavailable");

  const noBase = harness({ companionBaseUrl: async () => undefined, open });
  const noBaseResult = await noBase.service.open();
  assert.match(noBaseResult.kind === "unavailable" ? noBaseResult.reason : "", /companion/i);

  const noMint = harness({ mintToken: async () => undefined, open });
  assert.equal((await noMint.service.open()).kind, "unavailable");

  const badOpen = harness({
    open: async () => {
      throw new Error("no browser");
    },
  });
  const openFailure = await badOpen.service.open();
  assert.match(openFailure.kind === "unavailable" ? openFailure.reason : "", /no browser/);

  assert.equal(opened, 0, "a refusal never opened the page");
});

test("a second open() while watching is refused", async () => {
  const h = harness();
  await h.service.open();
  const second = await h.service.open();
  assert.equal(second.kind, "unavailable");
  h.service.stop();
});

test("two simultaneous open() calls mint and open only once", async () => {
  let opened = 0;
  let minted = 0;
  const h = harness({
    mintToken: async () => {
      minted += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { token: `tok-${minted}`, ttlMs: VOICE_TOKEN_TTL_MS };
    },
    open: async () => {
      opened += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  });
  const first = h.service.open();
  const second = h.service.open();
  const results = await Promise.all([first, second]);
  assert.equal(results.filter((r) => r.kind === "ok").length, 1);
  assert.equal(results.filter((r) => r.kind === "unavailable").length, 1);
  assert.equal(opened, 1);
  assert.equal(minted, 1);
  h.service.stop();
});

test("poll() batches segments, inserts them once, and stops on end", async () => {
  const h = harness();
  await h.service.open();
  h.pending.push([
    { kind: "transcript", role: "user", text: "hello", at: NOW },
    { kind: "transcript", role: "assistant", text: "hi", at: NOW },
  ]);
  await h.service.poll();
  assert.deepEqual(h.transcripts, ["You: hello\nAssistant: hi"]);

  h.pending.push([{ kind: "end", at: NOW }]);
  await h.service.poll();
  assert.deepEqual(h.ends, ["ended"]);
  assert.equal(h.service.watching, false, "an ended call stops watching");

  // A late drain after the end must not insert anything.
  h.pending.push([{ kind: "transcript", role: "user", text: "late", at: NOW }]);
  await h.service.poll();
  assert.equal(h.transcripts.length, 1);
});

test("a delegation is handed over with its canonical prompt, before any transcript", async () => {
  const h = harness();
  await h.service.open();
  const text = buildVoiceDelegation({ instruction: "run the tests", framing: "Said it would." });
  const order: string[] = [];
  h.service.setSink({
    onTranscript: (value) => {
      order.push("transcript");
      h.transcripts.push(value);
    },
    onDelegation: (delegation) => {
      order.push("delegation");
      h.delegations.push(delegation);
    },
    onEnd: (reason) => h.ends.push(reason),
  });
  h.pending.push([
    { kind: "transcript", role: "user", text: "also hello", at: NOW },
    { kind: "delegation", instruction: "run the tests", framing: "Said it would.", text, at: NOW },
  ]);
  await h.service.poll();
  assert.deepEqual(h.delegations, [
    { instruction: "run the tests", framing: "Said it would.", text },
  ]);
  assert.deepEqual(
    order,
    ["delegation", "transcript"],
    "a request is sent before a draft is staged",
  );
});

test("three unanswered drains in a row give up, and one answer resets the count", async () => {
  let answered = true;
  const flaky = harness({ drain: async () => (answered ? [] : undefined) });
  await flaky.service.open();

  answered = false;
  await flaky.service.poll();
  assert.deepEqual(flaky.ends, [], "one miss is not a dead watch");

  answered = true;
  await flaky.service.poll();
  await flaky.service.poll();
  assert.deepEqual(flaky.ends, [], "an answer in between resets the count");

  answered = false;
  await flaky.service.poll();
  await flaky.service.poll();
  assert.deepEqual(flaky.ends, [], "two misses are still not three");
  await flaky.service.poll();
  assert.deepEqual(flaky.ends, ["lost"]);
  assert.equal(flaky.service.watching, false);
});

test("dictate() opens the dictation page, stages raw text, and ends in dictate mode", async () => {
  const opened: string[] = [];
  const seen: unknown[] = [];
  const h = harness({
    mintDictation: async (config) => {
      seen.push(config);
      return { token: "dtok", ttlMs: VOICE_TOKEN_TTL_MS };
    },
    open: async (url) => void opened.push(url),
  });
  const result = await h.service.dictate({ model: { providerID: "openai", id: "whisper" } });
  assert.deepEqual(result, { kind: "ok" });
  assert.deepEqual(seen, [{ model: { providerID: "openai", id: "whisper" } }]);
  assert.equal(opened.length, 1);
  assert.match(opened[0] ?? "", /\/opencode2\/dictate\?t=dtok$/);
  assert.equal(JSON.stringify(result).includes("dtok"), false);
  assert.equal(h.service.watching, true);

  h.pending.push([
    { kind: "transcript", role: "user", text: "hello dictated words", raw: true, at: NOW },
    { kind: "transcript", role: "user", text: "voice words", at: NOW },
  ]);
  await h.service.poll();
  assert.deepEqual(h.transcripts, ["hello dictated words\nYou: voice words"]);

  h.pending.push([{ kind: "end", at: NOW }]);
  await h.service.poll();
  assert.deepEqual(h.ends, ["ended"]);
  assert.deepEqual(h.endModes, ["dictate"]);
  assert.equal(h.service.watching, false);
});

test("dictate() refuses without a companion, without a mint, on open failure, or while busy", async () => {
  let opened = 0;
  const noBase = harness({
    companionBaseUrl: async () => undefined,
    open: async () => void (opened += 1),
  });
  const noBaseResult = await noBase.service.dictate({ model: { providerID: "o", id: "w" } });
  assert.match(noBaseResult.kind === "unavailable" ? noBaseResult.reason : "", /companion/i);
  const noMint = harness({
    mintDictation: async () => undefined,
    open: async () => void (opened += 1),
  });
  assert.equal(
    (await noMint.service.dictate({ model: { providerID: "o", id: "w" } })).kind,
    "unavailable",
  );
  const badOpen = harness({
    open: async () => {
      throw new Error("no browser");
    },
  });
  const failure = await badOpen.service.dictate({ model: { providerID: "o", id: "w" } });
  assert.match(failure.kind === "unavailable" ? failure.reason : "", /no browser/);
  assert.equal(opened, 0);

  const busy = harness();
  await busy.service.dictate({ model: { providerID: "o", id: "w" } });
  const second = await busy.service.dictate({ model: { providerID: "o", id: "w" } });
  assert.equal(second.kind, "unavailable");
  busy.service.stop();
});

test("the watch has a hard deadline", async () => {
  let clock = NOW;
  const h = harness({ now: () => clock });
  h.service.start();
  clock += 90 * 60 * 1000;
  await h.service.poll();
  assert.deepEqual(h.ends, ["timeout"]);
  assert.equal(h.service.watching, false);
});

test("stop() ends the watch silently", async () => {
  const h = harness();
  await h.service.open();
  h.service.stop();
  assert.equal(h.service.watching, false);
  assert.deepEqual(h.ends, [], "disposal is not an end the user should be told about");
});

test("the delegation route is the page's, and is not the page itself", () => {
  assert.equal(matchVoiceRoute("/opencode2/voice/delegate"), "delegate");
  assert.equal(matchVoiceRoute("/opencode2/voice"), "page");
  assert.equal(matchVoiceRoute("/opencode2/voice/transcript"), "transcript");
  assert.equal(matchVoiceRoute("/opencode2/voice/delegates"), undefined);
});

test("parseVoiceDaemonModels keeps only startable rows and known transports", () => {
  const rows = parseVoiceDaemonModels({
    models: [
      { model: "gpt-live", provider: "openai", transports: ["webrtc"], available: true },
      {
        model: "gemini-3.8-live",
        provider: "google",
        transports: ["websocket", "carrier-pigeon"],
        available: true,
      },
      {
        model: "gpt-live-console",
        provider: "openai",
        transports: ["webrtc"],
        available: false,
        integration: "console",
        workspace: "ws_1",
      },
      { model: "", provider: "openai", transports: ["webrtc"], available: true },
      { model: "no-transports", provider: "openai", transports: [], available: true },
      { model: "unknown-transport", provider: "openai", transports: ["smoke-signal"] },
      "nope",
      null,
    ],
  });
  assert.deepEqual(rows, [
    { model: "gpt-live", provider: "openai", transports: ["webrtc"], available: true },
    { model: "gemini-3.8-live", provider: "google", transports: ["websocket"], available: true },
    {
      model: "gpt-live-console",
      provider: "openai",
      transports: ["webrtc"],
      available: false,
      integration: "console",
      workspace: "ws_1",
    },
  ]);
});

test("parseVoiceDaemonModels accepts a bare array and rejects junk", () => {
  assert.equal(
    parseVoiceDaemonModels([{ model: "grok-voice", provider: "xai", transports: ["websocket"] }])
      .length,
    1,
  );
  assert.deepEqual(parseVoiceDaemonModels(undefined), []);
  assert.deepEqual(parseVoiceDaemonModels({ models: "nope" }), []);
});

test("the daemon's engine list wins over the local table", () => {
  const daemon = parseVoiceDaemonModels([
    {
      model: "gemini-3.8-live",
      provider: "google",
      transports: ["websocket"],
      available: true,
    },
    {
      model: "gpt-live-console",
      provider: "openai",
      transports: ["webrtc"],
      available: false,
      integration: "console",
      workspace: "ws_1",
    },
  ]);
  const view = describeVoiceModels({
    credentialedProviders: ["openai", "google"],
    daemon: { models: daemon },
  });
  assert.deepEqual(
    view.models.map((row) => [row.model, row.provider, row.transports.join(","), row.available]),
    [
      ["gemini-3.8-live", "google", "websocket", true],
      ["gpt-live-console", "openai", "webrtc", false],
    ],
  );
  assert.equal(view.default, "gemini-3.8-live", "the daemon's own order decides");
  const [firstRow, secondRow] = view.models;
  assert.ok(firstRow);
  assert.ok(secondRow);
  assert.equal(firstRow.reason, undefined);
  assert.equal(typeof secondRow.reason, "string", "an unavailable engine still explains itself");
  assert.equal(secondRow.integration, "console");
  assert.equal(secondRow.workspace, "ws_1");
});

test("plan uses the daemon's engine and availability for Console and custom realtime models", () => {
  const daemon = parseVoiceModelsAnswer({
    models: [
      {
        model: "opencode/gpt-live",
        name: "GPT Live",
        provider: "opencode",
        engine: "openai-live",
        transports: ["webrtc"],
        available: true,
      },
      {
        model: "acme/custom-rt",
        name: "Acme Realtime",
        provider: "acme",
        engine: "openai-realtime",
        transports: ["websocket"],
        available: true,
      },
      {
        model: "google/gemini-3.8-live",
        name: "Gemini Live",
        provider: "google",
        engine: "gemini-live",
        transports: ["websocket"],
        available: true,
      },
    ],
    default: "opencode/gpt-live",
  });
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      models: [],
      credentialedProviders: [],
      daemon,
    }),
    { kind: "ok", model: "opencode/gpt-live", engine: "openai-live", transport: "webrtc" },
  );
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      preferred: "gemini-3.8-live",
      models: [],
      credentialedProviders: [],
      daemon,
    }),
    { kind: "ok", model: "google/gemini-3.8-live", engine: "gemini-live", transport: "websocket" },
  );
  assert.deepEqual(
    planVoiceSession({
      enabled: true,
      preferred: "acme/custom-rt",
      models: [],
      credentialedProviders: [],
      daemon,
    }),
    { kind: "ok", model: "acme/custom-rt", engine: "openai-realtime", transport: "websocket" },
  );
  const none = planVoiceSession({
    enabled: true,
    models: [],
    credentialedProviders: [],
    daemon: parseVoiceModelsAnswer({
      models: [
        {
          model: "opencode/gpt-live",
          provider: "opencode",
          engine: "openai-live",
          transports: ["webrtc"],
          available: false,
        },
      ],
    }),
  });
  assert.equal(none.kind, "unavailable");
  assert.match(none.kind === "unavailable" ? none.reason : "", /ready to start/);
});

test("voicePageUrl forwards the engine and transport hints", () => {
  const url = new URL(
    voicePageUrl("http://127.0.0.1:12421/", "abc.def", "google/gemini-3.8-live", {
      engine: "gemini-live",
      transport: "websocket",
    }),
  );
  assert.equal(url.searchParams.get("engine"), "gemini-live");
  assert.equal(url.searchParams.get("transport"), "websocket");
  assert.equal(url.searchParams.get("model"), "google/gemini-3.8-live");
});

test("an unavailable provider without specific copy still gets a sentence", () => {
  const daemon = parseVoiceDaemonModels([
    { model: "gemini-3.8-live", provider: "google", transports: ["websocket"], available: false },
  ]);
  const view = describeVoiceModels({ credentialedProviders: [], daemon: { models: daemon } });
  const [row] = view.models;
  assert.ok(row);
  assert.match(row.reason ?? "", /Google API key/);
  assert.equal(view.default, undefined, "nothing available means no default");
});

test("an empty daemon list falls back to the local table", () => {
  const view = describeVoiceModels({ credentialedProviders: ["openai"], daemon: { models: [] } });
  assert.deepEqual(
    view.models.map((row) => row.model),
    ["gpt-live", "gpt-realtime", "grok-voice", "gemini-live"],
  );
  assert.equal(view.default, "gpt-live");
});

test("gemini model ids match the gemini-live engine, including versioned and prefixed ids", () => {
  assert.equal(voiceEngineFor("gemini-3.8-live")?.id, "gemini-live");
  assert.equal(voiceEngineFor("gemini-3.8-live-preview")?.provider, "google");
  assert.equal(voiceEngineFor("google/gemini-3.8-live")?.transports.join(","), "websocket");
  assert.equal(voiceEngineFor("grok-voice-3")?.id, "xai-realtime");
  assert.deepEqual(voiceModelsIn(["gemini-3.8-live", "grok-voice-3", "gpt-live"]), [
    "gpt-live",
    "grok-voice-3",
    "gemini-3.8-live",
  ]);
});

test("daemon rows keep engine and name when the server reports them", () => {
  const rows = parseVoiceDaemonModels([
    {
      model: "acme/custom-rt",
      name: "Acme Realtime",
      provider: "acme",
      engine: "openai-realtime",
      transports: ["websocket"],
      available: true,
    },
  ]);
  assert.deepEqual(rows, [
    {
      model: "acme/custom-rt",
      name: "Acme Realtime",
      provider: "acme",
      engine: "openai-realtime",
      transports: ["websocket"],
      available: true,
    },
  ]);
  const view = describeVoiceModels({ credentialedProviders: [], daemon: { models: rows } });
  assert.equal(view.models[0]?.engine, "openai-realtime");
  assert.equal(view.models[0]?.name, "Acme Realtime");
});

test("the daemon's own default is kept, and only when it is startable", () => {
  const answer = parseVoiceModelsAnswer({
    models: [
      { model: "gpt-live", provider: "openai", transports: ["webrtc"], available: true },
      { model: "gemini-3.8-live", provider: "google", transports: ["websocket"], available: true },
      { model: "gpt-live-console", provider: "openai", transports: ["webrtc"], available: false },
    ],
    default: "gemini-3.8-live",
  });
  assert.equal(answer.default, "gemini-3.8-live");
  assert.equal(
    describeVoiceModels({ credentialedProviders: [], daemon: answer }).default,
    "gemini-3.8-live",
    "the daemon's preference wins over row order",
  );

  const stale = parseVoiceModelsAnswer({
    models: [
      { model: "gpt-live", provider: "openai", transports: ["webrtc"], available: true },
      { model: "gpt-live-console", provider: "openai", transports: ["webrtc"], available: false },
    ],
    default: "gpt-live-console",
  });
  assert.equal(
    describeVoiceModels({ credentialedProviders: [], daemon: stale }).default,
    "gpt-live",
    "a default that cannot start is ignored rather than offered",
  );
});

test("a bare array answer has no default of its own", () => {
  const answer = parseVoiceModelsAnswer([
    { model: "grok-voice", provider: "xai", transports: ["websocket"], available: true },
  ]);
  assert.equal(answer.default, undefined);
  assert.equal(answer.models.length, 1);
});
