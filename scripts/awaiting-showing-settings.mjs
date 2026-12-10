#!/usr/bin/env node
/**
 * AWAITING_SHOWING_STAGE_MARKER — Settings half of the "Tenants Awaiting Showing"
 * stage + "Application Received" tag (docs/scope-awaiting-showings-stage.md).
 *
 *   node scripts/awaiting-showing-settings.mjs                       # dry run, phase accept
 *   node scripts/awaiting-showing-settings.mjs --apply               # phase accept
 *   node scripts/awaiting-showing-settings.mjs --phase postvisit [--apply]
 *   node scripts/awaiting-showing-settings.mjs --revert --apply      # restore edited values
 *
 * Phase "accept" (rollout step 1, inert): appends the new stage to
 * `allowed_stages` and adds the new keys, all of which are off/empty or unread
 * until the workflow patches that read them are applied.
 *
 * Phase "postvisit" (after the tag backfill): widens `postvisit_followup_stages`
 * to the inquiry, awaiting and applications stages. From then on the
 * "Application Received" tag, not the stage, is what stops the post-visit
 * "apply here" follow-ups. Running it before the backfill would start texting
 * past applicants who sit in Potential Tenant with Applications.
 *
 * Phase "tag-on": sets `zillow_application_tag` to "Application Received" (only
 * if it is empty). From then on every new Zillow applicant is tagged.
 *
 * Phase "enable-moves": stage_moves_start_at = now (if empty) and
 * stage_moves_enabled = true. Go-forward only: the toured mover ignores showings
 * that ended before that moment. --revert restores both (enabled -> false).
 *
 * Edits only append a name to a list or add a missing key; never rewrites an
 * unrelated value. Backup of every touched row before the first write:
 * n8n/BEFORE-awaiting-showing-settings/settings-before.json (never overwritten).
 * --revert restores the two list values from it; added keys are left (inert).
 */
import { createRequire } from "module";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const pIdx = process.argv.indexOf("--phase");
const PHASE = pIdx > -1 ? process.argv[pIdx + 1] : "accept";
if (!["accept", "postvisit", "tag-on", "enable-moves"].includes(PHASE)) { console.error("--phase must be accept|postvisit"); process.exit(1); }

const { google } = require("googleapis");
const sheets = google.sheets({ version: "v4", auth: new google.auth.GoogleAuth({
  credentials: {
    client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  },
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
}) });
const SS = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;

export const AWAITING_STAGE = "Tenants Awaiting Showing";
export const TOURED_STAGE = "Potential Tenant with Applications";
export const INQUIRY_STAGE = "Tenant Inquiry Lead (Do Not Contact)";
export const APPLICATION_TAG = "Application Received";

const NEW_KEYS = [
  ["awaiting_showing_stage", AWAITING_STAGE,
   "AWAITING_STAGE_MOVE_MARKER. FUB stage a lead is moved into when they book a self-guided showing."],
  ["toured_stage", TOURED_STAGE,
   "AWAITING_STAGE_MOVE_MARKER. FUB stage a lead is moved into toured_move_delay_hours after their showing."],
  ["booked_move_from_stages", `${INQUIRY_STAGE},${TOURED_STAGE},Tenant Still Looking For Rental`,
   "AWAITING_STAGE_MOVE_MARKER. A booking moves the lead ONLY from one of these stages (never from Cold/trash/other)."],
  ["toured_move_delay_hours", "1",
   "AWAITING_STAGE_MOVE_MARKER. Hours after the showing's end time before the lead is moved to toured_stage."],
  ["stage_moves_enabled", "false",
   "AWAITING_STAGE_MOVE_MARKER. Kill switch for BOTH stage moves (booked + toured). 'true' to enable."],
  ["stage_moves_start_at", "",
   "AWAITING_STAGE_MOVE_MARKER. Bookings created before this ISO time are never moved. Set when enabling."],
  ["zillow_application_tag", "",
   "APPLICATION_TAG_MARKER. FUB tag added to every Zillow rental applicant. Empty = off."],
  ["postvisit_suppress_tags", APPLICATION_TAG,
   "APPLICATION_TAG_MARKER. Comma list of FUB tags that stop a showing's post-visit follow-ups (Cal Cron Poll)."],
];

const LIST_EDITS = {
  accept: [["allowed_stages", [AWAITING_STAGE]]],
  postvisit: [["postvisit_followup_stages", [AWAITING_STAGE, TOURED_STAGE]]],
};

const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-awaiting-showing-settings");
const BACKUP = resolve(BACKUP_DIR, "settings-before.json");
const norm = (s) => String(s ?? "").trim().toLowerCase();

