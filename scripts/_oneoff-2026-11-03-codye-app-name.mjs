#!/usr/bin/env node
/**
 * ONE-OFF REPAIR — Codye Webb (FUB 3059), 2026-11-03.
 *
 *   node scripts/_oneoff-2026-11-03-codye-app-name.mjs            # dry run
 *   node scripts/_oneoff-2026-11-03-codye-app-name.mjs --apply
 *
 * Exec 80877 wrote the Rental Applications row for message 1a19e1f55fa04f36
 * with the mis-parsed applicant_name (ZILLOW_LOWERCASE_NAME_MARKER). This
 * rewrites that ONE cell to "Codye Webb". It refuses unless exactly one row
 * carries that message_id and its current value is the known garbled string,
 * or is already correct. Display only: nothing reads applicant_name to send.
 */

import { createRequire } from "module";
import { readFileSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split(/\r?\n/)) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const TAB = "Rental Applications";
const MESSAGE_ID = "1a19e1f55fa04f36";
const BAD = "Duke Ln Zillow Rentals Zillow Rentals Application received Hi Renting, Great news! codye webb";
const GOOD = "Codye Webb";
const JOURNAL_DIR = resolve(__dirname, "../n8n/BEFORE-2026-11-03-codye-app-name");

const { google } = require("googleapis");
const { GoogleAuth } = require("google-auth-library");
const sheets = google.sheets({ version: "v4", auth: new GoogleAuth({
  credentials: {
    client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  },
  scopes: ["https://www.googleapis.com/auth/spreadsheets"] }) });
const SS = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;

const colLetter = (n) => { let s = ""; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: `'${TAB}'!A:ZZ` })).data.values ?? [];
const H = rows[0] ?? [];
const idCol = H.indexOf("message_id"), nameCol = H.indexOf("applicant_name");
if (idCol < 0 || nameCol < 0) { console.error(`✗ header missing message_id/applicant_name: ${JSON.stringify(H)}`); process.exit(1); }
const hits = rows.map((r, i) => [i + 1, r]).filter(([, r]) => String(r[idCol] ?? "") === MESSAGE_ID);
if (hits.length !== 1) { console.error(`✗ expected 1 row with message_id ${MESSAGE_ID}, found ${hits.length}. Refusing.`); process.exit(1); }
const [rowNum, row] = hits[0];
const current = String(row[nameCol] ?? "");
const cell = `'${TAB}'!${colLetter(nameCol)}${rowNum}`;
console.log(`${cell}: ${JSON.stringify(current)}`);
if (current === GOOD) { console.log("· already correct — nothing to do."); process.exit(0); }
if (current !== BAD) { console.error("✗ current value is not the known garbled string. Refusing."); process.exit(1); }
console.log(`PLAN: ${cell} -> ${JSON.stringify(GOOD)}`);
if (!APPLY) { console.log("Dry run — re-run with --apply."); process.exit(0); }

mkdirSync(JOURNAL_DIR, { recursive: true });
writeFileSync(`${JOURNAL_DIR}/journal.json`, JSON.stringify({ written_at: new Date().toISOString(), cell, before: current, after: GOOD }, null, 2));
await sheets.spreadsheets.values.update({ spreadsheetId: SS, range: cell, valueInputOption: "RAW", requestBody: { values: [[GOOD]] } });
const after = (await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: cell })).data.values?.[0]?.[0];
console.log(after === GOOD ? `✓ ${cell} now ${JSON.stringify(after)}` : `✗ re-read shows ${JSON.stringify(after)}`);
