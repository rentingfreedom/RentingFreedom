#!/usr/bin/env node
/**
 * The Sheets half of the switch from hosted Cal.com to self-hosted Cal.diy (booking.rentingfreedom.com).
 *
 *   CALDIY_API_KEY=$(ssh rf-vps 'cat /opt/caldiy/api-key.txt') node scripts/caldiy-switch-sheets.mjs            # dry run
 *   CALDIY_API_KEY=... node scripts/caldiy-switch-sheets.mjs --apply
 *   node scripts/caldiy-switch-sheets.mjs --revert --apply     # restores every cell from the backup
 *
 * After this, every NEW cal link the system sends points at Cal.diy. Context:
 * ~/caldiy-rf-test/HANDOFF.md. Run order on switch day: caldiy-migrate-event-types.mjs --apply
 * (sync properties added on hosted since) -> this -> n8n-caldiy-switch-provision-delete.mjs --apply.
 *
 * What it changes (CALDIY_SHEETS_SWITCH_MARKER):
 *   Properties  - new column cal_event_type_id_hosted = the old hosted id (every join in n8n and the
 *                 dashboard reads both columns, so hosted bookings keep resolving to their property);
 *               - cal_event_type_id = the Cal.diy id (matched by slug on Cal.diy, cross-checked);
 *               - J2's ARRAYFORMULA prefix "cal.com/rentingfreedom/" -> "booking.rentingfreedom.com/rentingfreedom/"
 *                 (cal_link is computed for every row by that one formula).
 *   Settings    - cal_consult_url, cal_property_walkthrough_url -> Cal.diy pages.
 *   Inquiries   - cal_link on rows NOT YET SENT (link_sent false / skipped_stage_gate), so the sweep
 *                 sends Cal.diy links. Sent rows keep the link they recorded (history); nudges still
 *                 in their 4-day window send the hosted link, which works while hosted is up.
 *
 * Refuses --apply if any property's slug disagrees with its Cal.diy event type, if a hosted id has
 * no Cal.diy match, or if the J2 formula is not the expected one. Backup:
 * n8n/BEFORE-caldiy-sheets-switch/backup.json (every old value; --revert depends on it).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim();
  if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const SID = "1wo_G5EVfT80lUd-2FFi_TVrCQuiXTPrpdVIG1Tr_iuw";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-caldiy-sheets-switch");
const BACKUP = resolve(BACKUP_DIR, "backup.json");
const OLD_PREFIX = "cal.com/rentingfreedom/";
const NEW_PREFIX = "booking.rentingfreedom.com/rentingfreedom/";
const HOSTED_COL = "cal_event_type_id_hosted";
const NEW_SETTINGS = {
  cal_consult_url: "https://booking.rentingfreedom.com/rentingfreedom/45-minute-initial-consult",
  cal_property_walkthrough_url: "https://booking.rentingfreedom.com/rentingfreedom/property-walk-through",
};

const { google } = createRequire(import.meta.url)(resolve(__dirname, "../node_modules/googleapis"));
const sheets = google.sheets({ version: "v4", auth: new google.auth.JWT({
  email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
}) });
const get = async (range, render = "FORMATTED_VALUE") =>
  (await sheets.spreadsheets.values.get({ spreadsheetId: SID, range, valueRenderOption: render })).data.values ?? [];
const colL = (n) => { let s = ""; n++; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
const isHostedId = (v) => /^\d{7,}$/.test(String(v ?? "").trim());
const norm = (v) => String(v ?? "").trim().toLowerCase();

async function writeCells(data) {
  for (let i = 0; i < data.length; i += 400) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SID, requestBody: { valueInputOption: "USER_ENTERED", data: data.slice(i, i + 400) } });
  }
}

// ── revert ────────────────────────────────────────────────────────────────────
if (REVERT) {
  if (!existsSync(BACKUP)) { console.log(`No backup at ${BACKUP}; refusing.`); process.exit(1); }
  const b = JSON.parse(readFileSync(BACKUP, "utf8"));
  const data = [
    ...b.cells.map((c) => ({ range: c.range, values: [[c.old]] })),
  ];
  console.log(`REVERT: ${data.length} cells from ${BACKUP} (taken ${b.takenAt})`);
  for (const c of b.cells.slice(0, 6)) console.log(`  ${c.range}: ${JSON.stringify(c.new).slice(0, 60)} -> ${JSON.stringify(c.old).slice(0, 60)}`);
  if (!APPLY) { console.log("Dry run: nothing written."); process.exit(0); }
  await writeCells(data);
  console.log("Reverted. (The cal_event_type_id_hosted column itself is left in place, emptied.)");
  process.exit(0);
}

// ── plan ──────────────────────────────────────────────────────────────────────
const CK = process.env.CALDIY_API_KEY;
if (!CK) { console.log("CALDIY_API_KEY not set (needed to match slugs on Cal.diy)."); process.exit(1); }
const etResp = await fetch("https://booking.rentingfreedom.com/api/v2/event-types?username=rentingfreedom", { headers: { Authorization: `Bearer ${CK}`, "cal-api-version": "2024-06-14" } });
const selfEts = (await etResp.json()).data ?? [];
const selfBySlug = new Map(selfEts.map((e) => [e.slug, e]));
const idMap = JSON.parse(readFileSync(resolve(__dirname, "../../../caldiy-rf-test/migration/id-map.json"), "utf8")).eventTypes;
console.log(`Cal.diy: ${selfEts.length} event types; id map: ${Object.keys(idMap).length} hosted ids\n`);

const problems = [];
const warnings = [];
const cells = []; // { range, old, new }

// Properties
const props = await get("Properties!A:ZZ");
const formulas = await get("Properties!A1:ZZ2", "FORMULA");
const ph = props[0].map((h) => String(h).trim());
const pi = (k) => ph.indexOf(k);
const [cKey, cId, cLink] = [pi("property_key"), pi("cal_event_type_id"), pi("cal_link")];
let cHosted = pi(HOSTED_COL);
const needColumn = cHosted === -1;
if (needColumn) cHosted = ph.length;
const J2 = `Properties!${colL(cLink)}2`;
const j2old = String(formulas[1]?.[cLink] ?? "");
if ((j2old.split(OLD_PREFIX).length - 1) !== 1 || !j2old.startsWith("=ARRAYFORMULA(")) problems.push(`${J2} is not the expected cal_link ARRAYFORMULA: ${j2old.slice(0, 120)}`);
else cells.push({ range: J2, old: j2old, new: j2old.replace(OLD_PREFIX, NEW_PREFIX) });

let switched = 0, already = 0, blank = 0;
const unmapped = [];
for (let r = 1; r < props.length; r++) {
  const row = props[r];
  const key = String(row[cKey] ?? "").trim();
  const id = String(row[cId] ?? "").trim();
  if (!key) continue;
  if (!id) { blank++; continue; }
  if (!isHostedId(id)) { already++; continue; }
  const m = idMap[id];
  const linkSlug = String(row[cLink] ?? "").replace(/^https?:\/\//, "").split("/").pop();
  const self = m ? selfBySlug.get(m.slug) : null;
  if (!m || !self) { unmapped.push(`${key} (hosted ${id})`); continue; }
  if (self.id !== m.selfId) problems.push(`${key}: id map says ${m.selfId} but Cal.diy slug ${m.slug} is ${self.id}`);
  if (linkSlug !== m.slug) {
    // A mismatch is only fatal if the link the formula builds does not load on Cal.diy (Cal's own
    // slug normalisation can still resolve it, e.g. a double hyphen from a double space).
    const page = await fetch(`https://booking.rentingfreedom.com/rentingfreedom/${linkSlug}`, { redirect: "follow" }).then((x) => x.status).catch(() => 0);
    if (page === 200) warnings.push(`${key}: link slug "${linkSlug}" != event slug "${m.slug}"; the link loads (200), but a booking arrives as "${m.slug}" and the Booking Handler won't match property_key "${key}" — same as on hosted today. Fix the address cell.`);
    else problems.push(`${key}: cal_link slug "${linkSlug}" != event type slug "${m.slug}" and that link returns ${page} on Cal.diy`);
  }
  const sheetRow = r + 1;
  cells.push({ range: `Properties!${colL(cId)}${sheetRow}`, old: id, new: String(self.id), key });
  cells.push({ range: `Properties!${colL(cHosted)}${sheetRow}`, old: needColumn ? "" : String(row[cHosted] ?? ""), new: id, key });
  switched++;
}
if (unmapped.length) problems.push(`hosted ids with no Cal.diy event type (run caldiy-migrate-event-types.mjs --apply first): ${unmapped.join(", ")}`);
console.log(`Properties: ${switched} to switch, ${already} already on Cal.diy ids, ${blank} without an event type, ${unmapped.length} unmapped`);
console.log(`  ${J2}: ${OLD_PREFIX} -> ${NEW_PREFIX}`);
console.log(`  ${needColumn ? `NEW column ${colL(cHosted)} "${HOSTED_COL}" (grid widened by 1)` : `column ${colL(cHosted)} "${HOSTED_COL}" exists`}`);

// Settings
const settings = await get("Settings!A:B");
for (let r = 1; r < settings.length; r++) {
  const k = String(settings[r][0] ?? "").trim();
  if (k in NEW_SETTINGS && settings[r][1] !== NEW_SETTINGS[k]) cells.push({ range: `Settings!B${r + 1}`, old: String(settings[r][1] ?? ""), new: NEW_SETTINGS[k], key: k });
}
for (const k of Object.keys(NEW_SETTINGS)) if (!settings.some((r) => String(r[0]).trim() === k)) problems.push(`Settings key ${k} not found`);
console.log(`Settings: ${cells.filter((c) => c.range.startsWith("Settings")).length} to change`);

// Inquiries
const inq = await get("Inquiries!A:Z");
const ih = inq[0].map((h) => String(h).trim());
const [iLink, iSent] = [ih.indexOf("cal_link"), ih.indexOf("link_sent")];
let inqN = 0;
for (let r = 1; r < inq.length; r++) {
  const sent = norm(inq[r][iSent]);
  if (sent !== "false" && sent !== "skipped_stage_gate") continue;
  const link = String(inq[r][iLink] ?? "");
  const m = link.match(/^(https?:\/\/)?cal\.com\/rentingfreedom\/(.*)$/);
  if (!m) continue;
  cells.push({ range: `Inquiries!${colL(iLink)}${r + 1}`, old: link, new: (m[1] ?? "") + NEW_PREFIX + m[2] });
  inqN++;
}
console.log(`Inquiries: ${inqN} unsent row(s) to repoint`);

const sample = cells.filter((c) => c.range.startsWith("Properties!" + colL(cId))).slice(0, 3);
for (const c of sample) console.log(`  e.g. ${c.key}: cal_event_type_id ${c.old} -> ${c.new}`);

if (warnings.length) console.log(`\nWARNINGS (${warnings.length}, not blocking):\n - ${warnings.join("\n - ")}`);
if (problems.length) {
  console.log(`\nPROBLEMS (${problems.length}) — --apply will refuse:\n - ${problems.join("\n - ")}`);
  if (APPLY) process.exit(1);
}
console.log(`\n${cells.length} cell(s) would change.`);
if (!APPLY) { console.log("Dry run: nothing written."); process.exit(0); }

// ── apply ─────────────────────────────────────────────────────────────────────
mkdirSync(BACKUP_DIR, { recursive: true });
if (existsSync(BACKUP)) { console.log(`A backup already exists at ${BACKUP}; refusing to overwrite it. Revert or move it first.`); process.exit(1); }
writeFileSync(BACKUP, JSON.stringify({ takenAt: new Date().toISOString(), addedColumn: needColumn, cells }, null, 2));
console.log(`backup written: ${BACKUP}`);

// Race guard: re-read Properties keys right before writing (a delete would shift rows).
const recheck = await get("Properties!A:ZZ");
for (const c of cells.filter((x) => x.range.startsWith("Properties!") && x.key)) {
  const r = Number(c.range.match(/\d+$/)[0]) - 1;
  if (String(recheck[r]?.[cKey] ?? "").trim() !== c.key) { console.log(`Properties changed under us at ${c.range} (${c.key}); refusing. Nothing written.`); process.exit(1); }
}
if (needColumn) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SID, fields: "sheets.properties" });
  const p = meta.data.sheets.find((s) => s.properties.title === "Properties").properties;
  if (p.gridProperties.columnCount <= cHosted) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SID, requestBody: { requests: [{ appendDimension: { sheetId: p.sheetId, dimension: "COLUMNS", length: cHosted + 1 - p.gridProperties.columnCount } }] } });
  }
  await writeCells([{ range: `Properties!${colL(cHosted)}1`, values: [[HOSTED_COL]] }]);
}
await writeCells(cells.map((c) => ({ range: c.range, values: [[c.new]] })));
console.log(`applied: ${cells.length} cell(s).`);
