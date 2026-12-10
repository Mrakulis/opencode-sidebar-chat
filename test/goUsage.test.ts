import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  GO_KEY_ENV,
  GO_USAGE_URL,
  goKeyFromAuth,
  parseGoUsage,
  parseGoUsageLimits,
  parseGoUsageWindow,
  readGoUsage,
  resetGoUsageCache,
} from "../src/goUsage";

/** The live shape, captured from the real endpoint on 2026-10-11. */
const payload = {
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: "2026-10-11T14:16:05.000Z" },
    weekly: { status: "ok", percent: 31, resetsAt: "2026-10-12T00:00:00.000Z" },
    monthly: { status: "ok", percent: 20, resetsAt: "2026-10-30T18:13:40.000Z" },
  },
};

interface Answer {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

function answer(status: number, body: unknown): Answer {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function counter(): {
  calls: Array<{ url: string; auth?: string }>;
  fetchImpl: (url: string, init: { headers: Record<string, string> }) => Promise<Answer>;
} {
  const calls: Array<{ url: string; auth?: string }> = [];
  return {
    calls,
    fetchImpl: (url, init) => {
      calls.push({ url, auth: init.headers.authorization });
      return Promise.resolve(answer(200, payload));
    },
  };
}

/** No file on disk is ever touched: the reader is injected everywhere. */
function authFile(body: unknown): (path: string) => Promise<string> {
  return () => Promise.resolve(JSON.stringify(body));
}

function missingFile(): (path: string) => Promise<string> {
  return () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
}

const base = { env: {}, authPath: "C:/fake/auth.json" } as const;

beforeEach(() => {
  resetGoUsageCache();
});

describe("parseGoUsageWindow", () => {
  it("keeps percent, status and the reset time", () => {
    assert.deepEqual(parseGoUsageWindow(payload.usage.weekly), {
      percent: 31,
      status: "ok",
      resetsAt: Date.parse("2026-10-12T00:00:00.000Z"),
    });
  });

  it("clamps a percent outside 0-100 and drops a non-numeric one", () => {
    assert.equal(parseGoUsageWindow({ percent: 140 })?.percent, 100);
    assert.equal(parseGoUsageWindow({ percent: -5 })?.percent, 0);
    assert.equal(parseGoUsageWindow({ percent: "31" }), undefined);
    assert.equal(parseGoUsageWindow({ percent: Number.NaN }), undefined);
  });

  it("ignores an unparseable reset time but keeps the window", () => {
    const w = parseGoUsageWindow({ percent: 3, resetsAt: "not a date" });
    assert.deepEqual(w, { percent: 3 });
  });

  it("rejects anything that is not an object", () => {
    assert.equal(parseGoUsageWindow(undefined), undefined);
    assert.equal(parseGoUsageWindow(42), undefined);
    assert.equal(parseGoUsageWindow(null), undefined);
  });
});

describe("parseGoUsage", () => {
  it("reads all three windows", () => {
    const windows = parseGoUsage(payload);
    assert.deepEqual(Object.keys(windows ?? {}).sort(), ["monthly", "rolling", "weekly"]);
    assert.equal(windows?.monthly?.percent, 20);
  });

  it("keeps a partial answer partial instead of inventing a 0% window", () => {
    const windows = parseGoUsage({ usage: { weekly: { percent: 31 } } });
    assert.deepEqual(Object.keys(windows ?? {}), ["weekly"]);
  });

  it("returns undefined when the payload is not a usage answer", () => {
    assert.equal(parseGoUsage({}), undefined);
    assert.equal(parseGoUsage({ usage: {} }), undefined);
    assert.equal(parseGoUsage({ usage: "nope" }), undefined);
    assert.equal(parseGoUsage("nope"), undefined);
  });
});

describe("goKeyFromAuth", () => {
  it("reads the opencode-go key", () => {
    assert.equal(goKeyFromAuth({ "opencode-go": { type: "api", key: "sk-abc" } }), "sk-abc");
    assert.equal(goKeyFromAuth({ "opencode-go": { key: "  sk-abc  " } }), "sk-abc");
  });

  it("finds nothing without an opencode-go entry", () => {
    assert.equal(goKeyFromAuth({ openrouter: { key: "sk-x" } }), undefined);
    assert.equal(goKeyFromAuth({ "opencode-go": { key: "" } }), undefined);
    assert.equal(goKeyFromAuth({ "opencode-go": { key: 12 } }), undefined);
    assert.equal(goKeyFromAuth(undefined), undefined);
  });
});

describe("readGoUsage", () => {
  it("is 'none' with no key, and never touches the network", async () => {
    const f = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      fetchImpl: () => {
        f.calls.push({ url: "called" });
        return Promise.resolve(answer(200, payload));
      },
    });
    assert.equal(state.kind, "none");
    assert.equal(f.calls.length, 0);
  });

  it("reads the key from auth.json and asks the Go endpoint with it", async () => {
    const f = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { type: "api", key: "sk-go" } }),
      fetchImpl: f.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(state.windows?.weekly?.percent, 31);
    assert.equal(typeof state.checkedAt, "number");
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.url, GO_USAGE_URL);
    assert.equal(f.calls[0]?.auth, "Bearer sk-go");
  });

  it("prefers the environment key over the file", async () => {
    const f = counter();
    let readFile = 0;
    const state = await readGoUsage({
      ...base,
      env: { [GO_KEY_ENV]: "sk-env" },
      readCredentialsFile: () => {
        readFile += 1;
        return Promise.resolve("{}");
      },
      fetchImpl: f.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(f.calls[0]?.auth, "Bearer sk-env");
    assert.equal(readFile, 0);
  });

  const failures: Array<{ name: string; how: () => Promise<Answer>; kind: string }> = [
    { name: "401", how: () => Promise.resolve(answer(401, {})), kind: "unauthorized" },
    { name: "403", how: () => Promise.resolve(answer(403, {})), kind: "forbidden" },
    { name: "500", how: () => Promise.resolve(answer(500, {})), kind: "unreachable" },
    {
      name: "a transport failure",
      how: () => Promise.reject(new Error("socket hang up")),
      kind: "unreachable",
    },
    {
      name: "an unreadable body",
      how: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new Error("bad json")),
        }),
      kind: "malformed",
    },
    {
      name: "an unexpected body",
      how: () => Promise.resolve(answer(200, { usage: {} })),
      kind: "malformed",
    },
  ];

  for (const failure of failures) {
    it(`reports ${failure.kind} on ${failure.name}`, async () => {
      const state = await readGoUsage({
        ...base,
        retryMs: 0,
        readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
        fetchImpl: () => failure.how(),
      });
      assert.equal(state.kind, "error");
      assert.equal(state.errorKind, failure.kind);
      // The message is user-facing, so it must never carry the key.
      assert.ok(state.error && !state.error.includes("sk-go"));
    });
  }

  it("memoizes a read and only refetches when forced", async () => {
    const f = counter();
    const deps = {
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      fetchImpl: f.fetchImpl,
    };
    await readGoUsage(deps);
    await readGoUsage(deps);
    assert.equal(f.calls.length, 1);
    await readGoUsage({ ...deps, force: true });
    assert.equal(f.calls.length, 2);
  });

  it("keeps the last good values, flagged stale, when a later read fails", async () => {
    const first = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      fetchImpl: () => Promise.resolve(answer(200, payload)),
    });
    assert.equal(first.kind, "ok");
    const second = await readGoUsage({
      ...base,
      force: true,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      fetchImpl: () => Promise.resolve(answer(500, {})),
    });
    assert.equal(second.kind, "error");
    assert.equal(second.stale, true);
    assert.equal(second.windows?.weekly?.percent, 31);
    assert.equal(second.checkedAt, first.checkedAt);
  });

  it("does not keep stale values when there was never a good read", async () => {
    const state = await readGoUsage({
      ...base,
      retryMs: 0,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      fetchImpl: () => Promise.reject(new Error("offline")),
    });
    assert.equal(state.kind, "error");
    assert.equal(state.windows, undefined);
    assert.equal(state.stale, undefined);
  });
});

