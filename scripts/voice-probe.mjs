/* Voice route probe: proves the companion's voice surface end to end, with a
 * fake daemon standing in for the real one, so it needs no browser, no provider
 * key and no OpenAI account.
 *
 * Run: node scripts/voice-probe.mjs
 *
 * What it checks, in order:
 *   1. the page is served only for a valid token, with the CSP and the
 *      no-referrer header, and the token never appears in the page
 *   2. an unknown/expired token is refused with the one body the page maps
 *   3. a token mints exactly ONE session (the second call is a 409), so a leaked
 *      link cannot spend a provider key twice
 *   4. a cross-origin POST is refused even with a valid token
 *   5. the session request reaches the daemon with the daemon's own auth and the
 *      provider session config merged in, and the daemon's answer (and its
 *      error, verbatim) comes back
 *   6. transcripts and the end marker are queued and drained exactly once
 *   7. a spoken request becomes the canonical Voice delegation prompt (the shape
 *      every client parses) and an empty one is refused
 *
 * The fake daemon is a http server on loopback that answers the one route the
 * route module forwards to; its credentials are passed in, so the probe also
 * proves the companion used them.
 */
import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { fileURLToPath } from "node:url";
import { CompanionServer } from "../src/companionCore.ts";
import { dictatePagePath, voicePagePath } from "../src/voice.ts";

const USERNAME = "opencode";
const PASSWORD = "probe-password";

/** A free loopback port, released before the companion binds it. */
function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const log = {
  info: () => undefined,
  debug: () => undefined,
  error: (message) => console.error("companion error:", message),
  warn: () => undefined,
};

/** The fake daemon: records what it was asked, and answers like the real one. */
function startFakeDaemon() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ path: req.url, auth: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      // 2.1.3+ answers its own engine list, and that list is the truth: it names
      // an engine this build's local table does not know, and it resolves its
      // own availability and default. The integrations branch stays for the
      // fallback an older daemon takes.
      if (req.url === "/api/experimental/voice/models") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            models: [
              { model: "gpt-live", provider: "openai", transports: ["webrtc"], available: true },
              {
                model: "gpt-realtime",
                provider: "openai",
                transports: ["webrtc", "websocket"],
                available: true,
              },
              {
                model: "gemini-3.8-live",
                provider: "google",
                transports: ["websocket"],
                available: true,
              },
              {
                model: "grok-voice",
                provider: "xai",
                transports: ["websocket"],
                available: false,
              },
            ],
            default: "gemini-3.8-live",
          }),
        );
        return;
      }
      // Availability discovery reads the daemon's integrations, so the fake has
      // to answer that one too: OpenAI via an environment key, xAI not stored.
      if (req.url === "/api/experimental/generate/transcription") {
        if (body.includes('"fail-dictation"')) {
          res.writeHead(503);
          res.end(
            JSON.stringify({ _tag: "ServiceUnavailableError", message: "No transcription key" }),
          );
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ data: { text: "dictated words" } }));
        return;
      }
      if (req.url === "/api/integration") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            data: [
              { id: "openai", connections: [{ type: "env", method: "key" }] },
              { id: "xai", connections: [{ type: "oauth" }] },
            ],
          }),
        );
        return;
      }
      if (body.includes('"unsupported"')) {
        res.writeHead(400);
        res.end(
          JSON.stringify({ _tag: "InvalidRequestError", message: "Unsupported voice model" }),
        );
        return;
      }
      if (body.includes('"no-key"')) {
        res.writeHead(503);
        res.end(
          JSON.stringify({
            _tag: "ServiceUnavailableError",
            service: "openai",
            message:
              "Voice needs an OpenAI API key on the server (a stored key or OPENAI_API_KEY).",
          }),
        );
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({ data: { transport: { type: "webrtc", sdp: "v=0\r\nfake-answer" } } }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => server.close() });
    });
  });
}

const daemon = await startFakeDaemon();
const companion = new CompanionServer({
  log,
  discoverEndpoint: async () => ({ url: daemon.url }),
  endpointHeaders: () => ({
    authorization: "Basic " + Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64"),
  }),
  voicePagePath: voicePagePath(fileURLToPath(new URL("../dist", import.meta.url))),
  dictatePagePath: dictatePagePath(fileURLToPath(new URL("../dist", import.meta.url))),
});

