import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type * as http from "node:http";
import { describe, it } from "node:test";
import {
  createVoiceState,
  mintVoiceToken,
  serveVoiceRoute,
  type VoiceRouteDeps,
} from "../src/companionVoiceRoutes";
import { VOICE_TOKEN_HEADER } from "../src/voice";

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

function sessionRequest(token: string): PassThrough {
  const req = new PassThrough() as unknown as PassThrough & {
    method: string;
    headers: Record<string, string>;
  };
  req.method = "POST";
  req.headers = { [VOICE_TOKEN_HEADER]: token };
  return req;
}

describe("voice session route", () => {
  it("spends the token synchronously so concurrent requests forward only once", async () => {
    const state = createVoiceState();
    const password = "secret";
    const { token } = mintVoiceToken({ password, state }, { model: "gpt-realtime" });
    let forwards = 0;
    const deps: VoiceRouteDeps = {
      password,
      pagePath: "unused",
      state,
      log: { debug() {}, error() {}, info() {}, warn() {} } as VoiceRouteDeps["log"],
      forward: async () => {
        forwards += 1;
        return { status: 200, body: { ok: true } };
      },
    };

    const firstReq = sessionRequest(token);
    const firstRes = mockResponse();
    const first = serveVoiceRoute(deps, "session", firstReq as unknown as http.IncomingMessage, firstRes.res, () => {});

    const secondReq = sessionRequest(token);
    secondReq.end(
      JSON.stringify({ model: "gpt-realtime-2.1", transport: { type: "webrtc", sdp: "v=0" } }),
    );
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

    firstReq.end(
      JSON.stringify({ model: "gpt-realtime-2.1", transport: { type: "webrtc", sdp: "v=0" } }),
    );
    await first;
    assert.equal(firstRes.result().status, 200);
    assert.equal(forwards, 1, "only the first request should forward a session");
    assert.equal(state.sessions.has(token), false, "the minted session config should be dropped");
  });
});
