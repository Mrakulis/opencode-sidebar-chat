import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type * as http from "node:http";
import { describe, it } from "node:test";
import {
  createVoiceState,
  matchVoiceRoute,
  mintDictationToken,
  mintVoiceToken,
  serveVoiceRoute,
  type VoiceRouteDeps,
} from "../src/companionVoiceRoutes";
import { VOICE_TOKEN_HEADER, voicePagePath } from "../src/voice";

const PASSWORD = "dictation-secret";
const MODEL = { providerID: "openai", id: "whisper" };

function mockResponse(): {
  res: http.ServerResponse;
  result: () => { status: number; body: string };
} {
  let status = 0;
  let body = "";
  const res = {
    setHeader() {},
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString();
    },
  } as unknown as http.ServerResponse;
  return { res, result: () => ({ status, body }) };
}

function request(
  method: "GET" | "POST",
  token: string,
  body?: unknown,
  origin?: string,
): PassThrough {
  const req = new PassThrough() as unknown as PassThrough & {
    method: string;
    headers: Record<string, string>;
    url?: string;
  };
  req.method = method;
  req.headers = {
    [VOICE_TOKEN_HEADER]: token,
    host: "127.0.0.1:12421",
    origin: origin ?? "http://127.0.0.1:12421",
  };
  if (method === "GET") req.url = `/opencode2/dictate?t=${encodeURIComponent(token)}`;
  if (body !== undefined) req.end(JSON.stringify(body));
  else req.end();
  return req;
}

function deps(
  state: ReturnType<typeof createVoiceState>,
  forward: VoiceRouteDeps["forward"] = async () => ({
    status: 200,
    body: { data: { text: "ok" } },
  }),
): VoiceRouteDeps {
  return {
    password: PASSWORD,
    pagePath: "unused",
    dictatePagePath: voicePagePath("dist"),
    state,
    forward,
    log: { debug() {}, error() {}, info() {}, warn() {} } as VoiceRouteDeps["log"],
  };
}

