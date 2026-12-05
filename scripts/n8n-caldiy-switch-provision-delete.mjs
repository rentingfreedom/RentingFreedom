#!/usr/bin/env node
/**
 * Switch-day: property provisioning and deletion move to self-hosted Cal.diy.
 *
 *   node scripts/n8n-caldiy-switch-provision-delete.mjs                  # dry run
 *   node scripts/n8n-caldiy-switch-provision-delete.mjs --apply
 *   node scripts/n8n-caldiy-switch-provision-delete.mjs --revert --apply
 *
 * Run AFTER caldiy-switch-sheets.mjs --apply (Properties.cal_event_type_id then holds Cal.diy ids).
 * Context: ~/caldiy-rf-test/HANDOFF.md. Marker CALDIY_SWITCH_PROVISION_DELETE_MARKER.
 *
 * New Property -> Provision (TGGhSkTSZGYPrZo9):
 *   - `Cal.com - Get Event Types` and `Cal.com - Create Event Type` call booking.rentingfreedom.com
 *     with the Cal.diy credential (domain-restricted). Node names are kept (other scripts use them).
 *   - `Build Cal.com Body`: API base and the fallback cal_link point at Cal.diy. The template
 *     (102-braeford) exists on Cal.diy with the same slug. cal_link itself is computed by the
 *     Properties J2 formula, which the Sheets switch already repointed.
 *
 * Delete Property (W6PoSadMxnoHwxhG), kept ONE STRAIGHT PATH (no IF): deletes are by sheet row
 * index, highest first, and branching could reorder them and delete the wrong property's row.
 *   - `Prep Delete` builds cal_delete_url on Cal.diy for a Cal.diy id (1-6 digits) and
 *     hosted_delete_url from cal_event_type_id_hosted (or a still-hosted current id).
 *   - `Cal.com - Delete Event Type` (now Cal.diy) uses the Cal.diy credential. Fails the batch as
 *     before if it errors (unchanged behaviour).
 *   - NEW `Cal.com - Delete Hosted Event Type` right after it, hosted credential, onError continue:
 *     removes the old hosted event type so a deleted property can't still be booked on cal.com.
 *     Reads $('Prep Delete').item (named; its input is the previous HTTP response). An item with no
 *     hosted id gets a harmless failed call that is ignored.
 *   - Google Admin / Delete Row already read $('Prep Delete').item, so the insertion changes nothing
 *     they read, and order is preserved (each node processes all items in input order).
 *
 * Backup n8n/BEFORE-caldiy-switch-provision-delete/.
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
const M = "CALDIY_SWITCH_PROVISION_DELETE_MARKER";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-caldiy-switch-provision-delete");
const CALDIY_CRED = { id: "Wix6wewhKpBWYuuk", name: "Cal.diy API (booking.rentingfreedom.com)" };
const HOSTED_CRED = { id: "Uyhr5FNmPBQkGhp3", name: "Header Auth account" };
const PROV = "TGGhSkTSZGYPrZo9", DEL = "W6PoSadMxnoHwxhG";
const HOSTED_DEL = "Cal.com - Delete Hosted Event Type";

const api = async (path, init) => {
  const r = await fetch(BASE + path, { ...init, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
};
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({ name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))), staticData: w.staticData ?? null });
const hash = (o) => createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 12);
const count = (s, sub) => s.split(sub).length - 1;
const swap = (s, a, b, label) => {
  const [x, y] = REVERT ? [b, a] : [a, b];
  if (count(s, y) >= 1 && (count(s, x) === 0 || y.includes(x))) return { s, log: `already: ${label}` };
  if (count(s, x) !== 1) throw new Error(`${label}: expected exactly one ${JSON.stringify(x.slice(0, 70))}, found ${count(s, x)}. Refusing.`);
  return { s: s.replace(x, y), log: `${REVERT ? "revert" : "edit"}: ${label}` };
};

// ── text edits ───────────────────────────────────────────────────────────────
const PREP_FROM = "    cal_delete_url: calEventTypeId ? `https://api.cal.com/v2/event-types/${calEventTypeId}` : null,\n";
const PREP_TO = [
  `    // ${M}: Cal.diy ids are 1-6 digits; the old hosted id lives in cal_event_type_id_hosted.`,
  "    cal_delete_url: calEventTypeId ? (/^\\d{1,6}$/.test(calEventTypeId) ? `https://booking.rentingfreedom.com/api/v2/event-types/${calEventTypeId}` : `https://api.cal.com/v2/event-types/${calEventTypeId}`) : null,",
  "    hosted_delete_url: /^\\d{7,}$/.test(String(row.cal_event_type_id_hosted || '').trim()) ? `https://api.cal.com/v2/event-types/${String(row.cal_event_type_id_hosted).trim()}` : null,",
  "",
].join("\n");

const plan = [];
for (const wfId of [PROV, DEL]) {
  const wf = await api(`/workflows/${wfId}`);
  const next = structuredClone(wf);
  const N = (n) => next.nodes.find((x) => x.name === n);
  const logs = [];
  const touched = new Set();
  if (wfId === PROV) {
    for (const name of ["Cal.com - Get Event Types", "Cal.com - Create Event Type"]) {
      const n = N(name);
      const want = REVERT ? HOSTED_CRED.id : CALDIY_CRED.id;
      if (n.credentials?.httpHeaderAuth?.id !== want) { n.credentials = { httpHeaderAuth: REVERT ? HOSTED_CRED : CALDIY_CRED }; logs.push(`${name}: credential -> ${REVERT ? HOSTED_CRED.name : CALDIY_CRED.name}`); touched.add(name); }
    }
    let r = swap(N("Cal.com - Get Event Types").parameters.url, "https://api.cal.com/v2/event-types", "https://booking.rentingfreedom.com/api/v2/event-types?username=rentingfreedom", "Get Event Types url");
    N("Cal.com - Get Event Types").parameters.url = r.s; logs.push(r.log); touched.add("Cal.com - Get Event Types");
    let code = N("Build Cal.com Body").parameters.jsCode;
    for (const [a, b, l] of [
      ["const calLink = cleanText(row.cal_link, `cal.com/rentingfreedom/${slug}`);", `const calLink = cleanText(row.cal_link, \`booking.rentingfreedom.com/rentingfreedom/\${slug}\`); // ${M}`, "fallback cal_link"],
      ["url: existing ? `https://api.cal.com/v2/event-types/${existing.id}` : 'https://api.cal.com/v2/event-types',", "url: existing ? `https://booking.rentingfreedom.com/api/v2/event-types/${existing.id}` : 'https://booking.rentingfreedom.com/api/v2/event-types',", "create/patch url"],
    ]) { r = swap(code, a, b, l); code = r.s; logs.push(r.log); }
    N("Build Cal.com Body").parameters.jsCode = code; touched.add("Build Cal.com Body");
  } else {
    const r = swap(N("Prep Delete").parameters.jsCode, PREP_FROM, PREP_TO, "Prep Delete urls");
    N("Prep Delete").parameters.jsCode = r.s; logs.push(r.log); touched.add("Prep Delete");
    const del = N("Cal.com - Delete Event Type");
    const want = REVERT ? HOSTED_CRED.id : CALDIY_CRED.id;
    if (del.credentials?.httpHeaderAuth?.id !== want) { del.credentials = { httpHeaderAuth: REVERT ? HOSTED_CRED : CALDIY_CRED }; logs.push(`Cal.com - Delete Event Type: credential -> ${REVERT ? HOSTED_CRED.name : CALDIY_CRED.name}`); touched.add(del.name); }
    const has = Boolean(N(HOSTED_DEL));
    if (!REVERT && !has) {
      if (JSON.stringify(wf.connections["Cal.com - Delete Event Type"]) !== JSON.stringify({ main: [[{ node: "Google Admin - Delete Resource", type: "main", index: 0 }]] })) throw new Error("Delete chain wiring changed; refusing.");
      for (const n of ["Google Admin - Delete Resource", "Google Sheets - Delete Row"]) if (/\$json|\$input/.test(JSON.stringify(N(n).parameters))) throw new Error(`${n} reads its immediate input; inserting in front of it is unsafe (gotcha 19).`);
      const h = structuredClone(del);
      Object.assign(h, { id: randomUUID(), name: HOSTED_DEL, position: [del.position[0] + 110, del.position[1] + 140], credentials: { httpHeaderAuth: HOSTED_CRED }, onError: "continueRegularOutput" });
      h.parameters.url = "={{ $('Prep Delete').item.json.hosted_delete_url }}";
      next.nodes.push(h);
      next.connections["Cal.com - Delete Event Type"] = { main: [[{ node: HOSTED_DEL, type: "main", index: 0 }]] };
      next.connections[HOSTED_DEL] = { main: [[{ node: "Google Admin - Delete Resource", type: "main", index: 0 }]] };
      logs.push(`+ ${HOSTED_DEL} (hosted credential, onError continue) between Cal.com - Delete Event Type and Google Admin - Delete Resource`);
      touched.add(HOSTED_DEL);
    } else if (REVERT && has) {
      next.nodes = next.nodes.filter((n) => n.name !== HOSTED_DEL);
      delete next.connections[HOSTED_DEL];
      next.connections["Cal.com - Delete Event Type"] = { main: [[{ node: "Google Admin - Delete Resource", type: "main", index: 0 }]] };
      logs.push(`- ${HOSTED_DEL}`); touched.add(HOSTED_DEL);
    } else logs.push(`already: ${HOSTED_DEL} ${has ? "present" : "absent"}`);
  }
  const changed = hash(next.nodes) !== hash(wf.nodes) || hash(next.connections) !== hash(wf.connections);
  console.log(`${wfId} (${wf.name}) — ${changed ? "WILL CHANGE" : "no change"}\n   ${logs.join("\n   ")}`);
  plan.push({ wfId, wf, next, touched, changed });
}

if (!APPLY) { console.log("\nDry run: nothing written."); process.exit(0); }
mkdirSync(BACKUP_DIR, { recursive: true });
for (const { wfId, wf, next, touched, changed } of plan) {
  if (!changed) continue;
  writeFileSync(resolve(BACKUP_DIR, `${wfId}.${REVERT ? "pre-revert" : "pre-apply"}.${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify(wf, null, 2));
  const before = Object.fromEntries(wf.nodes.map((n) => [n.name, hash(n)]));
  await api(`/workflows/${wfId}`, { method: "PUT", body: JSON.stringify(putBody(next)) });
  const after = await api(`/workflows/${wfId}`);
  const drift = after.nodes.filter((n) => !touched.has(n.name) && before[n.name] !== hash(n)).map((n) => n.name);
  console.log(`${wfId}: PUT done. other nodes changed=${drift.length ? drift.join(",") : "none"}, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? "-"}`);
  if (drift.length || after.active !== wf.active || after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) { console.log("!! post-PUT check FAILED. Backup: " + BACKUP_DIR); process.exitCode = 1; }
}