const port = await freePort();
await companion.start({
  enabled: true,
  hostname: "127.0.0.1",
  port,
  username: USERNAME,
  password: PASSWORD,
  cors: [],
});

const base = companion.url;
assert.ok(base, "the companion bound a port");
console.log(`companion ${base}`);

const basic = "Basic " + Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64");
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    console.log(`PASS  ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${name}${detail ? ` (${detail})` : ""}`);
}

async function call(path, init = {}) {
  const response = await fetch(new URL(path, base), init);
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

async function mint(session) {
  const response = await call("/opencode2/voice/token", {
    method: "POST",
    headers: { authorization: basic, "content-type": "application/json" },
    body: JSON.stringify(session ? { session } : {}),
  });
  assert.equal(response.status, 200, `mint answered ${response.status}: ${response.text}`);
  return JSON.parse(response.text).token;
}

// 1. the page needs a token, and carries none of it back

// 0. discovery: what a native client asks before it starts a call
const unauthModels = await call("/opencode2/voice/models");
check("voice models needs the password", unauthModels.status === 401, `${unauthModels.status}`);
const models = await call("/opencode2/voice/models", { headers: { authorization: basic } });
const view = JSON.parse(models.text);
check(
  "voice models comes from the daemon's own list",
  models.status === 200 &&
    Array.isArray(view.models) &&
    view.models.length === 4 &&
    view.models[0].model === "gpt-live" &&
    view.models[0].transports.join(",") === "webrtc" &&
    view.models[2].model === "gemini-3.8-live" &&
    view.models[2].provider === "google" &&
    view.models[2].transports.join(",") === "websocket" &&
    view.models[3].model === "grok-voice" &&
    view.models[3].transports.join(",") === "websocket",
  models.text,
);
check(
  "availability and the default are the daemon's answer, not a guess",
  view.models[0].available === true &&
    view.models[2].available === true &&
    view.models[3].available === false &&
    typeof view.models[3].reason === "string" &&
    view.default === "gemini-3.8-live",
  models.text,
);
check(
  "discovery asked the daemon with the daemon's credential",
  daemon.seen.some(
    (entry) =>
      entry.path === "/api/experimental/voice/models" &&
      entry.auth === "Basic " + Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64"),
  ),
);

const anonymous = await call("/opencode2/voice");
check("the page refuses to load without a token", anonymous.status === 401, `${anonymous.status}`);

const pageToken = await mint();
const page = await call(`/opencode2/voice?t=${encodeURIComponent(pageToken)}`);
check("the page loads with a token", page.status === 200 && page.text.includes("OpenCode voice"));
check(
  "the page is served with a CSP and no-referrer",
  (page.headers.get("content-security-policy") ?? "").includes("default-src 'none'") &&
    page.headers.get("referrer-policy") === "no-referrer",
);
check("the page response never echoes the token", !page.text.includes(pageToken));
check("the page is not cached", page.headers.get("cache-control") === "no-store");

// 2. a bad token gets the one body the page maps
const bad = await call("/opencode2/voice?t=not-a-token");
check("a malformed token is refused", bad.status === 401);
const expired = `${1}.${"0".repeat(64)}`;
const expiredPage = await call(`/opencode2/voice?t=${encodeURIComponent(expired)}`);
check("an expired token is refused", expiredPage.status === 401);

// 3 + 4 + 5: one session per token, same-origin only, forwarded with the config
const sessionToken = await mint({
  audio: { input: { transcription: { model: "gpt-4o-transcribe" } } },
});
const payload = JSON.stringify({
  model: "gpt-realtime-2.1",
  transport: { type: "webrtc", sdp: "v=0\r\noffer", dcid: 0 },
});

const foreign = await call("/opencode2/voice/session", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-opencode2-voice": sessionToken,
    origin: "http://evil.example",
  },
  body: payload,
});
check("a cross-origin session request is refused", foreign.status === 403, `${foreign.status}`);

const first = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": sessionToken },
  body: payload,
});
const firstBody = JSON.parse(first.text);
check("the session request succeeds", first.status === 200, `${first.status} ${first.text}`);
check(
  "the daemon's transport comes back unchanged",
  firstBody?.data?.transport?.sdp === "v=0\r\nfake-answer",
);
const firstCallback = first.headers.get("x-opencode2-voice-callback");
check(
  "a session issues a separate callback capability header",
  typeof firstCallback === "string" && firstCallback.length > 20 && firstCallback !== sessionToken,
);

