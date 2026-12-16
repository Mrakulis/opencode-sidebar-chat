/* Read-only diagnostic for the "thinking window shows delta fragments" report.
 *
 * Runs ONE prompt against the live daemon and, on the same cadence the webview
 * refreshes (150ms), records what `message.list` reports for the streaming
 * assistant message alongside the reasoning text we accumulate from
 * `session.reasoning.delta`. It makes no replies and deletes nothing.
 *
 *   node scripts/reasoning-stream-probe.mjs
 *
 * What it answers:
 *   (a) is the reasoning part absent from the snapshot while it streams, or
 *   (b) is it present but not a prefix of our accumulation (so the webview's
 *       startsWith guard rejects the overlay and the snapshot fragment wins)?
 */
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";

const endpoint = await Service.discover();
if (!endpoint) {
  console.log("no running service");
  process.exit(0);
}
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
console.log(`target: ${endpoint.url}`);

const directory = process.cwd().replace(/^([a-z]):/, (_m, d) => `${d.toUpperCase()}:`);

// Prefer the model your own most recent session used (it is the one you see
// thinking with); fall back to a reasoning-looking model, then the default.
let model;
try {
  const sres = await client.session.list();
  const sessions = (Array.isArray(sres) ? sres : (sres?.data ?? []))
    .slice()
    .sort((a, b) =>
      String(b?.time?.updated ?? b?.time?.created ?? "").localeCompare(
        String(a?.time?.updated ?? a?.time?.created ?? ""),
      ),
    );
  for (const s of sessions.slice(0, 25)) {
    if (!s?.id) continue;
    const mres = await client.message.list({ sessionID: s.id });
    const list = Array.isArray(mres) ? mres : (mres?.data ?? []);
    const assistants = list.filter((m) => m?.type === "assistant" && m?.model?.id);
    const last = assistants[assistants.length - 1];
    // Only trust a session that actually completed a turn (skips errored ones,
    // including this probe's own throwaway sessions).
    const ok = last && typeof last.finish === "string" && last.finish !== "error";
    if (ok) {
      model = { id: last.model.id, providerID: last.model.providerID };
      console.log(
        `using the model from your newest successful session ${s.id}: ${model.providerID}/${model.id}`,
      );
      break;
    }
  }
} catch (e) {
  console.log(`recent-session model lookup failed (${e.message})`);
}
if (!model) {
  try {
    const res = await client.model.list();
    const rows = Array.isArray(res) ? res : (res?.data ?? []);
    const enabled = rows.filter((m) => m && m.enabled !== false);
    const reasons = enabled.filter(
      (m) =>
        m.reasoning === true ||
        m.capabilities?.reasoning === true ||
        /reason|thinking|o3-|o4-|deepseek-r|qwq/i.test(String(m.id ?? "")),
    );
    const pick = reasons[0] ?? enabled.find((m) => m.providerID === "opencode") ?? enabled[0];
    if (pick) model = { id: pick.id, providerID: pick.providerID };
    console.log(
      `models: ${enabled.length} enabled, ${reasons.length} look reasoning-capable; using ${model ? `${model.providerID}/${model.id}` : "(server default)"}`,
    );
  } catch (e) {
    console.log(`model.list failed (${e.message}) — using the server default`);
  }
}

const created = await client.session.create({
  location: { directory },
  ...(model ? { model } : {}),
});
if (!created?.id) {
  console.log("session create: NO ID — abort");
  process.exit(1);
}
console.log(`session: ${created.id}`);

// --- accumulate reasoning deltas from the event stream --------------------
let acc = "";
let deltas = 0;
let textDeltas = 0;
let startedSeen = false;
let firstDeltaAt = 0;
const types = new Map();
const sub = client.event.subscribe()[Symbol.asyncIterator]();
let stop = false;
let rawItems = 0;
let pumpError = "";
const pump = (async () => {
  try {
    while (!stop) {
      const { value, done } = await sub.next();
      if (done) {
        pumpError = "iterator done";
        break;
      }
      rawItems++;
      if (rawItems <= 3) console.log(`raw[${rawItems}] ${JSON.stringify(value).slice(0, 220)}`);
      const evt = value;
      const type = String(evt?.type ?? "");
      if (!type) continue;
      types.set(type, (types.get(type) ?? 0) + 1);
      const d = evt.data ?? {};
      if (d.sessionID && d.sessionID !== created.id) continue;
      if (type === "session.reasoning.started") startedSeen = true;
      if (type === "session.reasoning.delta") {
        const chunk =
          typeof d.delta === "string" ? d.delta : typeof d.text === "string" ? d.text : "";
        if (chunk) {
          deltas++;
          if (deltas <= 3)
            console.log(`reasoning.delta[${deltas}] ${JSON.stringify(d).slice(0, 200)}`);
          if (!firstDeltaAt) firstDeltaAt = Date.now();
          acc += chunk;
        }
      }
      if (type === "session.text.delta" && textDeltas < 3) {
        textDeltas++;
        console.log(`text.delta[${textDeltas}] ${JSON.stringify(d).slice(0, 200)}`);
      }
    }
  } catch (e) {
    pumpError = e instanceof Error ? e.message : String(e);
  }
})();

