import assert from "node:assert/strict";
import test from "node:test";

import { blockingWork, isMovedToBackground, movedShellID } from "../webview-src/lib/backgroundWork";
import {
  compactionCutoff,
  describeSynthetic,
  finishedShellIDs,
  isBackgroundNote,
  noteSummary,
} from "../src/backgroundNote";

/* Fixtures mirror the payloads measured live on the V2 daemon
 * (scripts/background-probe.mjs): a foreground shell call, a subagent call,
 * the same shell call after `session.background`, and the two synthetic
 * messages the daemon injects. */

const shellRunning = {
  type: "tool",
  id: "call_shell",
  name: "shell",
  state: {
    status: "running",
    input: { command: 'node -e "setTimeout(()=>{}, 20000)"' },
    metadata: { sessionID: "ses_parent", shellID: "sh_01" },
  },
};

const shellMoved = {
  type: "tool",
  id: "call_shell",
  name: "shell",
  state: {
    status: "completed",
    input: { command: 'node -e "setTimeout(()=>{}, 20000)"' },
    content: [{ type: "text", text: "Command moved to the background (shell ID: sh_01)." }],
    metadata: { status: "running", truncated: false, shellID: "sh_01" },
  },
};

const subagentRunning = {
  type: "tool",
  id: "call_sub",
  name: "subagent",
  state: {
    status: "running",
    input: { description: "map the auth flow", agent: "explore" },
    metadata: { sessionID: "ses_child" },
  },
};

const readRunning = {
  type: "tool",
  id: "call_read",
  name: "read",
  state: { status: "running", input: { filePath: "src/a.ts" }, metadata: {} },
};

const assistant = (content: unknown[], completed?: number) => ({
  type: "assistant",
  id: `msg_${Math.random().toString(36).slice(2)}`,
  agent: "build",
  time: { created: 1, ...(completed === undefined ? {} : { completed }) },
  content: content as never,
});

const moveNote = {
  type: "synthetic",
  id: "msg_move",
  time: { created: 2 },
  text: [
    "User requested that active blocking work be moved to the background.",
    "",
    "Backgrounded work:",
    '- shell: node -e "setTimeout(()=>{}, 20000)"',
    "",
    "The backgrounded work is still unfinished. Move on to other work if you can.",
  ].join("\n"),
};

const doneNote = {
  type: "synthetic",
  id: "msg_done",
  time: { created: 3 },
  text: '<shell id="sh_01" state="completed" command="node -e &quot;x&quot;">\n(no output)\n</shell>',
  description: 'node -e "x"',
  metadata: { source: "shell", shellID: "sh_01", state: "completed", exit: 0 },
};

const compactionMarker = { type: "synthetic", id: "msg_marker", time: { created: 4 } };

test("blockingWork reports a running shell with its command and shell id", () => {
  const work = blockingWork([assistant([shellRunning])]);
  assert.equal(work.length, 1);
  const [first] = work;
  assert.ok(first);
  assert.deepEqual(
    { kind: first.kind, partID: first.partID, targetID: first.targetID, label: first.label },
    {
      kind: "shell",
      partID: "call_shell",
      targetID: "sh_01",
      label: 'node -e "setTimeout(()=>{}, 20000)"',
    },
  );
});

test("blockingWork reports a running subagent with its description and child session", () => {
  const work = blockingWork([assistant([subagentRunning])]);
  assert.equal(work.length, 1);
  const [first] = work;
  assert.ok(first);
  assert.deepEqual(
    { kind: first.kind, targetID: first.targetID, label: first.label },
    { kind: "subagent", targetID: "ses_child", label: "map the auth flow" },
  );
});

test("blockingWork ignores a shell call the daemon already moved to the background", () => {
  assert.deepEqual(blockingWork([assistant([shellMoved], 9)]), []);
});

test("blockingWork ignores running tools that cannot be backgrounded", () => {
  assert.deepEqual(blockingWork([assistant([readRunning])]), []);
});