const forwarded = daemon.seen.at(-1);
check(
  "the daemon was called at its own route",
  forwarded?.path === "/api/experimental/voice/session",
);
check("the daemon saw the companion's credentials", forwarded?.auth === basic);
check(
  "the provider session config was merged into the request",
  forwarded?.body.includes('"transcription"') && forwarded?.body.includes('"gpt-4o-transcribe"'),
);
check("the model was forwarded", forwarded?.body.includes("gpt-realtime-2.1"));

const second = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": sessionToken },
  body: payload,
});
check("a spent token cannot open a second session", second.status === 409, `${second.status}`);

// The daemon's own error text survives the round trip.
const noKeyToken = await mint();
const noKey = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": noKeyToken },
  body: JSON.stringify({ model: "no-key", transport: { type: "webrtc", sdp: "x" } }),
});
check(
  "the daemon's refusal is mirrored verbatim",
  noKey.status === 503 && noKey.text.includes("OPENAI_API_KEY"),
);

const junkToken = await mint();
const junk = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": junkToken },
  body: JSON.stringify({ model: "m", transport: { type: "carrier-pigeon" } }),
});
check(
  "an unknown transport is refused before the daemon is called",
  junk.status === 400,
  `${junk.status}`,
);

// 6. transcripts and the end marker: queued, then drained once
const reportPageToken = await mint();
const reportSession = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": reportPageToken },
  body: payload,
});
const reportToken = reportSession.headers.get("x-opencode2-voice-callback") ?? "";
check(
  "reporting uses the per-session callback token",
  reportSession.status === 200 && reportToken.length > 20,
  `${reportSession.status}`,
);
const reportHeaders = {
  "content-type": "application/json",
  "x-opencode2-voice": reportToken,
  origin: base,
};
const report = (path, body) =>
  call(path, {
    method: "POST",
    headers: reportHeaders,
    body: JSON.stringify(body),
  });
const spentTokenReport = await call("/opencode2/voice/transcript", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-opencode2-voice": reportPageToken,
    origin: base,
  },
  body: JSON.stringify({ role: "user", text: "from a spent page token" }),
});
check(
  "the spent page token cannot post transcripts",
  spentTokenReport.status === 401,
  `${spentTokenReport.status}`,
);
const noOriginReport = await call("/opencode2/voice/delegate", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": reportToken },
  body: JSON.stringify({ instruction: "run the failing test" }),
});
check("a report without an Origin header is refused", noOriginReport.status === 403);
await report("/opencode2/voice/transcript", { role: "user", text: "  hello there  " });
await report("/opencode2/voice/transcript", { role: "assistant", text: "hi" });
const rejected = await report("/opencode2/voice/transcript", { role: "system", text: "nope" });
check("an invalid transcript role is refused", rejected.status === 400, `${rejected.status}`);

// 6b. delegations: one finished request becomes the canonical prompt, and a
// body with nothing to ask for is refused.
const delegated = await report("/opencode2/voice/delegate", {
  instruction: "  run the failing test  ",
  framing: "Said it would run the suite first.",
  transcript: ["user: run the failing test"],
});
check("a delegation is accepted", delegated.status === 200, `${delegated.status}`);
const emptyDelegation = await report("/opencode2/voice/delegate", { instruction: "   " });
check(
  "an empty delegation is refused",
  emptyDelegation.status === 400,
  `${emptyDelegation.status}`,
);

await report("/opencode2/voice/session/end", {});

