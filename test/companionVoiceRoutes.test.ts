import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type * as http from "node:http";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import {
  createVoiceState,
  inlineScriptHashes,
  mintVoiceToken,
  serveVoiceRoute,
  voicePageCsp,
  type VoiceRouteDeps,
} from "../src/companionVoiceRoutes";
import { VOICE_CALLBACK_HEADER, VOICE_TOKEN_HEADER } from "../src/voice";

function mockResponse(): {
  res: http.ServerResponse;
  result: () => { status: number; body: string; headers: Record<string, string> };
} {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = String(value);
    },
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString();
    },
  } as unknown as http.ServerResponse;
  return { res, result: () => ({ status, body, headers }) };
}

function postRequest(
  token: string,
  body?: unknown,
  opts: { origin?: string; host?: string } = {},
): PassThrough {
  const req = new PassThrough() as unknown as PassThrough & {
    method: string;
    headers: Record<string, string>;
  };
  req.method = "POST";
  req.headers = {
    [VOICE_TOKEN_HEADER]: token,
    host: opts.host ?? "127.0.0.1:12421",
    ...(opts.origin === "" ? {} : { origin: opts.origin ?? "http://127.0.0.1:12421" }),
  };
  if (body !== undefined) req.end(JSON.stringify(body));
  return req;
}

function depsFor(
  state: ReturnType<typeof createVoiceState>,
  password: string,
  forward: VoiceRouteDeps["forward"],
): VoiceRouteDeps {
  return {
    password,
    pagePath: "unused",
    state,
    log: { debug() {}, error() {}, info() {}, warn() {} } as VoiceRouteDeps["log"],
    forward,
  };
}

const SESSION_BODY = {
  model: "gpt-realtime-2.1",
  transport: { type: "webrtc", sdp: "v=0" },
};

describe("voice page CSP", () => {
  it("hashes inline scripts and never uses unsafe-inline for scripts", () => {
    const html = '<script>window.x = 1;</script><script src="/a.js"></script>';
    const hashes = inlineScriptHashes(html);
    assert.equal(hashes.length, 1);
    const csp = voicePageCsp(html);
    assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+' blob:/);
    assert.doesNotMatch(csp.split("; ")[1] ?? "", /unsafe-inline/);
    assert.match(csp, /connect-src 'self' https: wss:/);
    assert.doesNotMatch(csp, /connect-src[^;]* \*/);
    assert.match(csp, /frame-ancestors 'none'/);
  });

  it("applies to the shipped voice and dictation pages", () => {
    for (const rel of ["../resources/voice/index.html", "../resources/dictate/index.html"]) {
      const html = fs.readFileSync(new URL(rel, import.meta.url), "utf8");
      const csp = voicePageCsp(html);
      assert.match(csp, /script-src 'sha256-/, rel);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, rel);
    }
  });
});

describe("voice session route", () => {
  it("spends the token synchronously so concurrent requests forward only once", async () => {
    const state = createVoiceState();
    const password = "secret";
    const { token } = mintVoiceToken({ password, state }, { model: "gpt-realtime" });
    let forwards = 0;
    const deps = depsFor(state, password, async () => {
      forwards += 1;
      return { status: 200, body: { ok: true } };
    });

    const firstReq = postRequest(token);
    const firstRes = mockResponse();
    const first = serveVoiceRoute(
      deps,
      "session",
      firstReq as unknown as http.IncomingMessage,
      firstRes.res,
      () => {},
    );

    const secondReq = postRequest(token, SESSION_BODY);
    const secondRes = mockResponse();
    await serveVoiceRoute(
      deps,
      "session",
      secondReq as unknown as http.IncomingMessage,
      secondRes.res,
      () => {},
    );
    assert.equal(secondRes.result().status, 409, "the second request should see the spent token");
    assert.equal(forwards, 0, "the second request must not reach the daemon");

    firstReq.end(JSON.stringify(SESSION_BODY));
    await first;
    assert.equal(firstRes.result().status, 200);
    assert.equal(forwards, 1, "only the first request should forward a session");
    assert.equal(state.sessions.has(token), false, "the minted session config should be dropped");
    const callbackToken = firstRes.result().headers[VOICE_CALLBACK_HEADER];
    assert.ok(callbackToken, "a successful session issues a callback token header");
    assert.notEqual(callbackToken, token);
    assert.deepEqual(
      JSON.parse(firstRes.result().body),
      { ok: true },
      "the daemon body stays verbatim for native clients",
    );
  });

  it("requires the callback token for transcript/delegate after a session", async () => {
    const state = createVoiceState();
    const password = "secret";
    const { token } = mintVoiceToken({ password, state }, { model: "gpt-realtime" });
    const deps = depsFor(state, password, async () => ({ status: 200, body: { ok: true } }));
    const sessionRes = mockResponse();
    await serveVoiceRoute(
      deps,
      "session",
      postRequest(token, SESSION_BODY) as unknown as http.IncomingMessage,
      sessionRes.res,
      () => {},
    );
    const callbackToken = sessionRes.result().headers[VOICE_CALLBACK_HEADER] ?? "";

    // The spent page token cannot call the queue routes any more.
    for (const [kind, body] of [
      ["transcript", { role: "user", text: "hello" }],
      ["delegate", { instruction: "open the file" }],
    ] as const) {
      const rejected = mockResponse();
      await serveVoiceRoute(
        deps,
        kind,
        postRequest(token, body) as unknown as http.IncomingMessage,
        rejected.res,
        () => {},
      );
      assert.equal(rejected.result().status, 401, `${kind} must reject the page token`);
      assert.equal(state.queue.length, 0, `${kind} must not queue anything`);
    }

    const accepted = mockResponse();
    await serveVoiceRoute(
      deps,
      "transcript",
      postRequest(callbackToken, {
        role: "user",
        text: "hello",
      }) as unknown as http.IncomingMessage,
      accepted.res,
      () => {},
    );
    assert.equal(accepted.result().status, 200);
    assert.equal(state.queue.at(-1)?.kind, "transcript");
  });

  it("requires a same-origin Origin header on the browser-only queue routes", async () => {
    const state = createVoiceState();
    const password = "secret";
    const { token } = mintVoiceToken({ password, state }, { model: "gpt-realtime" });
    const deps = depsFor(state, password, async () => ({ status: 200, body: { ok: true } }));

    // A native client calling /session without Origin still works (and gets a
    // callback token).
    const nativeSession = mockResponse();
    await serveVoiceRoute(
      deps,
      "session",
      postRequest(token, SESSION_BODY, { origin: "" }) as unknown as http.IncomingMessage,
      nativeSession.res,
      () => {},
    );
    assert.equal(nativeSession.result().status, 200);
    const callbackToken = nativeSession.result().headers[VOICE_CALLBACK_HEADER] ?? "";

    for (const [kind, body] of [
      ["delegate", { instruction: "open the file" }],
      ["transcript", { role: "user", text: "hello" }],
    ] as const) {
      for (const origin of ["", "http://evil.test"]) {
        const res = mockResponse();
        await serveVoiceRoute(
          deps,
          kind,
          postRequest(callbackToken, body, { origin }) as unknown as http.IncomingMessage,
          res.res,
          () => {},
        );
        assert.equal(res.result().status, 403, JSON.stringify({ kind, origin }));
      }
    }

    // A native client can still end the call with the spent page token.
    const nativeEnd = mockResponse();
    await serveVoiceRoute(
      deps,
      "end",
      postRequest(token, {}, { origin: "" }) as unknown as http.IncomingMessage,
      nativeEnd.res,
      () => {},
    );
    assert.equal(nativeEnd.result().status, 200);
  });
});
