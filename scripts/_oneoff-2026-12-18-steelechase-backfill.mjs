#!/usr/bin/env node
/**
 * Repair the Inquiries rows recorded `unmatched` for "1039 Steelechase Ln"
 * before ADDRESS_STEELECHASE_FOLD_MARKER (2026-12-18). Writes ONLY the Sheet;
 * sends nothing. Same shape as the 2026-12-15 Pointe backfill.
 *
 *   node scripts/_oneoff-2026-12-18-steelechase-backfill.mjs           # dry run
 *   node scripts/_oneoff-2026-12-18-steelechase-backfill.mjs --apply
 *
 * Per row (located by event_id, never by row number alone):
 *   match      property_key / cal_link / match_status = matched, copied from the
 *              Properties row. link_sent is left as it is, so a lead who later
 *              verifies gets the link from the sweep, and a skipped_stage_gate
 *              row keeps its normal recovery rules.
 *   duplicate  as above, plus link_sent = skipped_duplicate. Used when the same
 *              person already holds a sent row for this property (they were
 *              given the link by hand and booked) or a NEWER unsent row for it.
 *              The sweep does not dedupe within a run, so two unsent rows for one
 *              property would text the same link twice (the Kiyla case).
 * Plus one appended row for an applicant with no row for this property (the
 * APPLICATION_INQUIRY_ROW_MARKER row the unmatched application never created).
 *
 * Decided per lead from live data on 2026-12-18: nobody is verified AND unserved,
 * so no sweep replay is needed and nothing is sent by this repair.
 * Journal: n8n/BEFORE-2026-12-18-steelechase-backfill/journal.json
 */
import { createRequire } from "module";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split(/\r?\n/)) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim(); if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const APPLY = process.argv.includes("--apply");
const JOURNAL_DIR = resolve(__dirname, "../n8n/BEFORE-2026-12-18-steelechase-backfill");
const PROPERTY_KEY = "1039-steelchase-lane";
const ZILLOW_ADDR = "1039 Steelechase Ln";

// event_id -> action. Reasons recorded in the journal.
const PLAN = {
  "2615": ["match", "3207 Alexander Reiring: pending verification"],
  "2618": ["duplicate", "3213 Maida Maury: older of two unsent rows (2654 kept)"],
  "2654": ["match", "3213 Maida Maury: newest row (Cold + No Response Trash, gated anyway)"],
  "2622": ["duplicate", "3216 Evandro Da: already sent by hand and booked (manual-booking row)"],
  "2634": ["match", "3232 Haley Cummings: Trash, no phone; gated anyway"],
  "2650": ["match", "3249 Marcelina Novais De Oliveira: Cold; gated anyway"],
  "2676": ["match", "3269 Evelyn Matos (dup record): skipped_stage_gate kept"],
  "2719": ["match", "3290 Eddie Harris: skipped_stage_gate kept, pending verification"],
  "2723": ["duplicate", "3294 Latoya Gavins: older of two unsent rows (2743 kept)"],
  "2743": ["match", "3294 Latoya Gavins: newest row, pending verification"],
  "2724": ["duplicate", "3268 Evelyn Matos: already sent by hand and booked (manual-booking row)"],
  "2742": ["match", "3310 Ashlie Nicole Perez: pending verification"],
};
const APPEND = [
  { person_id: "3333", event_id: "application-1a28835e789d0469", inquired_at: "2026-12-18T08:13:39.353Z",
    source: "Zillow Rental Application", why: "3333 Ebony Davis: applied 12-18, pending verification, no Steelchase row" },
];

const { google } = require("googleapis");
const auth = new google.auth.JWT({
  email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});