const drained = await call("/opencode2/voice/pending", { headers: { authorization: basic } });
const items = JSON.parse(drained.text).items;
const delegation = items.find((item) => item.kind === "delegation");
check(
  "the queue holds the segments, the delegation and the end marker",
  items.length === 4 && items[3].kind === "end",
  JSON.stringify(items),
);
check(
  "the delegation carries the prompt every client parses",
  delegation?.text ===
    "Voice delegation. The user is on a voice call with a voice agent, which hands their requests to you. Instruction is the user's own spoken words since the previous delegation.\n" +
      '{"instruction":"run the failing test","transcript_delta":["user: run the failing test"],"voice":"Said it would run the suite first."}',
  delegation?.text,
);
check(
  "the delegation keeps its parsed halves",
  delegation?.instruction === "run the failing test" &&
    delegation?.framing === "Said it would run the suite first.",
  JSON.stringify(delegation),
);
const drainedAgain = await call("/opencode2/voice/pending", { headers: { authorization: basic } });
check("draining empties the queue", JSON.parse(drainedAgain.text).items.length === 0);
const unauthenticated = await call("/opencode2/voice/pending");
check("the drain needs the password", unauthenticated.status === 401, `${unauthenticated.status}`);

// 7. dictation: its own purpose-bound token, page, transcription, and end
const mintDictation = async () => {
  const response = await call("/opencode2/dictate/token", {
    method: "POST",
    headers: { authorization: basic, "content-type": "application/json" },
    body: JSON.stringify({ model: { providerID: "openai", id: "whisper" } }),
  });
  check(
    "a dictation token is minted with the companion password",
    response.status === 200 && typeof JSON.parse(response.text).token === "string",
    response.text,
  );
  return JSON.parse(response.text).token;
};
const dictateToken = await mintDictation();
const dictPage = await call(`/opencode2/dictate?t=${encodeURIComponent(dictateToken)}`);
check(
  "the dictation page loads with a dictate token",
  dictPage.status === 200 && dictPage.text.includes("OpenCode dictation"),
);
check("the dictation page never echoes the token", !dictPage.text.includes(dictateToken));
const dictateCross = await call(`/opencode2/dictate?t=${encodeURIComponent(pageToken)}`);
check("a voice token cannot open the dictation page", dictateCross.status === 401);
const voiceCross = await call("/opencode2/voice/session", {
  method: "POST",
  headers: { "content-type": "application/json", "x-opencode2-voice": dictateToken },
  body: JSON.stringify({ model: "gpt-realtime", transport: { type: "webrtc", sdp: "v=0" } }),
});
check("a dictation token cannot open a voice session", voiceCross.status === 401);

const dictAudio = Buffer.from("hello").toString("base64");
const dictBad = await call("/opencode2/dictate/transcribe", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-opencode2-voice": dictateToken,
    origin: base,
  },
  body: JSON.stringify({ audio: { data: dictAudio, mime: "image/png" } }),
});
check("a non-audio dictation body is refused", dictBad.status === 400);

const dictated = await call("/opencode2/dictate/transcribe", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-opencode2-voice": dictateToken,
    origin: base,
  },
  body: JSON.stringify({ audio: { data: dictAudio, mime: "audio/webm", name: "rec.webm" } }),
});
check(
  "dictation transcribes and returns the text",
  dictated.status === 200 && JSON.parse(dictated.text).text === "dictated words",
  dictated.text,
);
const transcriptionCall = daemon.seen.findLast(
  (entry) => entry.path === "/api/experimental/generate/transcription",
);
check(
  "dictation forwarded the configured model and daemon auth",
  transcriptionCall?.auth === basic &&
    transcriptionCall?.body.includes('"whisper"') &&
    transcriptionCall?.body.includes('"audio/webm"'),
  JSON.stringify(transcriptionCall),
);
const dictPending = await call("/opencode2/voice/pending", { headers: { authorization: basic } });
const dictItems = JSON.parse(dictPending.text).items;
check(
  "dictation queues a raw transcript without a voice label",
  dictItems.length === 1 &&
    dictItems[0].kind === "transcript" &&
    dictItems[0].raw === true &&
    dictItems[0].text === "dictated words",
  JSON.stringify(dictItems),
);
const dictEnd = await call("/opencode2/dictate/end", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-opencode2-voice": dictateToken,
    origin: base,
  },
  body: "{}",
});
check("dictation end answers 200", dictEnd.status === 200);
const dictAfterEnd = await call("/opencode2/voice/pending", { headers: { authorization: basic } });
check(
  "dictation end is queued",
  JSON.parse(dictAfterEnd.text).items.some((item) => item.kind === "end"),
);

daemon.close();
await companion.stop();

console.log(failures === 0 ? "\nall voice checks passed" : `\n${failures} voice check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
