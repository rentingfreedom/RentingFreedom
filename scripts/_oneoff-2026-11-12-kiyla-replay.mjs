#!/usr/bin/env node
/**
 * One-off repair — Kiyla Bolger, FUB person 3087.
 *
 *   node scripts/_oneoff-2026-11-12-kiyla-replay.mjs            # dry run
 *   node scripts/_oneoff-2026-11-12-kiyla-replay.mjs --apply    # REAL SMS + email
 *
 * WHAT HAPPENED
 * Justin restarted her ID verification 2026-11-12 20:19Z; she verified on
 * that session (vs_1Ub4TCBgJfPX83bqNtC1tZD9). The Result Handler flipped
 * Identity_Verifications row 933 to `verified`, then re-POSTed the row's
 * original_webhook_body — `{"restarted_by": …}`, no uri — to the sweep.
 * The sweep (exec 91710) died at `FUB - Get Person` ("Invalid URL:
 * &fields=allFields"). Her cal link for 154 Old Jackson Rd was never sent.
 * Root cause fixed by n8n-fix-restart-replay-body.mjs.
 *
 * THE REPAIR
 * 1. She holds TWO unsent Inquiries rows for the SAME property (events 2300
 *    on 11/06 and 2326 on 11/12). The sweep does not dedupe within a run, so
 *    replaying as-is sends the same link twice (and later doubles the booking
 *    nudges). Per Andrew 2026-11-12: the OLDER row (event 2300) is stamped
 *    `skipped_duplicate`, which is inert to the sweep and the nudges.
 * 2. POST {uri} to the sweep webhook — the Marchae pattern. The sweep re-applies
 *    every gate itself and marks the row sent; Confirm Still Unsent guards a
 *    double fire.
 *
 * Preconditions are re-checked LIVE and the script refuses if any fails.
 */

import { createRequire } from "module";
import { readFileSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split(/\r?\n/)) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const PERSON_ID = "3087";
const SESSION_ID = "vs_1Ub4TCBgJfPX83bqNtC1tZD9";
const PROPERTY_KEY = "154-old-jackson-rd";
const KEEP_EVENT = "2326";
const DUP_EVENT = "2300";
const SWEEP_HOOK = "https://automation.rentingfreedom.com/webhook/send-cal-link-after-verification";
const PAYLOAD = { uri: `https://api.followupboss.com/v1/people?id=${PERSON_ID}` };
const JOURNAL = resolve(__dirname, "../n8n/BEFORE-2026-11-12-kiyla-replay");
const SID = "1wo_G5EVfT80lUd-2FFi_TVrCQuiXTPrpdVIG1Tr_iuw";

