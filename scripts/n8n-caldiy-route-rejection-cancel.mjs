#!/usr/bin/env node
/**
 * Route A-2's rejected-lead auto-cancel to the Cal system that holds the booking.
 *
 *   node scripts/n8n-caldiy-route-rejection-cancel.mjs                  # dry run
 *   node scripts/n8n-caldiy-route-rejection-cancel.mjs --apply
 *   node scripts/n8n-caldiy-route-rejection-cancel.mjs --revert --apply
 *
 * Context: ~/caldiy-rf-test/HANDOFF.md. Hosted Cal.com and self-hosted Cal.diy
 * (booking.rentingfreedom.com) both take bookings during the overlap. A-2 (Cron Poll
 * 3hGnl6mPnu2AMbZ1) cancels a rejected lead's future showing through
 * `Cal.com - Cancel Booking`, which only knows api.cal.com. A Cal.diy booking would fail
 * there (onError continues, the door-code backstop still withholds the code, but the
 * showing would stay booked).
 *
 * Change (CALDIY_REJECTION_CANCEL_ROUTE_MARKER):
 *   - Find Rejection Candidates also emits the booking's cal_event_type_id.
 *   - New IF `Booking On Hosted Cal.com?` between `Stamp Cancelled By Staff` and the cancel:
 *       true  (7+ digit id, or blank = old rows)  -> `Cal.com - Cancel Booking` (unchanged)
 *       false (1-6 digit Cal.diy id)              -> new `Cal.diy - Cancel Booking`
 *   - `Cal.diy - Cancel Booking` is a copy of the hosted node with the Cal.diy URL and the
 *     `Cal.diy API (booking.rentingfreedom.com)` credential (domain-restricted). Rejoins
 *     `Rejection Loop Back`.
 *
 * Branching is safe here: `Process Rejections` is batchSize 1, so exactly one branch runs
 * per iteration and the loop advances once. Both cancel nodes read `$('Rejected?').item`
 * (named, gotcha 19), so the IF in front changes nothing they read.
 *
 * Backup n8n/BEFORE-caldiy-route-rejection-cancel/.
 */

import { readFileSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash, randomUUID } from "crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim();
  if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const WF = "3hGnl6mPnu2AMbZ1";
const MARKER = "CALDIY_REJECTION_CANCEL_ROUTE_MARKER";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-caldiy-route-rejection-cancel");
const CRED = { id: "Wix6wewhKpBWYuuk", name: "Cal.diy API (booking.rentingfreedom.com)" };

const STAMP = "Stamp Cancelled By Staff";
const HOSTED = "Cal.com - Cancel Booking";
const IFN = "Booking On Hosted Cal.com?";
const SELF = "Cal.diy - Cancel Booking";
const LOOP = "Rejection Loop Back";
const CAND = "Find Rejection Candidates";

const CAND_FROM = "    booking_uid: String(r.booking_uid ?? '').trim(),\n";
const CAND_TO = CAND_FROM + `    cal_event_type_id: String(r.cal_event_type_id ?? '').trim(), // ${MARKER}\n`;
const IF_EXPR = "={{ !/^\\d{1,6}$/.test(String($('Rejected?').item.json.cal_event_type_id ?? '').trim()) }}";

const api = async (path, init) => {
  const r = await fetch(BASE + path, { ...init, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
};
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({
  name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))),
  staticData: w.staticData ?? null,
});
const hash = (o) => createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 12);
const edge = (node) => ({ main: [[{ node, type: "main", index: 0 }]] });

const wf = await api(`/workflows/${WF}`);
const byName = (n) => wf.nodes.find((x) => x.name === n);
const applied = Boolean(byName(SELF));
console.log(`${REVERT ? "REVERT" : "APPLY"} ${MARKER} on ${wf.name} — ${APPLY ? "LIVE" : "dry run"}; currently ${applied ? "APPLIED" : "not applied"}\n`);

const next = structuredClone(wf);
const N = (n) => next.nodes.find((x) => x.name === n);
const changed = new Set();