async function main() {
  console.log(`AWAITING SHOWING SETTINGS — phase ${PHASE}${REVERT ? " REVERT" : ""}${APPLY ? "" : " (dry run)"}`);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: "Settings!A1:D" });
  const rows = res.data.values ?? [];
  const header = (rows[0] ?? []).map((h) => String(h).trim());
  const kc = header.indexOf("key"), vc = header.indexOf("value");
  if (kc === -1 || vc === -1) throw new Error("Settings has no key/value columns");
  const colA1 = String.fromCharCode(65 + vc);
  const byKey = new Map();
  rows.slice(1).forEach((r, i) => byKey.set(String(r[kc] ?? "").trim(), { row: i + 2, value: String(r[vc] ?? "") }));

  if (REVERT) {
    if (!existsSync(BACKUP)) throw new Error(`no backup at ${BACKUP}; refusing to revert`);
    const before = JSON.parse(readFileSync(BACKUP, "utf8"));
    for (const [k, v] of Object.entries(before.values)) {
      const cur = byKey.get(k);
      if (!cur) { console.log(`  ! ${k} missing now — skipped`); continue; }
      console.log(`  ${cur.value === v ? "·" : "~"} ${k}: ${JSON.stringify(cur.value)} -> ${JSON.stringify(v)}`);
      if (APPLY && cur.value !== v) {
        await sheets.spreadsheets.values.update({ spreadsheetId: SS, range: `Settings!${colA1}${cur.row}`,
          valueInputOption: "RAW", requestBody: { values: [[v]] } });
      }
    }
    console.log(APPLY ? "✓ reverted list values (added keys left in place, inert)" : "dry run");
    return;
  }

  const updates = [];
  if (PHASE === "tag-on") {
    const cur = byKey.get("zillow_application_tag");
    if (!cur) throw new Error("zillow_application_tag missing — run phase accept first");
    console.log(`  ${cur.value ? "·" : "~"} zillow_application_tag: ${JSON.stringify(cur.value)} -> ${JSON.stringify(cur.value || APPLICATION_TAG)}`);
    if (!cur.value) updates.push({ key: "zillow_application_tag", row: cur.row, before: cur.value, next: APPLICATION_TAG });
  }
  if (PHASE === "enable-moves") {
    const st = byKey.get("stage_moves_start_at"), en = byKey.get("stage_moves_enabled");
    if (!st || !en) throw new Error("stage move keys missing — run phase accept first");
    if (!st.value) updates.push({ key: "stage_moves_start_at", row: st.row, before: st.value, next: new Date().toISOString() });
    if (norm(en.value) !== "true") updates.push({ key: "stage_moves_enabled", row: en.row, before: en.value, next: "true" });
    for (const u of updates) console.log(`  ~ ${u.key}: ${JSON.stringify(u.before)} -> ${JSON.stringify(u.next)}`);
  }
  for (const [key, names] of (LIST_EDITS[PHASE] ?? [])) {
    const cur = byKey.get(key);
    if (!cur) throw new Error(`Settings key ${key} missing — refusing (expected to exist)`);
    const list = cur.value.split(",").map((s) => s.trim()).filter(Boolean);
    const missing = names.filter((n) => !list.some((x) => norm(x) === norm(n)));
    const next = [...list, ...missing].join(",");
    console.log(`  ${missing.length ? "~" : "·"} ${key}\n      before: ${cur.value}\n      after:  ${next}`);
    if (missing.length) updates.push({ key, row: cur.row, before: cur.value, next });
  }
  const toAdd = PHASE === "accept" ? NEW_KEYS.filter(([k]) => !byKey.has(k)) : [];
  for (const [k, v] of NEW_KEYS) if (PHASE === "accept") console.log(`  ${byKey.has(k) ? "· exists" : "+ ADD   "} ${k} = ${JSON.stringify(v)}`);

  if (!updates.length && !toAdd.length) { console.log("✓ nothing to do (idempotent)"); return; }
  if (!APPLY) { console.log(`dry run — ${updates.length} edit(s), ${toAdd.length} new key(s)`); return; }

  // Backup: keep the FIRST capture of each value (never overwrite older data).
  mkdirSync(BACKUP_DIR, { recursive: true });
  const prev = existsSync(BACKUP) ? JSON.parse(readFileSync(BACKUP, "utf8")) : { capturedAt: new Date().toISOString(), values: {} };
  for (const u of updates) if (!(u.key in prev.values)) prev.values[u.key] = u.before;
  writeFileSync(BACKUP, JSON.stringify(prev, null, 2));

  for (const u of updates) {
    await sheets.spreadsheets.values.update({ spreadsheetId: SS, range: `Settings!${colA1}${u.row}`,
      valueInputOption: "RAW", requestBody: { values: [[u.next]] } });
  }
  if (toAdd.length) {
    await sheets.spreadsheets.values.append({ spreadsheetId: SS, range: "Settings!A1", valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS", requestBody: { values: toAdd.map(([k, v, n]) => [k, v, n, ""]) } });
  }
  // Read back.
  const after = (await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: "Settings!A1:D" })).data.values ?? [];
  const got = new Map(after.slice(1).map((r) => [String(r[kc] ?? "").trim(), String(r[vc] ?? "")]));
  let bad = 0;
  for (const u of updates) if (got.get(u.key) !== u.next) { bad++; console.log(`  ✗ ${u.key} read back ${got.get(u.key)}`); }
  for (const [k] of toAdd) if (!got.has(k)) { bad++; console.log(`  ✗ ${k} not found after append`); }
  console.log(bad ? `✗ ${bad} read-back failure(s)` : `✓ applied and read back (${updates.length} edit(s), ${toAdd.length} key(s))`);
  if (bad) process.exitCode = 1;
}

main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