test("blockingWork reads only the newest assistant message", () => {
  const messages = [assistant([shellRunning], 5), assistant([], 6)];
  assert.deepEqual(blockingWork(messages), []);
});

test("blockingWork ignores a running part left in a finished message", () => {
  // An interrupted turn can leave a part marked running; upstream reads only the
  // newest unfinished assistant message, so nothing is offered for it.
  assert.deepEqual(blockingWork([assistant([shellRunning], 5)]), []);
});

test("blockingWork tolerates an empty message list", () => {
  assert.deepEqual(blockingWork([]), []);
  assert.deepEqual(blockingWork(undefined), []);
});

test("describeSynthetic explains the move note as a list of moved work", () => {
  const note = describeSynthetic(moveNote);
  assert.equal(note?.kind, "background-move");
  assert.deepEqual(note?.lines, ['shell: node -e "setTimeout(()=>{}, 20000)"']);
});

test("describeSynthetic explains a finished background command", () => {
  const note = describeSynthetic(doneNote);
  assert.equal(note?.kind, "background-done");
  assert.equal(note?.label, 'node -e "x"');
  assert.deepEqual(note?.lines, ["(no output)"]);
});

test("describeSynthetic leaves the compaction marker to the token logic", () => {
  assert.equal(describeSynthetic(compactionMarker), undefined);
  assert.equal(isBackgroundNote(compactionMarker), false);
});

test("isBackgroundNote recognises only the two measured background notes", () => {
  assert.equal(isBackgroundNote(moveNote), true);
  assert.equal(isBackgroundNote(doneNote), true);
  assert.equal(isBackgroundNote(compactionMarker), false);
  assert.equal(isBackgroundNote({ type: "user", text: "hello" }), false);
});

/* The token meter treats the newest synthetic marker as a compaction checkpoint.
 * A background note is synthetic too, so it must not move that checkpoint:
 * measured live, one arrives mid-turn and another resumes the run. */

test("compactionCutoff takes the newest text-less synthetic marker", () => {
  assert.equal(
    compactionCutoff([{ type: "user" }, { ...compactionMarker, time: { created: 40 } }]),
    40,
  );
});

test("compactionCutoff ignores background notes", () => {
  assert.equal(
    compactionCutoff([{ ...compactionMarker, time: { created: 40 } }, moveNote, doneNote]),
    40,
  );
});

test("compactionCutoff is zero when no synthetic marker exists", () => {
  assert.equal(compactionCutoff([{ type: "user" }, { type: "assistant" }]), 0);
});

/* Subagents are the other movable job type, and their completion note has its
 * own shape: `metadata.source === "subagent"` with a `<subagent ...>` body
 * (packages/core/src/session/subagent-completion.ts upstream). */

const subagentDoneNote = {
  type: "synthetic",
  id: "msg_sub_done",
  time: { created: 5 },
  description: "map the auth flow",
  text: '<subagent sessionID="ses_child" state="completed" description="map the auth flow">\nFound three files.\n</subagent>',
  metadata: { source: "subagent", childID: "ses_child", agent: "explore", state: "completed" },
};

test("describeSynthetic explains a finished background subagent", () => {
  const note = describeSynthetic(subagentDoneNote);
  assert.equal(note?.kind, "background-done");
  assert.equal(note?.source, "subagent");
  assert.equal(note?.label, "map the auth flow");
  assert.deepEqual(note?.lines, ["Found three files."]);
  assert.equal(isBackgroundNote(subagentDoneNote), true);
});

test("describeSynthetic reports the source of a finished shell command", () => {
  const note = describeSynthetic(doneNote);
  assert.equal(note?.kind === "background-done" ? note.source : undefined, "shell");
});

test("finishedShellIDs lists the shells a completion note closed", () => {
  assert.deepEqual([...finishedShellIDs([moveNote, doneNote])], ["sh_01"]);
  assert.deepEqual([...finishedShellIDs([moveNote])], []);
  assert.deepEqual([...finishedShellIDs(undefined)], []);
  assert.deepEqual(
    [
      ...finishedShellIDs([
        { ...doneNote, metadata: { ...doneNote.metadata, state: "error", shellID: "sh_02" } },
      ]),
    ],
    ["sh_02"],
  );
});

