import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hostConfigFingerprint,
  isDetachedHost,
  isProcessAlive,
  runtimeFileOwnedBy,
  shouldReplaceHost,
  signalableHostPid,
} from "../src/companionSettings";

/**
 * Global ("background") mode must only ever adopt a *detached* host.
 *
 * Adopting an in-process listener looked identical from the outside — a healthy
 * `/opencode2/health` on the configured port — so the host was never spawned and
 * the user got a working phone URL with no tray icon and no explanation (seen
 * live 2026-09-15: the panel said "running (other window)" while an extension
 * host held the port in-process).
 */
describe("detached host evidence", () => {
  it("accepts a live pid that both the probe and the runtime file agree on", () => {
    assert.equal(isDetachedHost({ healthPid: 4242, runtimePid: 4242, runtimeAlive: true }), true);
  });

  it("rejects an in-process listener (no runtime file)", () => {
    assert.equal(
      isDetachedHost({ healthPid: 4242, runtimePid: undefined, runtimeAlive: true }),
      false,
    );
  });

  it("proves a detached host by its build version when the runtime file is gone", () => {
    // A sibling host's shutdown used to clear a live host's runtime file; the
    // in-process listener never reports a version, so this still separates them
    // (seen live 2026-10-09: a live host the supervisor refused to replace).
    assert.equal(
      isDetachedHost({
        healthPid: 4242,
        runtimePid: undefined,
        runtimeAlive: true,
        healthVersion: "1.9.1",
      }),
      true,
    );
    assert.equal(
      isDetachedHost({ healthPid: 4242, runtimePid: undefined, runtimeAlive: true }),
      false,
    );
  });

  it("rejects a mismatched or recycled pid", () => {
    assert.equal(isDetachedHost({ healthPid: 4242, runtimePid: 1111, runtimeAlive: true }), false);
    assert.equal(isDetachedHost({ healthPid: 4242, runtimePid: 1111, runtimeAlive: false }), false);
  });

  it("rejects a stale runtime file whose process is gone", () => {
    assert.equal(isDetachedHost({ healthPid: 4242, runtimePid: 4242, runtimeAlive: false }), false);
  });

  it("rejects a missing health pid", () => {
    assert.equal(
      isDetachedHost({ healthPid: undefined, runtimePid: 4242, runtimeAlive: true }),
      false,
    );
    assert.equal(isDetachedHost({ runtimeAlive: false }), false);
  });
});

describe("pid liveness probe", () => {
  it("finds this process alive and nonsense pids dead", () => {
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(undefined), false);
    assert.equal(isProcessAlive(0), false);
  });
});

describe("runtime file ownership", () => {
  it("clears only a file this pid wrote", () => {
    assert.equal(runtimeFileOwnedBy(JSON.stringify({ pid: 7 }), 7), true);
    assert.equal(runtimeFileOwnedBy(JSON.stringify({ pid: 8 }), 7), false);
  });

  it("treats a pid-less or unreadable file as clearable", () => {
    // A `--status` probe file carries no pid; a corrupt file is nobody's record.
    assert.equal(runtimeFileOwnedBy(JSON.stringify({ bind: "0.0.0.0" }), 7), true);
    assert.equal(runtimeFileOwnedBy("not json", 7), true);
  });
});

describe("signalable host pid (the only pid a stop may signal)", () => {
  const alive = () => true;
  const dead = () => false;

  it("accepts the recorded pid for the same port", () => {
    assert.equal(signalableHostPid({ pid: 4242, port: 12421 }, 12421, 999, alive), 4242);
  });

  it("accepts a record with no port (older hosts)", () => {
    assert.equal(signalableHostPid({ pid: 4242 }, 12421, 999, alive), 4242);
  });

  it("refuses a record from another port", () => {
    // A stale record for a different bind must never make us kill a process
    // that has nothing to do with the port we are freeing.
    assert.equal(signalableHostPid({ pid: 4242, port: 12422 }, 12421, 999, alive), undefined);
  });

  it("refuses our own pid, a dead pid, and a missing record", () => {
    assert.equal(signalableHostPid({ pid: 999, port: 12421 }, 12421, 999, alive), undefined);
    assert.equal(signalableHostPid({ pid: 4242, port: 12421 }, 12421, 999, dead), undefined);
    assert.equal(signalableHostPid(undefined, 12421, 999, alive), undefined);
  });
});

/**
 * A detached host serves until something replaces it, so an extension update
 * leaves the old build running forever — the user's fixes silently do nothing
 * (live 2026-09-15: 0.6.83 installed, a 0.6.82 host still advertising a dead
 * address). The decision is pure so it can be pinned down here.
 */