const sheets = google.sheets({ version: "v4", auth });
const SID = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
const read = async (t) => {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SID, range: `'${t}'!A:ZZ` });
  const [h, ...rows] = r.data.values ?? [[]];
  return { h: h.map((x) => String(x).trim()), rows: rows.map((row, i) => ({ _row: i + 2, ...Object.fromEntries(h.map((k, j) => [String(k).trim(), row[j] ?? ""])) })) };
};
const col = (i) => { let s = ""; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const die = (m) => { console.error("✗ " + m); process.exit(1); };
const lc = (x) => String(x ?? "").trim().toLowerCase();

const prop = (await read("Properties")).rows.find((p) => p.property_key === PROPERTY_KEY);
if (!prop?.cal_link) die(`Properties row ${PROPERTY_KEY} missing or has no cal_link`);
if (lc(prop.status) !== "vacant") die(`${PROPERTY_KEY} is "${prop.status}", not vacant — refusing (the Cheyla Zinck guard)`);
console.log(`Property ${PROPERTY_KEY}: ${prop.cal_link}  status=${prop.status}`);

const inq = await read("Inquiries");
for (const k of ["property_key", "cal_link", "match_status", "link_sent", "event_id"]) if (!inq.h.includes(k)) die(`Inquiries has no ${k} column`);
const journal = { at: new Date().toISOString(), apply: APPLY, updates: [], appended: [] };
const data = [];
for (const [eid, [action, why]] of Object.entries(PLAN)) {
  const hits = inq.rows.filter((r) => String(r.event_id).trim() === eid);
  if (hits.length !== 1) die(`event ${eid}: expected 1 row, found ${hits.length}`);
  const r = hits[0];
  if (r.property_address !== ZILLOW_ADDR) die(`event ${eid}: address is "${r.property_address}"`);
  if (lc(r.match_status) === "matched") { console.log(`  = ${eid} row ${r._row} already matched — skip`); continue; }
  if (lc(r.link_sent) === "true") die(`event ${eid}: link_sent is TRUE on an unmatched row — unexpected`);
  const set = { property_key: PROPERTY_KEY, cal_link: prop.cal_link, match_status: "matched" };
  if (action === "duplicate") set.link_sent = "skipped_duplicate";
  for (const [k, v] of Object.entries(set)) data.push({ range: `'Inquiries'!${col(inq.h.indexOf(k))}${r._row}`, values: [[v]] });
  journal.updates.push({ row: r._row, event_id: eid, action, why, before: r, set });
  console.log(`  ${action === "duplicate" ? "D" : "M"} ${eid} row ${r._row} person ${r.person_id}  link_sent ${r.link_sent} -> ${set.link_sent ?? "(unchanged)"}  · ${why}`);
}
const appendRows = [];
for (const a of APPEND) {
  if (inq.rows.some((r) => String(r.event_id).trim() === a.event_id)) { console.log(`  = ${a.event_id} already present — skip`); continue; }
  if (inq.rows.some((r) => r.person_id === a.person_id && r.property_key === PROPERTY_KEY)) { console.log(`  = ${a.person_id} already has a ${PROPERTY_KEY} row — skip`); continue; }
  const row = { person_id: a.person_id, property_key: PROPERTY_KEY, cal_link: prop.cal_link, inquired_at: a.inquired_at, link_sent: "FALSE",
    source: a.source, event_id: a.event_id, property_address: ZILLOW_ADDR, match_status: "matched" };
  appendRows.push(inq.h.map((k) => row[k] ?? ""));
  journal.appended.push({ ...row, why: a.why });
  console.log(`  + append ${a.event_id} person ${a.person_id} · ${a.why}`);
}
if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply."); process.exit(0); }

mkdirSync(JOURNAL_DIR, { recursive: true });
const jp = `${JOURNAL_DIR}/journal.json`;
if (existsSync(jp)) die(`${jp} exists — refusing to overwrite the only record of the before-state`);
writeFileSync(jp, JSON.stringify(journal, null, 2));
console.log(`\n✓ journal ${jp}`);
if (data.length) {
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SID, requestBody: { valueInputOption: "RAW", data } });
  console.log(`✓ updated ${journal.updates.length} rows (${data.length} cells)`);
}
if (appendRows.length) {
  await sheets.spreadsheets.values.append({ spreadsheetId: SID, range: "'Inquiries'!A1", valueInputOption: "RAW", insertDataOption: "INSERT_ROWS", requestBody: { values: appendRows } });
  console.log(`✓ appended ${appendRows.length} row(s)`);
}
const after = (await read("Inquiries")).rows.filter((r) => r.property_address === ZILLOW_ADDR);
const left = after.filter((r) => lc(r.match_status) !== "matched");
console.log(`Re-read: ${after.length} Steelechase rows, ${left.length} still unmatched`);
if (left.length) process.exit(1);