/**
 * The signed-in console session is a second credential (MEASURED 2026-10-19:
 * `GET /api/credential` integration `opencode`, `value.type: "oauth"`, and its
 * access token answers the usage route with 200). These cases pin the order and
 * the fall-through, because an expired key must never hide a live session.
 */
describe("readGoUsage credential order", () => {
  it("uses the console session before the stored key", async () => {
    const calls: Array<string | undefined> = [];
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      session: () => Promise.resolve("st-session"),
      fetchImpl: (_url, init) => {
        calls.push(init.headers.authorization);
        return Promise.resolve(answer(200, payload));
      },
    });
    assert.equal(state.kind, "ok");
    assert.deepEqual(calls, ["Bearer st-session"]);
  });

  it("uses the key from the daemon store when the machine never signed in", async () => {
    // The regression: auth.json is legacy (last written 2026-07-30 on the
    // machine that found this), so a key-only machine resolved no credential at
    // all, skipped the network and hid the Go section.
    const calls: Array<string | undefined> = [];
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      session: () => Promise.resolve(undefined),
      storedKey: () => Promise.resolve("oc_sk_store"),
      fetchImpl: (_url, init) => {
        calls.push(init.headers.authorization);
        return Promise.resolve(answer(200, payload));
      },
    });
    assert.equal(state.kind, "ok");
    assert.deepEqual(calls, ["Bearer oc_sk_store"]);
    assert.equal(state.windows?.monthly?.percent, 20);
  });

  it("prefers the daemon store over the legacy auth.json key", async () => {
    const calls: Array<string | undefined> = [];
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-legacy" } }),
      storedKey: () => Promise.resolve("oc_sk_store"),
      fetchImpl: (_url, init) => {
        calls.push(init.headers.authorization);
        return Promise.resolve(answer(200, payload));
      },
    });
    assert.equal(state.kind, "ok");
    assert.deepEqual(calls, ["Bearer oc_sk_store"]);
  });

  it("falls back to the legacy file when the stored key is rejected", async () => {
    const calls: Array<string | undefined> = [];
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-legacy" } }),
      storedKey: () => Promise.resolve("oc_sk_stale"),
      fetchImpl: (_url, init) => {
        const auth = init.headers.authorization;
        calls.push(auth);
        return Promise.resolve(
          auth === "Bearer oc_sk_stale" ? answer(401, {}) : answer(200, payload),
        );
      },
    });
    assert.equal(state.kind, "ok");
    assert.deepEqual(calls, ["Bearer oc_sk_stale", "Bearer sk-legacy"]);
  });

  it("survives a stored-key reader that throws", async () => {
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-legacy" } }),
      storedKey: () => Promise.reject(new Error("daemon down")),
      fetchImpl: () => Promise.resolve(answer(200, payload)),
    });
    assert.equal(state.kind, "ok");
  });

  it("falls through to the stored key when the session is rejected", async () => {
    const calls: Array<string | undefined> = [];
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      session: () => Promise.resolve("st-session"),
      fetchImpl: (_url, init) => {
        const auth = init.headers.authorization;
        calls.push(auth);
        return Promise.resolve(
          auth === "Bearer st-session" ? answer(401, {}) : answer(200, payload),
        );
      },
    });
    assert.equal(state.kind, "ok");
    assert.deepEqual(calls, ["Bearer st-session", "Bearer sk-go"]);
  });

  it("says an expired key expired, and never repeats the key", async () => {
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-expired" } }),
      fetchImpl: () => Promise.resolve(answer(401, { error: { code: "api_key_expired" } })),
    });
    assert.equal(state.kind, "error");
    assert.equal(state.errorKind, "unauthorized");
    // The old text told people to sign in again, which does not renew a key.
    assert.match(state.error ?? "", /expired/i);
    assert.match(state.error ?? "", /OpenCode Console/);
    assert.ok(!(state.error ?? "").includes("sk-expired"));
  });

  it("reports every rejected credential as one actionable line", async () => {
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      session: () => Promise.resolve("st-session"),
      fetchImpl: () => Promise.resolve(answer(401, {})),
    });
    assert.equal(state.kind, "error");
    assert.equal(state.errorKind, "unauthorized");
    assert.match(state.error ?? "", /every stored Go credential/);
  });

  it("is 'none' when the session resolves nothing and there is no key", async () => {
    let network = 0;
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      session: () => Promise.resolve(undefined),
      fetchImpl: () => {
        network += 1;
        return Promise.resolve(answer(200, payload));
      },
    });
    // No key and no sign-in means no Go account: hidden, and no request.
    assert.equal(state.kind, "none");
    assert.equal(network, 0);
  });

  it("still reads with the key when the session reader throws", async () => {
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      session: () => Promise.reject(new Error("daemon down")),
      fetchImpl: () => Promise.resolve(answer(200, payload)),
    });
    assert.equal(state.kind, "ok");
  });

  it("retries a reset connection instead of reporting the drawer unreachable", async () => {
    // MEASURED 2026-10-19: the first connection to opencode.ai from a fresh
    // process is reset, and the next one answers 200.
    let calls = 0;
    const state = await readGoUsage({
      ...base,
      retryMs: 0,
      readCredentialsFile: authFile({ "opencode-go": { key: "sk-go" } }),
      fetchImpl: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error("read ECONNRESET"))
          : Promise.resolve(answer(200, payload));
      },
    });
    assert.equal(state.kind, "ok");
    assert.equal(calls, 2);
  });

  it("never puts the session token in the state", async () => {
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      session: () => Promise.resolve("st-secret-session"),
      fetchImpl: () => Promise.resolve(answer(500, {})),
    });
    assert.equal(state.kind, "error");
    assert.ok(!JSON.stringify(state).includes("st-secret-session"));
  });

  it("prefers the daemon's usage limits and makes no outbound call", async () => {
    const counted = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      // A daemon on 2.2.0+ answers the route; the account endpoint must not be
      // touched at all, so a signed-in user's credential never leaves the host.
      limits: () =>
        Promise.resolve({
          workspace: { id: "ws_1", usageURL: "https://opencode.ai/console" },
          go: {
            rolling: { percent: 4, limited: false, resetsAt: 1_763_000_000_000 },
            weekly: { percent: 31, limited: false, resetsAt: 1_763_100_000_000 },
            monthly: { percent: 96, limited: true, resetsAt: 1_764_000_000_000 },
          },
          budgets: [],
        }),
      fetchImpl: counted.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(counted.calls.length, 0);
    assert.equal(state.windows?.rolling?.percent, 4);
    assert.equal(state.windows?.weekly?.percent, 31);
    assert.equal(state.windows?.monthly?.status, "limited");
    assert.equal(state.windows?.monthly?.resetsAt, 1_764_000_000_000);
  });

  it("reads the daemon's wrapped limits answer, so a key-only machine needs no path", async () => {
    // MEASURED 2026-11-27 on 2.4.2: the route answers `{ location, data }` and
    // `daemonCall` passes that whole body through, so a top-level-only parser
    // discarded the daemon's answer on every machine.
    const counted = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      limits: () =>
        Promise.resolve({
          location: { directory: "C:/work" },
          data: { go: { weekly: { percent: 12, limited: false, resetsAt: 5 } } },
        }),
      fetchImpl: counted.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(state.windows?.weekly?.percent, 12);
    assert.equal(counted.calls.length, 0);
  });

  it("falls back to the account endpoint when the daemon has no such route", async () => {
    const counted = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      session: () => Promise.resolve("st-session"),
      // An older daemon answers 404, so the injected reader answers undefined.
      limits: () => Promise.resolve(undefined),
      fetchImpl: counted.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(counted.calls.length, 1);
    assert.equal(counted.calls[0]?.url, GO_USAGE_URL);
  });

  it("ignores a daemon payload that carries no Go meters", async () => {
    const counted = counter();
    const state = await readGoUsage({
      ...base,
      readCredentialsFile: missingFile(),
      session: () => Promise.resolve("st-session"),
      limits: () => Promise.resolve({ workspace: { id: "ws_1" }, budgets: [] }),
      fetchImpl: counted.fetchImpl,
    });
    assert.equal(state.kind, "ok");
    assert.equal(counted.calls.length, 1);
    assert.equal(state.windows?.weekly?.percent, 31);
  });
});

