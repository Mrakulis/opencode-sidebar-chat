import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { actionsForEvent, isSessionScopedAction } from "../webview-src/lib/events";
import {
  applyDelta,
  applyShellOutput,
  appendCompactionDelta,
  liveCompactionText,
  resetCompactionDelta,
  type DeltaEvent,
} from "../webview-src/lib/deltas";
import type { AnyMessage } from "../webview-src/lib/rpc";

describe("actionsForEvent", () => {
  it("routes every valuable V2 event family", () => {
    assert.ok(actionsForEvent("session.execution.succeeded").includes("sessions"));
    assert.ok(actionsForEvent("form.created").includes("forms"));
    assert.ok(actionsForEvent("mcp.status.changed").includes("mcp"));
    assert.ok(actionsForEvent("integration.updated").includes("providers"));
    assert.ok(actionsForEvent("config.updated").length === 0);
    assert.ok(actionsForEvent("vcs.branch.updated").includes("vcs"));
    assert.ok(actionsForEvent("worktree.resolved").includes("worktrees"));
    assert.ok(actionsForEvent("command.updated").includes("commands"));
    assert.ok(actionsForEvent("session.revert.committed").includes("messages"));
    assert.ok(actionsForEvent("permission.asked").includes("permissions"));
    // Forward-compat aliases (a 2.0.x daemon may emit the v2 spelling).
    assert.deepEqual(actionsForEvent("permission.v2.asked"), ["permissions"]);
    assert.deepEqual(actionsForEvent("permission.v2.replied"), ["permissions"]);
    for (const type of ["session.asset.added", "session.asset.updated", "session.asset.removed"]) {
      assert.deepEqual(actionsForEvent(type), ["assets"], type);
    }
  });
  it("requests a slash-catalog reload for command, skill and model updates", () => {
    for (const type of ["command.updated", "skill.updated", "model.updated"]) {
      assert.ok(actionsForEvent(type).includes("commands"), `${type} -> commands`);
    }
    // The `commands` action is what App.tsx maps to reloadSlash (slashTick ->
    // the Composer catalog effect). Guarded here so the wiring cannot regress.
    const app = readFileSync("webview-src/App.tsx", "utf8");
    assert.match(app, /a === "commands"\)\s*void reloadSlash\(\)/);
  });
  it("ignores TUI/CLI-only events explicitly", () => {
    assert.deepEqual(actionsForEvent("tui.prompt.append"), []);
    assert.deepEqual(actionsForEvent("installation.update.available"), []);
    assert.deepEqual(actionsForEvent("unknown.event"), []);
  });
  it("treats prototype keys as unknown event types", () => {
    assert.deepEqual(actionsForEvent("constructor"), []);
    assert.deepEqual(actionsForEvent("__proto__"), []);
    assert.deepEqual(actionsForEvent("toString"), []);
  });
  it("routes retry/status events", () => {
    assert.ok(actionsForEvent("session.retry.scheduled").includes("messages"));
    assert.ok(actionsForEvent("session.status").includes("sessions"));
  });
  it("maps usage.updated to sessions (recorded does not exist in V2)", () => {
    assert.ok(actionsForEvent("session.usage.updated").includes("sessions"));
  });
  it("routes catalog drift events to pickers", () => {
    assert.ok(actionsForEvent("models-dev.refreshed").includes("pickers"));
    assert.ok(actionsForEvent("model.updated").includes("pickers"));
    assert.ok(actionsForEvent("provider.updated").includes("providers"));
    assert.ok(actionsForEvent("agent.updated").includes("pickers"));
    assert.ok(actionsForEvent("filesystem.changed").includes("vcs"));
  });
  it("does not refetch on delta events (accumulator owns those)", () => {
    assert.deepEqual(actionsForEvent("session.text.delta"), []);
    assert.deepEqual(actionsForEvent("session.reasoning.delta"), []);
  });
  it("marks only message refreshes as session-scoped", () => {
    assert.equal(isSessionScopedAction("messages"), true);
    assert.equal(isSessionScopedAction("sessions"), false);
  });
});

