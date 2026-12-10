/**
 * Display helpers for automations (2.3.1+) and the schedules they replaced.
 *
 * Pure and free of the RPC module, because the panel that renders them is a
 * component and a component import drags `acquireVsCodeApi` into any test that
 * touches it. The panel describes what the daemon holds rather than authoring
 * anything, so it has to read two vocabularies: 2.3.1's discriminated trigger
 * (at/every/cron/event) and the schedule-era `when` bag (in/at/every/cron, with
 * no tag at all).
 */

/** Turn an epoch-ms stamp into a local reading, or nothing when there is none. */
export function whenTime(at: number | undefined): string {
  if (typeof at !== "number" || !Number.isFinite(at)) return "";
  return new Date(at).toLocaleString();
}

/**
 * Describe a trigger in one short line without inventing semantics.
 *
 * A shape this client has not seen falls back to raw JSON, which is honest about
 * what it understood: a confidently wrong description of when work will run is
 * worse than an ugly one.
 */
export function describeTrigger(trigger: unknown, tz?: string): string {
  const zone = tz ? ` (${tz})` : "";
  if (trigger && typeof trigger === "object") {
    const t = trigger as Record<string, unknown>;
    if (t.type === "at" && typeof t.at === "string") return `at ${t.at}${zone}`;
    if (t.type === "every" && typeof t.every === "string") return `every ${t.every}${zone}`;
    if (t.type === "cron" && typeof t.cron === "string") return `cron ${t.cron}${zone}`;
    if (t.type === "event") {
      const from = [t.server, t.event].filter((v) => typeof v === "string").join(" ");
      return from ? `on ${from}` : "on a server event";
    }
    // The schedule-era shapes carry no `type`: in/at/every/cron as bare keys.
    if (typeof t.in === "string") return `in ${t.in}${zone}`;
    if (typeof t.at === "string") return `at ${t.at}${zone}`;
    if (typeof t.every === "string") return `every ${t.every}${zone}`;
    if (typeof t.cron === "string") return `cron ${t.cron}${zone}`;
  }
  if (trigger === undefined) return `unknown${zone}`;
  try {
    return `${JSON.stringify(trigger)}${zone}`;
  } catch {
    return `unknown${zone}`;
  }
}