if (!REVERT) {
  if (applied) { console.log("Already applied. Nothing to do."); process.exit(0); }
  // Preconditions: the wiring and references this change relies on.
  const hosted = byName(HOSTED), stamp = byName(STAMP), cand = byName(CAND);
  const fail = [];
  if (!hosted || !stamp || !cand || !byName(LOOP) || !byName("Rejected?")) fail.push("an expected node is missing");
  if (JSON.stringify(wf.connections[STAMP]) !== JSON.stringify(edge(HOSTED))) fail.push(`${STAMP} no longer feeds only ${HOSTED}`);
  if (JSON.stringify(wf.connections[HOSTED]) !== JSON.stringify(edge(LOOP))) fail.push(`${HOSTED} no longer feeds only ${LOOP}`);
  if (!hosted?.parameters?.url?.startsWith("=https://api.cal.com/v2/bookings/{{ $('Rejected?').item.json.booking_uid }}")) fail.push(`${HOSTED} url is not the expected named-reference form`);
  if (/\$json|\$input/.test(JSON.stringify(hosted?.parameters ?? {}))) fail.push(`${HOSTED} reads its immediate input (gotcha 19)`);
  if ((cand?.parameters?.jsCode ?? "").split(CAND_FROM).length - 1 !== 1) fail.push(`${CAND}: booking_uid line not found exactly once`);
  if (fail.length) { console.log("REFUSING:\n - " + fail.join("\n - ")); process.exit(1); }

  N(CAND).parameters.jsCode = N(CAND).parameters.jsCode.replace(CAND_FROM, CAND_TO); changed.add(CAND);
  const ifTemplate = byName("Rejected?");
  next.nodes.push({
    ...structuredClone(ifTemplate),
    id: randomUUID(), name: IFN,
    position: [stamp.position[0] + 100, stamp.position[1] - 120],
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: "", typeValidation: "loose" },
        conditions: [{ leftValue: IF_EXPR, rightValue: true, operator: { type: "boolean", operation: "true" } }],
        combinator: "and",
      },
      options: {},
    },
  });
  const self = structuredClone(hosted);
  Object.assign(self, { id: randomUUID(), name: SELF, position: [hosted.position[0], hosted.position[1] - 160], credentials: { httpHeaderAuth: CRED } });
  self.parameters.url = hosted.parameters.url.replace("=https://api.cal.com/v2/", "=https://booking.rentingfreedom.com/api/v2/");
  next.nodes.push(self);
  next.connections[STAMP] = edge(IFN);
  next.connections[IFN] = { main: [[{ node: HOSTED, type: "main", index: 0 }], [{ node: SELF, type: "main", index: 0 }]] };
  next.connections[SELF] = edge(LOOP);
  console.log(`${CAND}: + cal_event_type_id`);
  console.log(`+ IF "${IFN}": ${IF_EXPR}`);
  console.log(`+ "${SELF}": ${self.parameters.url}  credential ${CRED.name}`);
  console.log(`wiring: ${STAMP} -> ${IFN} -> [true] ${HOSTED} | [false] ${SELF} -> ${LOOP}`);
} else {
  if (!applied) { console.log("Not applied. Nothing to revert."); process.exit(0); }
  next.nodes = next.nodes.filter((n) => n.name !== IFN && n.name !== SELF);
  delete next.connections[IFN]; delete next.connections[SELF];
  next.connections[STAMP] = edge(HOSTED);
  const c = N(CAND).parameters.jsCode;
  if (c.split(CAND_TO).length - 1 === 1) { N(CAND).parameters.jsCode = c.replace(CAND_TO, CAND_FROM); changed.add(CAND); }
  console.log(`remove "${IFN}" and "${SELF}"; ${STAMP} -> ${HOSTED} again; ${CAND} line removed`);
}

if (!APPLY) { console.log("\nDry run: nothing written."); process.exit(0); }

mkdirSync(BACKUP_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(resolve(BACKUP_DIR, `${WF}.${REVERT ? "pre-revert" : "pre-apply"}.${stamp}.json`), JSON.stringify(wf, null, 2));
const before = Object.fromEntries(wf.nodes.map((n) => [n.name, hash(n)]));
await api(`/workflows/${WF}`, { method: "PUT", body: JSON.stringify(putBody(next)) });
const after = await api(`/workflows/${WF}`);
const touched = new Set([...changed, IFN, SELF]);
const drift = after.nodes.filter((n) => !touched.has(n.name) && before[n.name] !== hash(n)).map((n) => n.name);
const ok = REVERT ? !after.nodes.some((n) => n.name === SELF || n.name === IFN) : Boolean(after.nodes.find((n) => n.name === SELF));
console.log(`\nPUT done. expected shape=${ok}, other nodes changed=${drift.length ? drift.join(",") : "none"}, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? "-"}`);
if (!ok || drift.length || after.active !== wf.active || after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) {
  console.log(`!! post-PUT check FAILED. Backup: ${BACKUP_DIR}`);
  process.exitCode = 1;
}
