#!/usr/bin/env node
/**
 * Prepare the Cal.com reminder workflows for the Properties id switch to self-hosted Cal.diy.
 *
 *   node scripts/n8n-caldiy-hosted-id-join-and-manage-link.mjs                 # dry run
 *   node scripts/n8n-caldiy-hosted-id-join-and-manage-link.mjs --apply
 *   node scripts/n8n-caldiy-hosted-id-join-and-manage-link.mjs --revert --apply
 *   node scripts/n8n-caldiy-hosted-id-join-and-manage-link.mjs --emit-js <dir>
 *
 * Context: ~/caldiy-rf-test/HANDOFF.md. During the overlap, hosted Cal.com and Cal.diy
 * (booking.rentingfreedom.com) both write Cal Bookings rows, each carrying its OWN event type id.
 *
 * 1. Event-type -> property joins (CALDIY_HOSTED_ID_JOIN_MARKER).
 *    Find Due Nudges, Find Newly Booked (5UvuzQwLjCB4D25A) and Find Due Notifications
 *    (3hGnl6mPnu2AMbZ1) map Properties.cal_event_type_id -> property_key. At the Sheets switch,
 *    cal_event_type_id becomes the Cal.diy id and the old hosted id moves to a NEW column,
 *    cal_event_type_id_hosted. Each join now indexes both, so bookings made on either system
 *    still resolve to their property. Until that column exists this is inert (the extra lookup
 *    finds nothing).
 *
 * 2. Reminder-email manage link (CALDIY_MANAGE_LINK_MARKER).
 *    Build Message hardcoded 'https://cal.com/booking/' + uid. For a Cal.diy booking that link
 *    404s. It now picks the site from the row's event type id: 1-6 digits = Cal.diy, anything
 *    else (7-digit hosted ids, or blank on old rows) = cal.com, so doubt keeps today's link.
 *    Find Due Notifications did not pass cal_event_type_id to Build Message, so it is added to
 *    the due item (additive; nothing reads it otherwise).
 *
 * Marker strings in the code; backup n8n/BEFORE-caldiy-hosted-id-join-and-manage-link/.
 */

import { readFileSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash } from "crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim();
  if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const EMIT_JS = (() => { const i = process.argv.indexOf("--emit-js"); return i === -1 ? null : process.argv[i + 1]; })();
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-caldiy-hosted-id-join-and-manage-link");
const J = "CALDIY_HOSTED_ID_JOIN_MARKER";
const M = "CALDIY_MANAGE_LINK_MARKER";

const nudgeJoinFrom = '  if (et && key) etypeToKey.set(et, key);\n}';
const nudgeJoinTo = [
  '  if (et && key) etypeToKey.set(et, key);',
  `  // ${J}: during the Cal.diy overlap the hosted Cal.com id lives in cal_event_type_id_hosted.`,
  '  const etHosted = String(p.cal_event_type_id_hosted ?? "").trim();',
  '  if (etHosted && key) etypeToKey.set(etHosted, key);',
  '}',
].join("\n");

const EDITS = {
  "5UvuzQwLjCB4D25A": {
    "Find Due Nudges": [{ from: nudgeJoinFrom, to: nudgeJoinTo }],
    "Find Newly Booked": [{ from: nudgeJoinFrom, to: nudgeJoinTo }],
  },
  "3hGnl6mPnu2AMbZ1": {
    "Find Due Notifications": [
      {
        from: "  if (et && key) etypeToKey.set(et, key);\n}",
        to: [
          "  if (et && key) etypeToKey.set(et, key);",
          `  // ${J}: during the Cal.diy overlap the hosted Cal.com id lives in cal_event_type_id_hosted.`,
          "  const etHosted = String(p.cal_event_type_id_hosted ?? '').trim();",
          "  if (etHosted && key) etypeToKey.set(etHosted, key);",
          "}",
        ].join("\n"),
      },
      {
        from: "      row_number: row.row_number, booking_uid: row.booking_uid, category,\n",
        to: `      row_number: row.row_number, booking_uid: row.booking_uid, category,\n      cal_event_type_id: row.cal_event_type_id, // ${M}: Build Message picks the manage-link site from it\n`,
      },
    ],
    "Build Message": [
      {
        from: "const bookingManageLink = 'https://cal.com/booking/' + d.booking_uid;",
        to: [
          `// ${M}: Cal.diy event type ids are small (1-6 digits); hosted Cal.com ids are 7 digits.`,
          "// Blank or unknown keeps the cal.com link, which is what every row had before.",
          "const manageEtId = String(d.cal_event_type_id ?? '').trim();",
          "const manageBase = /^\\d{1,6}$/.test(manageEtId) ? 'https://booking.rentingfreedom.com' : 'https://cal.com';",
          "const bookingManageLink = manageBase + '/booking/' + d.booking_uid;",
        ].join("\n"),
      },
    ],
  },
};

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
const count = (s, sub) => s.split(sub).length - 1;
const hash = (o) => createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 12);
const fileName = (node) => node.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + ".js";

