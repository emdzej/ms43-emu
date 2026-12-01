// Copies wiki-derived JSON (pinout, SGBD jobs, fault codes) into assets/generated.
// Usage: MS43_WIKI=../ms43-wiki node scripts/build-assets.mjs
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const wiki = process.env.MS43_WIKI ?? "../ms43-wiki";
const out = "assets/generated/ms43";
mkdirSync(out, { recursive: true });
for (const f of ["pinout.json", "sgbd_jobs.json", "fault_codes.json", "dumps.json", "code_refs.json"]) {
  cpSync(join(wiki, "data", f), join(out, f));
}
console.log(`copied wiki data to ${out}`);