describe("applyDelta", () => {
  const base: AnyMessage[] = [
    { type: "user", id: "u1", text: "hi", time: { created: 1 } },
    {
      type: "assistant",
      id: "m1",
      agent: "build",
      time: { created: 2 },
      content: [{ type: "text", text: "Hel" }],
    } as unknown as AnyMessage,
  ];

  const evt = (
    over: Partial<DeltaEvent["data"]> & { text?: string },
    type = "session.text.delta",
  ): DeltaEvent => ({
    type,
    data: { messageID: "m1", ...over },
  });

  const withTool = (toolName: string, state: Record<string, unknown>): AnyMessage[] => [
    {
      type: "assistant",
      id: "m1",
      agent: "build",
      time: { created: 2 },
      content: [
        { type: "text", text: "Hel" },
        { type: "tool", id: "t1", name: toolName, state },
      ],
    } as unknown as AnyMessage,
  ];

  it("appends to an existing text part", () => {
    const out = applyDelta(base, evt({ text: "lo" }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal((m.content[0] as { text: string }).text, "Hello");
    // original untouched (immutability)
    assert.equal((base[1] as Extract<AnyMessage, { type: "assistant" }>).content.length, 1);
  });
  it("creates a reasoning block when missing", () => {
    const out = applyDelta(base, evt({ text: "hmm" }, "session.reasoning.delta"));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal(m.content.length, 2);
    assert.equal(m.content[1]!.type, "reasoning");
  });
  it("clamps hostile huge ordinals (no allocation storm)", () => {
    const out = applyDelta(base, evt({ text: "X", ordinal: 1e9 }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    // falls back to append-to-matching; no placeholder parts allocated
    assert.equal(m.content.length, 1);
    assert.equal((m.content[0] as { text: string }).text, "HelX");
  });
  it("rejects negative ordinals via the same fallback", () => {
    const out = applyDelta(base, evt({ text: "X", ordinal: -3 }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal(m.content.length, 1);
    assert.equal((m.content[0] as { text: string }).text, "HelX");
  });
  it("assigns at the next free slot for sequential ordinals", () => {
    const out = applyDelta(base, evt({ text: "X", ordinal: 1 }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal(m.content.length, 2);
    assert.equal((m.content[1] as { text: string }).text, "X");
  });
  it("returns null for unknown messages / malformed payloads", () => {
    assert.equal(applyDelta(base, evt({ messageID: "nope", text: "x" })), null);
    assert.equal(applyDelta(base, evt({ messageID: undefined, text: "x" })), null);
    assert.equal(applyDelta(base, { type: "session.tool.progress", data: {} }), null);
  });

  it("appends tool output streamed via metadata.delta", () => {
    const out = applyDelta(
      withTool("bash", { content: [] }),
      evt({ id: "t1", metadata: { delta: "hello" } }, "session.tool.progress"),
    );
    assert.ok(out);
    const m = out![0] as Extract<AnyMessage, { type: "assistant" }>;
    const tool = m.content[1] as {
      state?: { content?: Array<{ type: string; text: string }> };
    };
    assert.deepEqual(tool.state?.content, [{ type: "text", text: "hello" }]);
  });

  it("streams write-tool input content live across deltas", () => {
    const msgs = withTool("write", { input: JSON.stringify({ content: "" }) });
    const out1 = applyDelta(msgs, evt({ id: "t1", delta: "line1" }, "session.tool.input.delta"));
    const out2 = applyDelta(out1!, evt({ id: "t1", delta: "\nline2" }, "session.tool.input.delta"));
    assert.ok(out2);
    const m = out2![0] as Extract<AnyMessage, { type: "assistant" }>;
    const tool = m.content[1] as { state?: { input?: { content: string } } };
    assert.equal((tool.state?.input as { content: string }).content, "line1\nline2");
  });

  // V2 deltas carry assistantMessageID + ordinal (NOT messageID).
  const v2Delta = (over: Partial<DeltaEvent["data"]>, type = "session.text.delta"): DeltaEvent => ({
    type,
    data: { assistantMessageID: "m1", ...over },
  });

  it("merges using the V2 assistantMessageID key", () => {
    const out = applyDelta(base, v2Delta({ delta: "lo" }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal((m.content[0] as { text: string }).text, "Hello");
  });
  it("targets the part by ordinal when it matches the delta kind", () => {
    const withReasoning: AnyMessage[] = [
      base[0]!,
      {
        type: "assistant",
        id: "m1",
        agent: "build",
        time: { created: 2 },
        content: [
          { type: "text", text: "Hel" },
          { type: "reasoning", text: "hmm" },
        ],
      } as unknown as AnyMessage,
    ];
    const out = applyDelta(withReasoning, v2Delta({ delta: "m" }, "session.reasoning.delta"));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal((m.content[1] as { text: string }).text, "hmmm");
    // text ordinal still appends to text
    const out2 = applyDelta(withReasoning, v2Delta({ delta: "lo", ordinal: 0 }));
    assert.ok(out2);
    const m2 = out2![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal((m2.content[0] as { text: string }).text, "Hello");
  });
  it("creates a part at the ordinal slot when it is beyond the end", () => {
    const onlyText: AnyMessage[] = [
      base[0]!,
      {
        type: "assistant",
        id: "m1",
        agent: "build",
        time: { created: 2 },
        content: [{ type: "text", text: "Hel" }],
      } as unknown as AnyMessage,
    ];
    const out = applyDelta(
      onlyText,
      v2Delta({ delta: "we", ordinal: 1 }, "session.reasoning.delta"),
    );
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal(m.content[1]!.type, "reasoning");
    assert.equal((m.content[1] as { text: string }).text, "we");
  });
  it("falls back to matching part when ordinal points at a different kind", () => {
    const withBoth: AnyMessage[] = [
      base[0]!,
      {
        type: "assistant",
        id: "m1",
        agent: "build",
        time: { created: 2 },
        content: [
          { type: "reasoning", text: "think" },
          { type: "text", text: "Hel" },
        ],
      } as unknown as AnyMessage,
    ];
    // text delta with ordinal 0 (which is the reasoning part) → must append to text
    const out = applyDelta(withBoth, v2Delta({ delta: "lo", ordinal: 0 }));
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    assert.equal((m.content[1] as { text: string }).text, "Hello");
  });
});

describe("applyShellOutput", () => {
  const base: AnyMessage[] = [
    { type: "user", id: "u1", text: "run it", time: { created: 1 } },
    {
      type: "assistant",
      id: "m1",
      agent: "build",
      time: { created: 2 },
      content: [
        { type: "text", text: "on it" },
        { type: "tool", id: "t1", name: "bash", state: { status: "running", content: [] } },
      ],
    } as unknown as AnyMessage,
  ];

  it("writes the polled output into the running tool card", () => {
    const out = applyShellOutput(base, {
      assistantMessageID: "m1",
      toolID: "t1",
      output: "tick 1\n",
    });
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    const tool = m.content[1] as { state?: { content?: Array<{ text?: string }> } };
    assert.equal(tool.state?.content?.[0]?.text, "tick 1\n");
  });

  it("never shrinks what is already on screen", () => {
    const grown = applyShellOutput(base, {
      assistantMessageID: "m1",
      toolID: "t1",
      output: "tick 1\ntick 2\n",
    })!;
    // A poll that resolves late with less text must not blank the card.
    assert.equal(
      applyShellOutput(grown, { assistantMessageID: "m1", toolID: "t1", output: "tick 1\n" }),
      null,
    );
    assert.equal(
      applyShellOutput(grown, { assistantMessageID: "m1", toolID: "t1", output: "tick 3\n" }),
      null,
      "a shorter unrelated read is refused too",
    );
  });

  it("falls back to the last tool when the id is unknown", () => {
    const out = applyShellOutput(base, { assistantMessageID: "m1", output: "hello" });
    assert.ok(out);
    const m = out![1] as Extract<AnyMessage, { type: "assistant" }>;
    const tool = m.content[1] as { state?: { content?: Array<{ text?: string }> } };
    assert.equal(tool.state?.content?.[0]?.text, "hello");
  });

  it("refuses a message it does not have, or a non-assistant one", () => {
    assert.equal(
      applyShellOutput(base, { assistantMessageID: "nope", toolID: "t1", output: "x" }),
      null,
    );
    assert.equal(
      applyShellOutput(base, { assistantMessageID: "u1", toolID: "t1", output: "x" }),
      null,
    );
  });
});

describe("compaction stream", () => {
  const evt = (data: Record<string, unknown>): DeltaEvent => ({
    type: "session.compaction.delta",
    data: data as DeltaEvent["data"],
  });

  it("accumulates the streamed summary per session", () => {
    const a = appendCompactionDelta({}, evt({ sessionID: "s1", text: "Summar" }));
    assert.deepEqual(a, { s1: "Summar" });
    const b = appendCompactionDelta(a!, evt({ sessionID: "s1", text: "ising the context" }));
    assert.deepEqual(b, { s1: "Summarising the context" });
    const c = appendCompactionDelta(b!, evt({ sessionID: "s2", text: "other" }));
    assert.deepEqual(c, { s1: "Summarising the context", s2: "other" });
    // the input map is never mutated in place
    assert.deepEqual(b, { s1: "Summarising the context" });
  });

  it("ignores other event types and unusable payloads", () => {
    assert.equal(
      appendCompactionDelta({}, { type: "session.text.delta", data: { text: "x" } }),
      null,
    );
    assert.equal(appendCompactionDelta({}, evt({ text: "no session" })), null);
    assert.equal(appendCompactionDelta({}, evt({ sessionID: "s1" })), null);
    assert.equal(appendCompactionDelta({}, evt({ sessionID: "s1", text: "" })), null);
  });

  it("accepts the legacy `delta` spelling", () => {
    assert.deepEqual(
      appendCompactionDelta(
        {},
        { type: "session.compaction.delta", data: { sessionID: "s1", delta: "hi" } },
      ),
      { s1: "hi" },
    );
  });

  it("drops a session buffer when a new compaction starts", () => {
    const state = { s1: "old text", s2: "keep" };
    assert.deepEqual(resetCompactionDelta(state, "s1"), { s2: "keep" });
    // unchanged map is returned as-is when there is nothing to drop
    assert.equal(resetCompactionDelta(state, "s3"), state);
  });

  it("prefers whichever copy of the text is further along", () => {
    assert.equal(liveCompactionText("persisted", "persisted and more"), "persisted and more");
    assert.equal(liveCompactionText("persisted longer", "short"), "persisted longer");
    assert.equal(liveCompactionText(undefined, "streamed"), "streamed");
    assert.equal(liveCompactionText("only persisted", undefined), "only persisted");
    assert.equal(liveCompactionText(undefined, undefined), "");
  });
});