describe("dictation routes", () => {
  it("matches the three dictation paths", () => {
    assert.equal(matchVoiceRoute("/opencode2/dictate"), "dictate");
    assert.equal(matchVoiceRoute("/opencode2/dictate/transcribe"), "dictate-transcribe");
    assert.equal(matchVoiceRoute("/opencode2/dictate/end"), "dictate-end");
  });

  it("serves the page only with a dictate-purpose token", async () => {
    const state = createVoiceState();
    const { token } = mintDictationToken({ password: PASSWORD, state }, { model: MODEL });
    const voice = mintVoiceToken({ password: PASSWORD, state }, { model: "gpt-realtime" }).token;
    const ok = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate",
      request("GET", token) as unknown as http.IncomingMessage,
      ok.res,
      () => {},
    );
    assert.equal(ok.result().status, 200);
    const wrong = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate",
      request("GET", voice) as unknown as http.IncomingMessage,
      wrong.res,
      () => {},
    );
    assert.equal(wrong.result().status, 401);
  });

  it("rejects voice tokens on transcribe and dictate tokens on voice routes", async () => {
    const state = createVoiceState();
    const voice = mintVoiceToken({ password: PASSWORD, state }, {}).token;
    const dictate = mintDictationToken({ password: PASSWORD, state }, { model: MODEL }).token;
    const audio = {
      audio: { data: Buffer.from("abc").toString("base64"), mime: "audio/webm" },
    };
    const res1 = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", voice, audio) as unknown as http.IncomingMessage,
      res1.res,
      () => {},
    );
    assert.equal(res1.result().status, 401);
    assert.match(res1.result().body, /link expired/i);
    assert.doesNotMatch(res1.result().body, /voice link/i);
    const res2 = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "session",
      request("POST", dictate, {
        model: "gpt-realtime",
        transport: { type: "webrtc", sdp: "v=0" },
      }) as unknown as http.IncomingMessage,
      res2.res,
      () => {},
    );
    assert.equal(res2.result().status, 401);
  });

  it("forwards audio to the transcription route and queues raw text", async () => {
    const state = createVoiceState();
    const { token } = mintDictationToken({ password: PASSWORD, state }, { model: MODEL });
    let seenPath = "";
    let seenBody: unknown;
    const res = mockResponse();
    await serveVoiceRoute(
      deps(state, async (path, body) => {
        seenPath = path;
        seenBody = body;
        return { status: 200, body: { data: { text: "  hello dictation  " } } };
      }),
      "dictate-transcribe",
      request("POST", token, {
        audio: {
          data: Buffer.from("abc").toString("base64"),
          mime: "audio/webm",
          name: "rec.webm",
        },
      }) as unknown as http.IncomingMessage,
      res.res,
      () => {},
    );
    assert.equal(res.result().status, 200);
    assert.deepEqual(JSON.parse(res.result().body), { ok: true, text: "hello dictation" });
    assert.equal(seenPath, "/api/experimental/generate/transcription");
    assert.deepEqual(seenBody, {
      model: MODEL,
      audio: { data: Buffer.from("abc").toString("base64"), mime: "audio/webm", name: "rec.webm" },
    });
    assert.deepEqual(state.queue, [
      {
        kind: "transcript",
        role: "user",
        text: "hello dictation",
        raw: true,
        at: state.queue[0]?.at,
      },
    ]);
  });

  it("mirrors daemon errors and refuses empty transcripts", async () => {
    const state = createVoiceState();
    const { token } = mintDictationToken({ password: PASSWORD, state }, { model: MODEL });
    const body = { audio: { data: Buffer.from("abc").toString("base64"), mime: "audio/webm" } };
    const err = mockResponse();
    await serveVoiceRoute(
      deps(state, async () => ({ status: 503, body: { message: "transcription needs a key" } })),
      "dictate-transcribe",
      request("POST", token, body) as unknown as http.IncomingMessage,
      err.res,
      () => {},
    );
    assert.equal(err.result().status, 503);
    assert.match(err.result().body, /transcription needs a key/);
    assert.equal(state.queue.length, 0);

    const empty = mockResponse();
    await serveVoiceRoute(
      deps(state, async () => ({ status: 200, body: { data: { text: "   " } } })),
      "dictate-transcribe",
      request("POST", token, body) as unknown as http.IncomingMessage,
      empty.res,
      () => {},
    );
    assert.equal(empty.result().status, 400);
    assert.equal(state.queue.length, 0);
  });

  it("validates audio shape, expiry, origin, and body size", async () => {
    const state = createVoiceState();
    const { token } = mintDictationToken({ password: PASSWORD, state }, { model: MODEL });
    const badMime = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", token, {
        audio: { data: "YWJj", mime: "image/png" },
      }) as unknown as http.IncomingMessage,
      badMime.res,
      () => {},
    );
    assert.equal(badMime.result().status, 400);

    const badBase64 = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", token, {
        audio: { data: "!!!", mime: "audio/webm" },
      }) as unknown as http.IncomingMessage,
      badBase64.res,
      () => {},
    );
    assert.equal(badBase64.result().status, 400);

    const crossOrigin = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request(
        "POST",
        token,
        { audio: { data: "YWJj", mime: "audio/webm" } },
        "http://evil.test",
      ) as unknown as http.IncomingMessage,
      crossOrigin.res,
      () => {},
    );
    assert.equal(crossOrigin.result().status, 403);

    const expired = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", "garbage.token.value", {
        audio: { data: "YWJj", mime: "audio/webm" },
      }) as unknown as http.IncomingMessage,
      expired.res,
      () => {},
    );
    assert.equal(expired.result().status, 401);

    const dict = state.dictations.get(token);
    assert.ok(dict, "the token must still be unconsumed so expiry is exercised");
    dict.expiresAt = 0;
    const expiredConfig = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", token, {
        audio: { data: "YWJj", mime: "audio/webm" },
      }) as unknown as http.IncomingMessage,
      expiredConfig.res,
      () => {},
    );
    assert.equal(expiredConfig.result().status, 401);

    const big = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", token, {
        audio: { data: "a".repeat(12 * 1024 * 1024 + 1), mime: "audio/webm" },
      }) as unknown as http.IncomingMessage,
      big.res,
      () => {},
    );
    assert.equal(big.result().status, 413);
  });

  it("pushes end and refuses oversized decoded audio", async () => {
    const state = createVoiceState();
    const { token } = mintDictationToken({ password: PASSWORD, state }, { model: MODEL });
    const end = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-end",
      request("POST", token, {}) as unknown as http.IncomingMessage,
      end.res,
      () => {},
    );
    assert.equal(end.result().status, 200);
    assert.equal(state.queue.at(-1)?.kind, "end");

    const huge = mockResponse();
    await serveVoiceRoute(
      deps(state),
      "dictate-transcribe",
      request("POST", token, {
        audio: { data: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64"), mime: "audio/webm" },
      }) as unknown as http.IncomingMessage,
      huge.res,
      () => {},
    );
    assert.equal(huge.result().status, 413);
  });
});
