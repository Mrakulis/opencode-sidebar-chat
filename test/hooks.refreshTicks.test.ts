import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, renderHook } from "./reactHarness";
import { useRefreshTicks } from "../webview-src/lib/useRefreshTicks";

describe("useRefreshTicks", () => {
  it("bumps one area without touching the others", () => {
    const { result } = renderHook(() => useRefreshTicks());
    assert.equal(result.current.ticks.mcp, 0);
    assert.equal(result.current.ticks.providers, 0);

    act(() => result.current.bump("mcp"));
    assert.equal(result.current.ticks.mcp, 1);
    assert.equal(result.current.ticks.providers, 0);

    act(() => result.current.bump("mcp"));
    assert.equal(result.current.ticks.mcp, 2);

    act(() => result.current.bump("providers"));
    assert.equal(result.current.ticks.providers, 1);
    assert.equal(result.current.ticks.mcp, 2);
  });

  it("keeps bump's identity stable across renders (event-effect safe)", () => {
    const { result, rerender } = renderHook(() => useRefreshTicks());
    const first = result.current.bump;
    rerender();
    assert.equal(result.current.bump, first);
  });
});