describe("parseGoUsageLimits", () => {
  it("maps the daemon shape onto the account windows", () => {
    const windows = parseGoUsageLimits({
      go: {
        rolling: { percent: 0, limited: false, resetsAt: 1 },
        weekly: { percent: 100, limited: true, resetsAt: 2 },
      },
    });
    assert.deepEqual(windows, {
      rolling: { percent: 0, resetsAt: 1 },
      weekly: { percent: 100, status: "limited", resetsAt: 2 },
    });
  });

  it("answers undefined when there is no go block or no usable meter", () => {
    assert.equal(parseGoUsageLimits(undefined), undefined);
    assert.equal(parseGoUsageLimits({ budgets: [] }), undefined);
    assert.equal(parseGoUsageLimits({ go: {} }), undefined);
    assert.equal(parseGoUsageLimits({ go: { rolling: { percent: 1 } } })?.rolling?.percent, 1);
  });

  it("clamps a percentage the daemon got wrong", () => {
    const windows = parseGoUsageLimits({
      go: { rolling: { percent: 140, limited: false, resetsAt: 1 } },
    });
    assert.equal(windows?.rolling?.percent, 100);
  });

  it("unwraps the daemon's {location, data} envelope", () => {
    const windows = parseGoUsageLimits({
      location: { directory: "C:/work" },
      data: {
        workspace: { id: "ws_1" },
        go: { monthly: { percent: 45, limited: false, resetsAt: 1 } },
      },
    });
    assert.equal(windows?.monthly?.percent, 45);
  });

  it("prefers a bare go block over a data sibling", () => {
    const windows = parseGoUsageLimits({
      go: { rolling: { percent: 2 } },
      data: { go: { rolling: { percent: 9 } } },
    });
    assert.equal(windows?.rolling?.percent, 2);
  });
});
