/* Passive event watcher: logs permission/question/form events to a file so we
 * can see whether an ask is raised and who answers it.
 * Run: node scripts/perm-watch.mjs <logfile> [seconds]
 */
import { appendFileSync } from "node:fs";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";

const out = process.argv[2] ?? "permwatch.log";
const seconds = Number(process.argv[3] ?? 25);

const endpoint = await Service.discover();
if (!endpoint) {
  console.log("no running service");
  process.exit(0);
}
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
const stamp = () => new Date().toISOString().slice(11, 23);
const log = (line) => appendFileSync(out, `${stamp()} ${line}\n`);
log(`watching ${endpoint.url} for ${seconds}s`);

(async () => {
  for await (const ev of client.event.subscribe()) {
    if (
      ev.type === "permission.asked" ||
      ev.type === "permission.replied" ||
      ev.type === "question.asked" ||
      ev.type === "question.replied" ||
      ev.type === "form.created"
    ) {
      log(`${ev.type} ${JSON.stringify(ev.data).slice(0, 300)}`);
    }
  }
})();

setTimeout(() => process.exit(0), seconds * 1000);
