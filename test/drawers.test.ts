import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DRAWER_IDS, drawerSetter, isDrawerId, type DrawerId } from "../webview-src/lib/drawers";

/** Minimal stand-in for a React state slot, including functional updates. */
function makeStore() {
  let state: DrawerId | null = null;
  const setActive = (value: unknown): void => {
    state =
      typeof value === "function"
        ? (value as (prev: DrawerId | null) => DrawerId | null)(state)
        : (value as DrawerId | null);
  };
  return {
    setActive: setActive as Parameters<typeof drawerSetter>[1],
    get: (): DrawerId | null => state,
  };
}

describe("DRAWER_IDS", () => {
  it("has no duplicates", () => {
    assert.equal(new Set(DRAWER_IDS).size, DRAWER_IDS.length);
  });

  it("includes the media, speech, side-thread and help drawers", () => {
    assert.equal(isDrawerId("assets"), true);
    assert.equal(isDrawerId("speech"), true);
    assert.equal(isDrawerId("sideThreads"), true);
    assert.equal(isDrawerId("help"), true);
  });

  it("no longer opens the removed environment-secrets drawer", () => {
    assert.equal(isDrawerId("secrets"), false);
  });
});

describe("isDrawerId", () => {
  it("accepts every known drawer", () => {
    for (const id of DRAWER_IDS) assert.equal(isDrawerId(id), true, id);
  });

  it("refuses anything the panel cannot open", () => {
    // The id arrives over the webview boundary, so a typo must not throw or
    // open some unrelated drawer.
    assert.equal(isDrawerId(""), false);
    assert.equal(isDrawerId("settings"), false);
    assert.equal(isDrawerId("companion "), false);
    assert.equal(isDrawerId("companion\n"), false);
  });
});

describe("drawerSetter", () => {
  it("opens its own drawer", () => {
    const store = makeStore();
    drawerSetter("sessions", store.setActive)(true);
    assert.equal(store.get(), "sessions");
  });

  it("closes its own drawer", () => {
    const store = makeStore();
    drawerSetter("sessions", store.setActive)(true);
    drawerSetter("sessions", store.setActive)(false);
    assert.equal(store.get(), null);
  });

  it("lets only one drawer be open at a time", () => {
    const store = makeStore();
    drawerSetter("sessions", store.setActive)(true);
    drawerSetter("usage", store.setActive)(true);
    assert.equal(store.get(), "usage");
  });

  it("closing an inactive drawer leaves the active one alone", () => {
    const store = makeStore();
    drawerSetter("sessions", store.setActive)(true);
    drawerSetter("usage", store.setActive)(false);
    assert.equal(store.get(), "sessions");
  });

  it("honours a functional update against the current value", () => {
    const store = makeStore();
    const setSessions = drawerSetter("sessions", store.setActive);
    setSessions((open) => !open);
    assert.equal(store.get(), "sessions");
    setSessions((open) => !open);
    assert.equal(store.get(), null);
  });
});