const reasoningOf = (msg) =>
  (msg?.content ?? [])
    .filter((p) => p?.type === "reasoning")
    .map((p) => p?.text ?? "")
    .join("");
const textOf = (msg) =>
  (msg?.content ?? [])
    .filter((p) => p?.type === "text")
    .map((p) => p?.text ?? "")
    .join("");

const t0 = Date.now();
console.log("prompting (reasoning-forcing)…");
try {
  await client.session.prompt({
    sessionID: created.id,
    text:
      "Think step by step at length before answering. Show all your intermediate reasoning, " +
      "then answer: how many distinct ways can 6 people be seated around a round table?",
  });
} catch (e) {
  console.log(`prompt failed: ${e.message}`);
}

const rows = [];
let firstPartAt = 0;
let sawAbsentWithDeltas = 0;
let sawPrefixBreak = 0;
let lastSnapshot = "";
let lastFinish = "";
let lastError = "";

const deadline = Date.now() + 90_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 150));
  let msgs;
  try {
    msgs = await client.message.list({ sessionID: created.id });
  } catch {
    continue;
  }
  const list = Array.isArray(msgs) ? msgs : (msgs?.data ?? []);
  const assistants = list.filter((m) => m?.type === "assistant");
  const last = assistants[assistants.length - 1];
  if (!last) continue;
  const snap = reasoningOf(last);
  const hasPart = (last.content ?? []).some((p) => p?.type === "reasoning");
  if (hasPart && !firstPartAt) firstPartAt = Date.now();
  const prefixOk = snap.length === 0 || acc.startsWith(snap);
  if (!hasPart && acc.length > 0 && deltas > 0) sawAbsentWithDeltas++;
  if (hasPart && !prefixOk) sawPrefixBreak++;
  rows.push({
    ms: Date.now() - t0,
    hasPart,
    snap: snap.length,
    acc: acc.length,
    prefixOk,
    text: textOf(last).length,
  });
  lastSnapshot = snap;
  lastFinish = last.finish ?? lastFinish;
  if (last.error) lastError = String(last.error?.message ?? last.error?.type ?? "error");
  // Stop once the turn is over and a final snapshot has been read.
  if (last.finish && rows.length > 3) break;
}
stop = true;
// A quiet provider can leave the pump blocked inside sub.next(); close the
// subscription and bound the wait so the report always prints.
const pumpSettled = await Promise.race([
  pump.then(() => true),
  new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
]);
if (!pumpSettled) {
  try {
    await sub.return?.();
  } catch {}
  await Promise.race([pump.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 500))]);
}

// --- report ---------------------------------------------------------------
console.log(`\nreasoning.started seen: ${startedSeen}`);
console.log(
  `reasoning deltas: ${deltas} (first at ${firstDeltaAt ? firstDeltaAt - t0 : "-"}ms), text deltas: ${textDeltas}`,
);
console.log(`accumulated reasoning: ${acc.length} chars`);
console.log(
  `first snapshot WITH a reasoning part: ${firstPartAt ? `${firstPartAt - t0}ms` : "never"}`,
);
console.log(`snapshots with deltas but NO reasoning part: ${sawAbsentWithDeltas}`);
console.log(`snapshots where snapshot text is NOT a prefix of the accumulation: ${sawPrefixBreak}`);
const topTypes = [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log(`event types seen: ${topTypes.map(([t, n]) => `${t}=${n}`).join(" ")}`);
console.log(`raw stream items: ${rawItems} (pump: ${pumpError || "ok"})`);
console.log(`last assistant finish=${lastFinish || "(none)"} error=${lastError || "(none)"}`);
console.log(`\n  t(ms)  hasPart  snapLen  accLen  prefixOk  textLen`);
for (const r of rows.slice(0, 40)) {
  console.log(
    `  ${String(r.ms).padStart(5)}  ${String(r.hasPart).padStart(7)}  ${String(r.snap).padStart(7)}  ${String(r.acc).padStart(6)}  ${String(r.prefixOk).padStart(8)}  ${String(r.text).padStart(7)}`,
  );
}
if (rows.length > 40) console.log(`  … ${rows.length - 40} more rows`);
console.log(
  `\nfinal snapshot reasoning (${lastSnapshot.length} chars): ${JSON.stringify(lastSnapshot.slice(0, 160))}`,
);

console.log("\nVERDICT");
if (deltas === 0) {
  console.log(
    "  no reasoning deltas arrived — this model/prompt produced none, so nothing can be concluded.",
  );
} else if (sawAbsentWithDeltas > 0 && firstPartAt > firstDeltaAt) {
  console.log("  (a) the snapshot lacks the reasoning part while deltas flow.");
  console.log(
    "      The webview merge can only grow a part the server already has, so the streamed",
  );
  console.log(
    "      reasoning is dropped and the next chunk recreates the part alone = fragments.",
  );
} else if (sawPrefixBreak > 0) {
  console.log("  (b) the part is present but its text is NOT a prefix of our accumulation, so the");
  console.log("      startsWith guard rejects the overlay and the snapshot fragment wins.");
} else {
  console.log(
    "  neither pattern observed — the snapshot tracked the accumulation. Re-check with more rows.",
  );
}
console.log("REASONING-PROBE DONE");
process.exit(0);
