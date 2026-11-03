#!/usr/bin/env node
/**
 * ONE-OFF REPAIR — Codye Webb (FUB person 3059), 2026-11-03.
 *
 *   node scripts/_oneoff-2026-11-03-codye-woodvine-row.mjs            # dry run
 *   node scripts/_oneoff-2026-11-03-codye-woodvine-row.mjs --apply
 *
 * He applied via Zillow for TWO properties on 2026-11-02, typing his name all
 * lower case ("codye webb"). The capital-only name regexes
 * (ZILLOW_LOWERCASE_NAME_MARKER fixes them):
 *   - 103 Duke Ln (exec 80877): parsed, but as firstName "Duke". The person,
 *     the Inquiries row and the review task WERE created.
 *   - 107 Woodvine Way (exec 80866): parse failed -> alert only. NO Inquiries
 *     row, so when he verifies the sweep delivers the Duke Ln link only.
 *
 * This appends the Woodvine row exactly as the fixed workflow would have:
 * event_id `application-<message_id>` (so the workflow's own dedup recognises
 * it), source "Zillow Rental Application", link_sent FALSE.
 *
 * If he has ALREADY verified, the sweep has already run and will not run again
 * on its own, so the script also re-POSTs the sweep webhook (the Marchae repair
 * pattern). If he is still pending, nothing is fired: his successful
 * verification replays the sweep, which then serves both rows.
 *
 * Preconditions (refuses on any failure): person exists, not trash-tagged,
 * in a gated stage; 107 Woodvine Way provisioned and vacant (the Cheyla Zinck
 * guard); no existing row for this person+property or this event_id.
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
const PERSON = "3059";
const ADDRESS = "107 Woodvine Way";
const MESSAGE_ID = "1a19e129b0e15889"; // exec 80866's Gmail message
const EVENT_ID = `application-${MESSAGE_ID}`;
const JOURNAL_DIR = resolve(__dirname, "../n8n/BEFORE-2026-11-03-codye-woodvine-row");

const GATED_STAGES = ["tenant inquiry lead (do not contact)", "potential tenant with applications", "tenant still looking for rental"];
const TRASH_TAGS = ["permanent trash", "no response trash", "denied credit"];
const norm = (x) => String(x ?? "").trim().toLowerCase();

const { google } = require("googleapis");
const { GoogleAuth } = require("google-auth-library");
const sheets = google.sheets({ version: "v4", auth: new GoogleAuth({
  credentials: {
    client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  },
  scopes: ["https://www.googleapis.com/auth/spreadsheets"] }) });
const SS = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const readTab = async (name) => {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: `${name}!A:ZZ` });
  const rows = r.data.values ?? []; const H = rows[0] ?? [];
  return { H, recs: rows.slice(1).map((row, i) => { const o = { _row: i + 2 }; H.forEach((h, j) => (o[h] = row[j] ?? "")); return o; }) };
};
const fub = (p) => fetch("https://api.followupboss.com/v1" + p, { headers: {
  Authorization: "Basic " + Buffer.from(process.env.FUB_API_KEY + ":").toString("base64"),
  "X-System": "RentingFreedom", "X-System-Key": "55e05a4d42e692a05db7be23f2178e04" } }).then((r) => r.json());

console.log("═".repeat(72));
console.log(`CODYE WEBB — 107 WOODVINE WAY INQUIRIES ROW${APPLY ? "" : "  (dry run)"}`);
console.log("═".repeat(72));

// ── Precondition 1: the person ──────────────────────────────────────────
const person = await fub(`/people/${PERSON}?fields=allFields`);
if (String(person.id) !== PERSON) { console.error(`✗ FUB returned id ${person.id}, not ${PERSON} (gotcha 17). Refusing.`); process.exit(1); }
const phone = person.phones?.[0]?.normalized || person.phones?.[0]?.value || "";
const email = person.emails?.[0]?.value ?? "";
const tags = (person.tags ?? []).map(norm);
console.log(`\nFUB ${PERSON}: ${person.name}  stage=${JSON.stringify(person.stage)}  phone=${phone}  email=${email}  tags=${JSON.stringify(person.tags ?? [])}`);
if (!GATED_STAGES.includes(norm(person.stage))) { console.error(`✗ stage ${JSON.stringify(person.stage)} is not a gated tenant stage. Refusing.`); process.exit(1); }
const hitTag = tags.find((t) => TRASH_TAGS.includes(t));
if (hitTag) { console.error(`✗ carries trash tag ${JSON.stringify(hitTag)}. Refusing.`); process.exit(1); }

// ── Precondition 2: the property is marketable ──────────────────────────
const { recs: props } = await readTab("Properties");
const prop = props.find((p) => norm(p.property_key) === "107-woodvine-way") || props.find((p) => norm(p.street_address) === norm(ADDRESS));
if (!prop?.cal_link) { console.error(`✗ ${ADDRESS} not found in Properties or has no cal_link. Refusing.`); process.exit(1); }
const status = norm(prop.status_override || prop.status);
console.log(`Properties row ${prop._row}: key=${prop.property_key} status=${JSON.stringify(status)} cal_link=${prop.cal_link}`);
if (status && status !== "vacant") { console.error(`✗ ${ADDRESS} is ${JSON.stringify(status)}, not vacant — do not invite a showing. Refusing.`); process.exit(1); }

// ── Precondition 3: nothing already covers it ───────────────────────────
const { H: inqH, recs: inq } = await readTab("Inquiries");
const mine = inq.filter((r) => String(r.person_id) === PERSON);
console.log(`\nExisting Inquiries rows for ${PERSON}:`);
for (const r of mine) console.log(`  row ${r._row}: ${r.property_key} link_sent=${r.link_sent} event_id=${r.event_id}`);
const dup = inq.find((r) => String(r.event_id) === EVENT_ID || (String(r.person_id) === PERSON && norm(r.property_key) === norm(prop.property_key)));
if (dup) { console.log(`\n· A row already covers this (row ${dup._row}) — nothing to do.`); process.exit(0); }

// ── Verification state decides whether the sweep must be re-fired ───────
const { recs: iv } = await readTab("Identity_Verifications");
const ivRows = iv.filter((r) => String(r.lead_id) === PERSON);
for (const r of ivRows) console.log(`IV row ${r._row}: status=${r.status} sent_at=${r.sent_at} source=${r.source ?? ""}`);
const verified = ivRows.some((r) => norm(r.status) === "verified");
console.log(`verified: ${verified}`);

const rowObj = {
  person_id: PERSON,
  property_key: prop.property_key,
  cal_link: prop.cal_link,
  inquired_at: new Date().toISOString(),
  link_sent: "FALSE",
  link_sent_at: "",
  source: "Zillow Rental Application",
  event_id: EVENT_ID,
  property_address: ADDRESS,
  match_status: "matched",
  phone: phone,
  email: email,
  alert_sent: "",
};
const rowArr = inqH.map((h) => rowObj[h] ?? "");

console.log("\nPLAN");
console.log(`  ✎ APPEND Inquiries row: ${JSON.stringify(rowObj)}`);
console.log(verified
  ? `  ✎ re-POST the sweep for ${PERSON} — he is already verified, so this sends the Woodvine link (SMS + email) NOW`
  : "  · he is not verified yet — no webhook; his verification will replay the sweep and serve both rows");

if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply."); process.exit(0); }

mkdirSync(JOURNAL_DIR, { recursive: true });
writeFileSync(`${JOURNAL_DIR}/journal.json`, JSON.stringify({
  written_at: new Date().toISOString(),
  person: { id: PERSON, name: person.name, stage: person.stage, phone, email },
  property: { address: ADDRESS, key: prop.property_key, row: prop._row, status },
  verified, appended: rowObj,
}, null, 2));

await sheets.spreadsheets.values.append({
  spreadsheetId: SS, range: "Inquiries!A:ZZ",
  valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
  requestBody: { values: [rowArr] },
});
console.log("\n✓ appended Inquiries row");

await sleep(1500); // gotcha 15: verify the append landed
const { recs: inq2 } = await readTab("Inquiries");
const landed = inq2.find((r) => String(r.event_id) === EVENT_ID);
if (!landed) { console.error("✗ append did NOT land. Re-run."); process.exit(1); }
console.log(`✓ verified at Inquiries row ${landed._row}`);

if (verified) {
  const resp = await fetch("https://automation.rentingfreedom.com/webhook/send-cal-link-after-verification", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uri: `https://api.followupboss.com/v1/people?id=${PERSON}` }),
  });
  console.log(`✓ sweep webhook fired -> HTTP ${resp.status}. Check: node scripts/n8n-last-execution.mjs UbO0l29GtILMm1sP`);
}
