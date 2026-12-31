import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SIDE_THREADS_UNAVAILABLE,
  normalizeSideList,
  normalizeSideMetadata,
  normalizeSideThread,
  sideCreateFailure,
} from "../src/sideThreads";
import { isSideCommand, parseSideCommand } from "../webview-src/lib/side";

describe("normalizeSideThread", () => {
  it("accepts a bare session row and a {data} wrapper", () => {
    assert.deepEqual(
      normalizeSideThread({
        id: "ses_side",
        title: "Why did step 2 fail?",
        location: { directory: "D:/code" },
        time: { created: 10, updated: 20 },
      }),
      {
        id: "ses_side",
        title: "Why did step 2 fail?",
        directory: "D:/code",
        created: 10,
        updated: 20,
      },
    );
    assert.deepEqual(normalizeSideThread({ data: { id: "ses_wrapped", title: "  trimmed  " } }), {
      id: "ses_wrapped",
      title: "trimmed",
    });
  });

  it("drops rows without a usable id and ignores malformed fields", () => {
    assert.equal(normalizeSideThread({ title: "no id" }), undefined);
    assert.equal(normalizeSideThread({ id: "   " }), undefined);
    assert.equal(normalizeSideThread(null), undefined);
    assert.deepEqual(normalizeSideThread({ id: "ses_1", title: 7, time: { created: "x" } }), {
      id: "ses_1",
    });
  });
});

describe("normalizeSideList", () => {
  it("reads bare arrays and wrapped data arrays, newest rows kept in order", () => {
    const bare = normalizeSideList([
      { id: "a", title: "A" },
      { id: "b" },
      null,
      { title: "no id" },
    ]);
    assert.deepEqual(bare, [{ id: "a", title: "A" }, { id: "b" }]);
    assert.deepEqual(normalizeSideList({ data: [{ id: "c" }] }), [{ id: "c" }]);
  });

  it("answers nothing for shapes that are not a list", () => {
    assert.deepEqual(normalizeSideList(undefined), []);
    assert.deepEqual(normalizeSideList({ data: {} }), []);
    assert.deepEqual(normalizeSideList("nope"), []);
  });
});

describe("normalizeSideMetadata", () => {
  it("reads mainSessionID, agent and model from the wrapped answer", () => {
    assert.deepEqual(
      normalizeSideMetadata({
        data: {
          mainSessionID: "ses_main",
          agent: "build",
          model: { id: "gpt-5", providerID: "openai" },
        },
      }),
      {
        mainSessionID: "ses_main",
        agent: "build",
        model: { id: "gpt-5", providerID: "openai" },
      },
    );
  });

  it("reads null for an ordinary session, a fork, or an absent route", () => {
    assert.equal(normalizeSideMetadata({ data: null }), null);
    assert.equal(normalizeSideMetadata(null), null);
    assert.equal(normalizeSideMetadata(undefined), null);
    assert.equal(normalizeSideMetadata({ data: { agent: "build" } }), null);
  });

  it("accepts a bare metadata object too", () => {
    assert.deepEqual(normalizeSideMetadata({ mainSessionID: "ses_main" }), {
      mainSessionID: "ses_main",
    });
  });
});

describe("sideCreateFailure", () => {
  it("explains a missing route as needing OpenCode 2.7.0 and the flag", () => {
    const failure = sideCreateFailure(404, "404 page not found");
    assert.equal(failure.ok, false);
    assert.equal(failure.unsupported, true);
    assert.match(failure.message, /2\.7\.0/);
    assert.match(failure.message, /side_threads/);
  });

  it("keeps a typed server message such as SessionNotFoundError", () => {
    assert.deepEqual(
      sideCreateFailure(404, JSON.stringify({ message: "Session not found: ses_x" })),
      { ok: false, message: "Session not found: ses_x" },
    );
  });

  it("explains a disabled flag from 403 or 503", () => {
    assert.match(
      sideCreateFailure(503, JSON.stringify({ message: "Side threads are off" })).message,
      /Side threads are off/,
    );
    assert.match(sideCreateFailure(403, "").message, /side_threads/);
  });

  it("exports the list-unavailable sentence", () => {
    assert.match(SIDE_THREADS_UNAVAILABLE, /2\.7\.0/);
  });
});

describe("/side parsing", () => {
  it("recognises the builtin only as a leading command", () => {
    assert.equal(isSideCommand("/side"), true);
    assert.equal(isSideCommand("  /side why?  "), true);
    assert.equal(isSideCommand("/sidex why?"), false);
    assert.equal(isSideCommand("hello /side"), false);
    assert.equal(isSideCommand("/btw why?"), false);
  });

  it("parses a question and rejects an empty one", () => {
    assert.deepEqual(parseSideCommand("/side why did step 2 fail?"), {
      question: "why did step 2 fail?",
    });
    assert.deepEqual(parseSideCommand("/side   spaced   "), { question: "spaced" });
    assert.deepEqual(parseSideCommand("/side first line\nsecond line"), {
      question: "first line\nsecond line",
    });
    assert.equal(parseSideCommand("/side"), undefined);
    assert.equal(parseSideCommand("/side   "), undefined);
    assert.equal(parseSideCommand("/btw why?"), undefined);
  });
});
