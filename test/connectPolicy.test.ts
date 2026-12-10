import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideStart, nextObserveDelay, observerAllowed, startPending } from "../src/connectPolicy";

const WINDOW = 30_000;

describe("decideStart", () => {
  it("starts a service when none has been started yet", () => {
    const decision = decideStart({
      now: 1000,
      startedAt: undefined,
      windowMs: WINDOW,
      forced: false,
    });
    assert.equal(decision.spawn, true);
    assert.match(decision.reason, /no service has been started/);
  });

  it("does not start a second service inside the registration window", () => {
    const decision = decideStart({
      now: 11_000,
      startedAt: 10_000,
      windowMs: WINDOW,
      forced: false,
    });
    assert.equal(decision.spawn, false);
    assert.match(decision.reason, /still registering/);
  });

  it("starts again once the window has expired", () => {
    const decision = decideStart({
      now: 45_000,
      startedAt: 10_000,
      windowMs: WINDOW,
      forced: false,
    });
    assert.equal(decision.spawn, true);
    assert.match(decision.reason, /never registered/);
  });

  it("treats the window edge as expired", () => {
    const decision = decideStart({
      now: 40_000,
      startedAt: 10_000,
      windowMs: WINDOW,
      forced: false,
    });
    assert.equal(decision.spawn, true);
  });

  it("always starts when the user forced it, even inside the window", () => {
    const decision = decideStart({
      now: 11_000,
      startedAt: 10_000,
      windowMs: WINDOW,
      forced: true,
    });
    assert.equal(decision.spawn, true);
    assert.match(decision.reason, /explicit start/);
  });
});

describe("startPending", () => {
  it("is false when nothing was started", () => {
    assert.equal(startPending(undefined, 10_000, WINDOW), false);
  });

  it("is true inside the window and false after it", () => {
    assert.equal(startPending(10_000, 11_000, WINDOW), true);
    assert.equal(startPending(10_000, 40_001, WINDOW), false);
  });
});

describe("observerAllowed", () => {
  const idle = {
    connected: false,
    connecting: false,
    retryScheduled: false,
    startPending: false,
    explicitUrl: false,
  };

  it("allows a check when nothing else owns the connection", () => {
    assert.equal(observerAllowed(idle).allowed, true);
  });

  it("refuses while connected, connecting, retrying, registering or pinned to a URL", () => {
    assert.equal(observerAllowed({ ...idle, connected: true }).allowed, false);
    assert.equal(observerAllowed({ ...idle, connecting: true }).allowed, false);
    assert.equal(observerAllowed({ ...idle, retryScheduled: true }).allowed, false);
    assert.equal(observerAllowed({ ...idle, startPending: true }).allowed, false);
    assert.equal(observerAllowed({ ...idle, explicitUrl: true }).allowed, false);
  });

  it("explains each refusal for the log", () => {
    for (const [key, needle] of [
      ["connected", /already connected/],
      ["connecting", /attempt is in progress/],
      ["retryScheduled", /retry is already scheduled/],
      ["startPending", /still registering/],
      ["explicitUrl", /fixed server URL/],
    ] as const) {
      assert.match(observerAllowed({ ...idle, [key]: true }).reason, needle);
    }
  });

  it("marks only the temporary reasons as transient", () => {
    assert.equal(observerAllowed({ ...idle, connecting: true }).transient, true);
    assert.equal(observerAllowed({ ...idle, retryScheduled: true }).transient, true);
    assert.equal(observerAllowed({ ...idle, startPending: true }).transient, true);
    // Re-arming on these would be a no-op timer loop.
    assert.equal(observerAllowed({ ...idle, connected: true }).transient, false);
    assert.equal(observerAllowed({ ...idle, explicitUrl: true }).transient, false);
    assert.equal(observerAllowed(idle).transient, false);
  });
});

describe("nextObserveDelay", () => {
  it("starts at the base and doubles", () => {
    assert.equal(nextObserveDelay(0, 10_000, 60_000), 10_000);
    assert.equal(nextObserveDelay(1, 10_000, 60_000), 20_000);
    assert.equal(nextObserveDelay(2, 10_000, 60_000), 40_000);
  });

  it("caps at the maximum", () => {
    assert.equal(nextObserveDelay(3, 10_000, 60_000), 60_000);
    assert.equal(nextObserveDelay(50, 10_000, 60_000), 60_000);
  });

  it("treats a negative attempt as the first check", () => {
    assert.equal(nextObserveDelay(-5, 10_000, 60_000), 10_000);
  });
});