const BS = String.fromCharCode(92);
const { google } = require("googleapis");
const { GoogleAuth } = require("google-auth-library");
const sheets = google.sheets({
  version: "v4",
  auth: new GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: process.env.GOOGLE_PRIVATE_KEY.split(BS + "n").join("\n"),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  }),
});
let headers = {};
const tab = async (name) => {
  const v = (await sheets.spreadsheets.values.get({ spreadsheetId: SID, range: name })).data.values || [];
  const h = v[0] || []; headers[name] = h;
  return v.slice(1).map((r, i) => { const o = { _row: i + 2 }; h.forEach((k, j) => (o[k] = r[j] ?? "")); return o; });
};
const colLetter = (i) => { let s = ""; i += 1; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const fub = async (p) => (await fetch("https://api.followupboss.com/v1" + p, {
  headers: {
    Authorization: "Basic " + Buffer.from(process.env.FUB_API_KEY + ":").toString("base64"),
    "X-System": "RentingFreedom", "X-System-Key": "55e05a4d42e692a05db7be23f2178e04",
  },
})).json();

const norm = (s) => String(s ?? "").trim().toLowerCase();
const fails = [];
const check = (ok, label, detail) => { console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? "  — " + detail : ""}`); if (!ok) fails.push(label); };

console.log("═".repeat(72));
console.log(`KIYLA BOLGER (3087) SWEEP REPLAY${APPLY ? "" : "  (dry run)"}`);
console.log("═".repeat(72));
console.log("\nPreconditions (all re-checked live)");

// 1. Her verification really completed on the restart session.
const iv = await tab("Identity_Verifications");
const ivRow = iv.find((r) => r.session_id === SESSION_ID);
check(!!ivRow && String(ivRow.lead_id) === PERSON_ID && norm(ivRow.status) === "verified",
  "restart session row is verified for 3087", ivRow ? `row ${ivRow._row} status=${ivRow.status}` : "NOT FOUND");

// 2. FUB identity (gotcha 17), phone, stage, tags.
const person = await fub(`/people/${PERSON_ID}?fields=allFields`);
check(String(person?.id) === PERSON_ID, "FUB returned person 3087", `${person?.firstName} ${person?.lastName}`);
const phone = person?.phones?.[0]?.value || "";
check(!!phone, "she has a phone on file", phone);
const settings = Object.fromEntries((await tab("Settings")).map((r) => [r.key, r.value]));
const allowed = String(settings.allowed_stages || "").split(",").map(norm).filter(Boolean);
check(allowed.length === 0 || allowed.includes(norm(person?.stage)), "stage inside allowed_stages", `stage=${person?.stage}`);
const TRASH = ["permanent trash", "no response trash", "denied credit"];
check(!(person?.tags || []).map(norm).some((t) => TRASH.includes(t)), "no trash tags", JSON.stringify(person?.tags || []));

// 3. Not suppressed.
const sup = await tab("Outreach_Suppression");
const supHit = sup.filter((r) => String(r.person_id) === PERSON_ID);
check(supHit.length === 0, "no Outreach_Suppression rows for her", supHit.map((r) => r.scope).join(",") || "none");

// 4. Exactly the two expected unsent rows, same property, deliverable.
const inq = await tab("Inquiries");
const mine = inq.filter((r) => String(r.person_id) === PERSON_ID);
const unsent = mine.filter((r) => norm(r.link_sent) === "false");
check(unsent.length === 2 && unsent.every((r) => r.property_key === PROPERTY_KEY),
  "exactly two unsent rows, both 154-old-jackson-rd", mine.map((r) => `row ${r._row} ev=${r.event_id} link_sent=${r.link_sent}`).join("; "));
const keep = unsent.find((r) => String(r.event_id) === KEEP_EVENT);
const dup = unsent.find((r) => String(r.event_id) === DUP_EVENT);
check(!!keep && norm(keep.match_status) === "matched" && !!keep.cal_link, `kept row (event ${KEEP_EVENT}) matched with a cal_link`, keep ? `row ${keep._row}` : "missing");
check(!!dup && dup.cal_link.split("?")[0] === keep?.cal_link.split("?")[0], `duplicate row (event ${DUP_EVENT}) is the same link`, dup ? `row ${dup._row}` : "missing");
check(mine.every((r) => norm(r.link_sent) !== "true"), "no row for her is already sent");

// 5. Nothing in Text Log for her (the sweep's own dedup source).
const tl = await tab("Text Log");
check(!tl.some((r) => String(r.person_id) === PERSON_ID), "no prior Text Log send");

// 6. Cheyla Zinck guard.
const p = (await tab("Properties")).find((x) => norm(x.property_key) === PROPERTY_KEY);
check(!!p && norm(p.active) === "true" && norm(p.status) === "vacant", `${PROPERTY_KEY} active and vacant`,
  p ? `active=${p.active} status=${p.status} override=${p.status_override || "-"}` : "NOT FOUND");

console.log(`\nWill: stamp row ${dup?._row} (event ${DUP_EVENT}) link_sent=skipped_duplicate, then POST ${JSON.stringify(PAYLOAD)} to the sweep.`);
console.log(`Expect ONE SMS + ONE email to ${person?.firstName} ${person?.lastName} ${phone}, for row ${keep?._row}.`);

if (fails.length) { console.error(`\n✗ ${fails.length} precondition(s) failed. Refusing.`); process.exit(1); }
if (!APPLY) { console.log("\nDry run — nothing written or sent. Re-run with --apply."); process.exit(0); }

mkdirSync(JOURNAL, { recursive: true });
writeFileSync(`${JOURNAL}/before.json`, JSON.stringify({
  captured_at: new Date().toISOString(), payload: PAYLOAD,
  identity_verification_row: ivRow, inquiries_rows: mine,
  fub_person: { id: person.id, firstName: person.firstName, lastName: person.lastName, stage: person.stage, tags: person.tags, phone },
}, null, 2));
console.log(`\n✓ before-state journalled to n8n/BEFORE-2026-11-12-kiyla-replay/before.json`);

// Stamp the duplicate. Re-read the exact cell's row first so a shifted sheet cannot hit a bystander.
const h = headers["Inquiries"];
const evCol = colLetter(h.indexOf("event_id"));
const lsCol = colLetter(h.indexOf("link_sent"));
const evNow = (await sheets.spreadsheets.values.get({ spreadsheetId: SID, range: `Inquiries!${evCol}${dup._row}` })).data.values?.[0]?.[0];
if (String(evNow) !== DUP_EVENT) { console.error(`✗ row ${dup._row} event_id is now ${evNow}, not ${DUP_EVENT}. Refusing.`); process.exit(1); }
await sheets.spreadsheets.values.update({
  spreadsheetId: SID, range: `Inquiries!${lsCol}${dup._row}`, valueInputOption: "RAW",
  requestBody: { values: [["skipped_duplicate"]] },
});
const lsNow = (await sheets.spreadsheets.values.get({ spreadsheetId: SID, range: `Inquiries!${lsCol}${dup._row}` })).data.values?.[0]?.[0];
console.log(`✓ row ${dup._row} link_sent -> ${lsNow}`);
if (lsNow !== "skipped_duplicate") { console.error("✗ stamp did not stick. Refusing to replay."); process.exit(1); }

const res = await fetch(SWEEP_HOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(PAYLOAD) });
console.log(`\nPOST ${SWEEP_HOOK} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
console.log(`\nVerify (~30s): node scripts/n8n-last-execution.mjs UbO0l29GtILMm1sP`);
console.log(`Expect: one Send SMS item to ${phone}, Inquiries row ${keep._row} link_sent=TRUE.`);
console.log(`Revert the stamp (only): set Inquiries!${lsCol}${dup._row} back to FALSE.`);
