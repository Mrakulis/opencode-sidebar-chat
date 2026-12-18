import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BoundedTextStore } from "../src/previewStore";

describe("BoundedTextStore", () => {
  it("drops the oldest entry when the 21st is put into a limit-20 store", () => {
    const store = new BoundedTextStore(20);
    const keys = Array.from({ length: 20 }, (_, i) => store.put(`doc-${i}`));
    assert.equal(store.size, 20);
    assert.equal(store.get(keys[0]!), "doc-0");

    const overflow = store.put("doc-20");
    assert.equal(store.size, 20);
    assert.equal(store.get(keys[0]!), undefined);
    assert.equal(store.get(keys[1]!), "doc-1");
    assert.equal(store.get(overflow), "doc-20");
  });

  it("uses the injected key maker and clears on request", () => {
    const store = new BoundedTextStore(2, (n) => `k-${n}`);
    assert.equal(store.put("a"), "k-0");
    assert.equal(store.put("b"), "k-1");
    store.clear();
    assert.equal(store.size, 0);
    assert.equal(store.get("k-0"), undefined);
  });
});