describe("host replacement", () => {
  const installed = (version: string | undefined, script?: string) => ({ version, script });

  it("replaces a host running an older build", () => {
    assert.equal(shouldReplaceHost({ version: "0.6.82" }, installed("0.6.84")), true);
  });

  it("keeps a host already running this build", () => {
    assert.equal(shouldReplaceHost({ version: "0.6.84" }, installed("0.6.84")), false);
  });

  it("never downgrades a newer host from an older window", () => {
    // A still-running 1.3.0 window must not stop a 1.4.0 host and spawn its own
    // 1.3.0 build on the next sync.
    assert.equal(shouldReplaceHost({ version: "1.4.0" }, installed("1.3.0")), false);
  });

  it("replaces a host too old to report a version", () => {
    assert.equal(shouldReplaceHost({}, installed("0.6.84")), true);
  });

  it("replaces a same-version host launched from a different bundle", () => {
    const host = { version: "1.4.0", script: "C:\\old\\dist\\companion.js" };
    assert.equal(shouldReplaceHost(host, installed("1.4.0", "C:\\new\\dist\\companion.js")), true);
  });

  it("keeps a same-version host launched from the installed bundle", () => {
    const script = "C:\\ext\\dist\\companion.js";
    assert.equal(
      shouldReplaceHost({ version: "1.4.0", script }, installed("1.4.0", script)),
      false,
    );
  });

  it("does not replace on an unprovable path", () => {
    // A missing script on either side cannot prove a mismatch, so version wins.
    assert.equal(shouldReplaceHost({ version: "1.4.0" }, installed("1.4.0", "C:\\x")), false);
    assert.equal(
      shouldReplaceHost({ version: "1.4.0", script: "C:\\x" }, installed("1.4.0")),
      false,
    );
  });

  it("replaces a same-build host whose launch config drifted", () => {
    // A host reads its bind/auth/tunnel argv once and never again, so a settings
    // change must respawn it; otherwise the drawer's toggle changes nothing.
    const script = "C:\\ext\\dist\\companion.js";
    const host = { version: "1.4.0", script, config: "aaaa" };
    assert.equal(shouldReplaceHost(host, { version: "1.4.0", script, config: "bbbb" }), true);
    assert.equal(shouldReplaceHost(host, { version: "1.4.0", script, config: "aaaa" }), false);
  });

  it("does not replace when a config fingerprint is missing on either side", () => {
    // A host too old to report one is left to the version/script rules, so this
    // never becomes a replace-on-every-sync loop against an older host.
    const script = "C:\\ext\\dist\\companion.js";
    assert.equal(
      shouldReplaceHost({ version: "1.4.0", script }, { version: "1.4.0", script, config: "bbbb" }),
      false,
    );
    assert.equal(
      shouldReplaceHost({ version: "1.4.0", script, config: "aaaa" }, { version: "1.4.0", script }),
      false,
    );
  });

  it("never replaces anything when the extension version is unknown", () => {
    // Without a version to compare there is nothing to prove is stale, and a
    // restart loop would be worse than a stale host.
    assert.equal(shouldReplaceHost({ version: "0.6.82" }, installed(undefined)), false);
    assert.equal(shouldReplaceHost({}, installed(undefined)), false);
  });
});

describe("host config fingerprint", () => {
  const base = {
    enabled: true,
    hostname: "127.0.0.1",
    port: 12421,
    username: "opencode",
    password: "secret",
    cors: [] as string[],
  };

  it("is stable and order-independent for the same config", () => {
    assert.equal(hostConfigFingerprint(base), hostConfigFingerprint({ ...base }));
    assert.equal(
      hostConfigFingerprint({ ...base, cors: ["a", "b"] }),
      hostConfigFingerprint({ ...base, cors: ["b", "a"] }),
    );
  });

  it("changes when any launch-relevant field changes", () => {
    const start = hostConfigFingerprint(base);
    assert.notEqual(start, hostConfigFingerprint({ ...base, port: 12422 }));
    assert.notEqual(start, hostConfigFingerprint({ ...base, hostname: "0.0.0.0" }));
    assert.notEqual(start, hostConfigFingerprint({ ...base, password: "other" }));
    assert.notEqual(start, hostConfigFingerprint({ ...base, tunnel: true }));
    assert.notEqual(start, hostConfigFingerprint({ ...base, cors: ["http://x"] }));
  });

  it("treats tunnel undefined and false as the same config", () => {
    assert.equal(hostConfigFingerprint(base), hostConfigFingerprint({ ...base, tunnel: false }));
  });
});