function patch(code, name, edits) {
  let out = code; const log = [];
  for (const e of edits) {
    const [a, b] = REVERT ? [e.to, e.from] : [e.from, e.to];
    const nA = count(out, a), nB = count(out, b);
    // When the replacement CONTAINS the original (an edit that only adds lines), the original
    // still matches after applying, so "already applied" must be judged on the replacement.
    if (nB === 1 && (nA === 0 || b.includes(a))) { log.push(`already ${REVERT ? "reverted" : "applied"}: ${b.split("\n").pop().slice(0, 70)}`); continue; }
    if (nA !== 1) throw new Error(`${name}: expected exactly one occurrence of ${JSON.stringify(a.slice(0, 80))}, found ${nA}. Refusing.`);
    out = out.replace(a, b);
    log.push(`${REVERT ? "revert" : "edit"}: ${JSON.stringify(a.slice(0, 70))}`);
  }
  return { out, log };
}

console.log(`${REVERT ? "REVERT" : "APPLY"} ${J} + ${M} — ${APPLY ? "LIVE" : "dry run"}\n`);
const plan = [];
for (const [wfId, nodes] of Object.entries(EDITS)) {
  const wf = await api(`/workflows/${wfId}`);
  const changes = [];
  for (const [name, edits] of Object.entries(nodes)) {
    const node = wf.nodes.find((n) => n.name === name);
    if (!node?.parameters?.jsCode) throw new Error(`${wf.name}: node "${name}" not found or has no jsCode`);
    const { out, log } = patch(node.parameters.jsCode, name, edits);
    console.log(`${wfId} :: ${name}\n   ${log.join("\n   ")}`);
    if (EMIT_JS) { mkdirSync(EMIT_JS, { recursive: true }); writeFileSync(resolve(EMIT_JS, fileName(name)), out); }
    if (out !== node.parameters.jsCode) changes.push({ name, out });
  }
  plan.push({ wfId, wf, changes });
}
if (EMIT_JS) console.log(`\npatched jsCode written to ${EMIT_JS}`);

const total = plan.reduce((n, p) => n + p.changes.length, 0);
console.log(`\n${total} node(s) would change.`);
if (!APPLY || total === 0) {
  console.log(APPLY ? "Nothing to do." : "Dry run: nothing written.");
} else {
  mkdirSync(BACKUP_DIR, { recursive: true });
  for (const { wfId, wf, changes } of plan) {
    if (!changes.length) continue;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    writeFileSync(resolve(BACKUP_DIR, `${wfId}.${REVERT ? "pre-revert" : "pre-apply"}.${stamp}.json`), JSON.stringify(wf, null, 2));
    const before = Object.fromEntries(wf.nodes.map((n) => [n.name, hash(n)]));
    const changed = new Set(changes.map((c) => c.name));
    const next = structuredClone(wf);
    for (const c of changes) next.nodes.find((n) => n.name === c.name).parameters.jsCode = c.out;
    await api(`/workflows/${wfId}`, { method: "PUT", body: JSON.stringify(putBody(next)) });
    const after = await api(`/workflows/${wfId}`);
    const drift = after.nodes.filter((n) => !changed.has(n.name) && before[n.name] !== hash(n)).map((n) => n.name);
    const ok = changes.every((c) => after.nodes.find((n) => n.name === c.name).parameters.jsCode === c.out);
    console.log(`${wfId}: PUT done. patched nodes match=${ok}, other nodes changed=${drift.length ? drift.join(",") : "none"}, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? "-"}, connections unchanged=${hash(after.connections) === hash(wf.connections)}`);
    if (!ok || drift.length || after.active !== wf.active || after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) {
      console.log(`  !! post-PUT check FAILED for ${wfId}. Backup: ${BACKUP_DIR}`);
      process.exitCode = 1;
    }
  }
}
