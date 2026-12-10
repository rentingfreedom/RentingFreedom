#!/usr/bin/env node
/**
 * One-off, 2026-12-09: correct three Populife lock ids.
 *
 * The ids entered for Lockbox 15/16/17 (260500765 / 260500777 / 260500791) are
 * not Populife lock ids — Populife answers `code 920 LockId is invalid`, which
 * is why every 108 Prospect Way showing since 11/20 got a blank code
 * (BLANK_CODE_GUARD_MARKER). The account's own GET /api/lock/list shows the
 * same boxes, by alias AND serial, under these ids:
 *
 *   Lockbox 15  PPL_KB_fa2d33  332-bradley-bend-dr           260500765 -> 36202392
 *   Lockbox 16  PPL_KB_3279c8  108-prospect-way              260500777 -> 36910914
 *   Lockbox 17  PPL_KB_48369d  477-foxbank-plantation-blvd   260500791 -> 37327840
 *
 * Writes: Lockboxes.lock_id and Properties.populife_lock_id, one cell each.
 * Showings rows are NOT touched: no future row carries an old id (checked
 * live), and past rows are the record of what was actually used.
 *
 * Every write is preceded by a check that the cell still holds the old id and
 * that the row is the expected lockbox/property; anything unexpected refuses.
 *
 *   node scripts/_oneoff-2026-12-09-lockbox-id-fix.mjs            # dry run
 *   node scripts/_oneoff-2026-12-09-lockbox-id-fix.mjs --apply
 *   node scripts/_oneoff-2026-12-09-lockbox-id-fix.mjs --revert --apply
 *
 * Journal: n8n/BEFORE-2026-12-09-lockbox-id-fix/journal.json
 */

import { createRequire } from "module";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}
const { google } = require("googleapis");

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const SHEET = "1wo_G5EVfT80lUd-2FFi_TVrCQuiXTPrpdVIG1Tr_iuw";

const FIXES = [
  { lockbox: "Lockbox 15", serial: "PPL_KB_fa2d33", property: "332-bradley-bend-dr", oldId: "260500765", newId: "36202392" },
  { lockbox: "Lockbox 16", serial: "PPL_KB_3279c8", property: "108-prospect-way", oldId: "260500777", newId: "36910914" },
  { lockbox: "Lockbox 17", serial: "PPL_KB_48369d", property: "477-foxbank-plantation-blvd", oldId: "260500791", newId: "37327840" },
];

const auth = new google.auth.JWT({
  email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});
const sheets = google.sheets({ version: "v4", auth });

const colLetter = (n) => { let s = ""; n++; while (n) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
async function read(tab) {
  const v = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET, range: tab })).data.values;
  return { header: v[0], rows: v.slice(1) };
}

const lb = await read("Lockboxes");
const pr = await read("Properties");
const L = (h, name) => { const i = h.indexOf(name); if (i < 0) throw new Error(`column ${name} missing`); return i; };
const lbId = L(lb.header, "lock_id"), lbName = L(lb.header, "lock_name"), lbSerial = L(lb.header, "serial_number"), lbProp = L(lb.header, "assigned_property_key");
const prId = L(pr.header, "populife_lock_id"), prKey = L(pr.header, "property_key");

const from = (f) => (REVERT ? f.newId : f.oldId);
const to = (f) => (REVERT ? f.oldId : f.newId);
const writes = [];
let refuse = false;

for (const f of FIXES) {
  // Lockboxes: exactly one row for this serial, named and assigned as expected.
  const lbRows = lb.rows.map((r, i) => ({ r, i })).filter(({ r }) => r[lbSerial] === f.serial);
  if (lbRows.length !== 1) { console.error(`✗ ${f.serial}: ${lbRows.length} Lockboxes rows`); refuse = true; continue; }
  const { r: lr, i: li } = lbRows[0];
  if (lr[lbName] !== f.lockbox || lr[lbProp] !== f.property) { console.error(`✗ ${f.serial}: row is ${lr[lbName]} / ${lr[lbProp]}, expected ${f.lockbox} / ${f.property}`); refuse = true; continue; }
  // Properties: exactly one row for this key.
  const pRows = pr.rows.map((r, i) => ({ r, i })).filter(({ r }) => r[prKey] === f.property);
  if (pRows.length !== 1) { console.error(`✗ ${f.property}: ${pRows.length} Properties rows`); refuse = true; continue; }
  const { r: prow, i: pi } = pRows[0];

  for (const [tab, cur, rowIdx, col] of [["Lockboxes", lr[lbId], li, lbId], ["Properties", prow[prId], pi, prId]]) {
    const range = `${tab}!${colLetter(col)}${rowIdx + 2}`;
    if (String(cur ?? "").trim() === to(f)) { console.log(`  ✓ ${range} (${f.property}) already ${to(f)}`); continue; }
    if (String(cur ?? "").trim() !== from(f)) { console.error(`✗ ${range} (${f.property}) holds ${JSON.stringify(cur)}, expected ${from(f)} — refusing`); refuse = true; continue; }
    writes.push({ range, property: f.property, before: cur, after: to(f) });
    console.log(`  · ${range} (${f.property}) ${cur} -> ${to(f)}`);
  }
}

if (refuse) { console.error("✗ preconditions failed — nothing written"); process.exit(1); }
if (!writes.length) { console.log("✓ nothing to do"); process.exit(0); }
if (!APPLY) { console.log("(dry run — not written)"); process.exit(0); }

const dir = resolve(__dirname, "../n8n/BEFORE-2026-12-09-lockbox-id-fix");
mkdirSync(dir, { recursive: true });
const jf = `${dir}/journal.json`;
const journal = existsSync(jf) ? JSON.parse(readFileSync(jf, "utf8")) : [];
journal.push({ at: new Date().toISOString(), mode: REVERT ? "revert" : "apply", writes });
writeFileSync(jf, JSON.stringify(journal, null, 2));

// USER_ENTERED, matching how the neighbouring ids were entered (by hand / the
// dashboard), so the new cells have the same type as every working lock id.
await sheets.spreadsheets.values.batchUpdate({
  spreadsheetId: SHEET,
  requestBody: { valueInputOption: "USER_ENTERED", data: writes.map((w) => ({ range: w.range, values: [[w.after]] })) },
});

// Read back.
let ok = true;
for (const w of writes) {
  const v = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET, range: w.range })).data.values?.[0]?.[0];
  const good = String(v ?? "").trim() === w.after;
  ok &&= good;
  console.log(`${good ? "  ✓" : "  ✗"} read back ${w.range} = ${v}`);
}
process.exit(ok ? 0 : 1);