/* A moved shell call is `completed` for the tool while the command keeps
 * running, so the card must say so instead of reading as finished. */

test("isMovedToBackground reads the daemon's completed-but-running marker", () => {
  assert.equal(isMovedToBackground(shellMoved.state), true);
  assert.equal(movedShellID(shellMoved.state), "sh_01");
  assert.equal(isMovedToBackground(shellRunning.state), false);
  assert.equal(movedShellID(shellRunning.state), undefined);
  assert.equal(
    isMovedToBackground({
      status: "completed",
      input: {},
      content: [{ type: "text", text: "done" }],
      metadata: { status: "completed", shellID: "sh_01" },
    }),
    false,
  );
  assert.equal(isMovedToBackground(undefined), false);
});

/* A completion note carries the job's whole body, and the daemon resumes the
 * turn right after it. The summary is what the collapsed row renders, so it is
 * pure and tested here rather than decided inside the feed. */

const noisyDoneNote = {
  type: "synthetic",
  id: "msg_noisy",
  time: { created: 6 },
  description: "npm run build",
  text: [
    '<shell id="sh_02" state="completed" command="npm run build">',
    ...Array.from({ length: 214 }, (_, i) => `line ${i + 1}`),
    "Build succeeded in 41s",
    "</shell>",
  ].join("\n"),
  metadata: { source: "shell", shellID: "sh_02", state: "completed", exit: 0 },
};

test("noteSummary collapses a noisy completion to its last line", () => {
  const summary = noteSummary(describeSynthetic(noisyDoneNote));
  assert.ok(summary);
  assert.equal(summary.label, "Background command finished");
  assert.equal(summary.subject, "npm run build");
  assert.equal(summary.outcome, "exit 0");
  assert.equal(summary.preview, "Build succeeded in 41s");
  assert.equal(summary.hidden, 214);
  assert.equal(summary.expandable, true);
});

test("noteSummary names a subagent completion as a subagent", () => {
  const summary = noteSummary(describeSynthetic(subagentDoneNote));
  assert.ok(summary);
  assert.equal(summary.label, "Background subagent finished");
  assert.equal(summary.subject, "map the auth flow");
  assert.equal(summary.outcome, "completed");
  assert.equal(summary.preview, "Found three files.");
  assert.equal(summary.hidden, 0);
  assert.equal(summary.expandable, false);
});

test("noteSummary keeps a body-less note deliberate", () => {
  const summary = noteSummary(describeSynthetic(doneNote));
  assert.ok(summary);
  assert.equal(summary.preview, "(no output)");
  assert.equal(summary.hidden, 0);
  assert.equal(summary.expandable, false);
});

test("noteSummary never invents an outcome", () => {
  const bare = {
    type: "synthetic",
    id: "msg_bare",
    text: '<shell id="sh_03" state="killed">\nstopped\n</shell>',
    metadata: { source: "shell", shellID: "sh_03" },
  };
  // The note's own state word, not a guessed exit code.
  assert.equal(noteSummary(describeSynthetic(bare))?.outcome, "killed");
  const silent = { ...bare, text: '<shell id="sh_03">\nstopped\n</shell>' };
  assert.equal(noteSummary(describeSynthetic(silent))?.outcome, undefined);
});

test("noteSummary offers a disclosure for one very long line", () => {
  const long = {
    type: "synthetic",
    id: "msg_long",
    text: `<shell id="sh_04">\n${"x".repeat(400)}\n</shell>`,
    metadata: { source: "shell", shellID: "sh_04" },
  };
  const summary = noteSummary(describeSynthetic(long));
  assert.ok(summary);
  assert.equal(summary.hidden, 0);
  assert.equal(summary.expandable, true);
});

test("noteSummary ignores the move note", () => {
  assert.equal(noteSummary(describeSynthetic(moveNote)), undefined);
});
