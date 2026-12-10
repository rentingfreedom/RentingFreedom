#!/usr/bin/env node
/**
 * APPLICATION_TAG_MARKER backfill (client decision 2026-12-09): tag every past
 * Zillow rental applicant "Application Received". Source: the Rental
 * Applications tab, which starts 2026-07-28 (when the Gmail flow went live) —
 * nothing earlier was ever recorded.
 *
 *   node scripts/_oneoff-2026-12-09-application-tag-backfill.mjs            # dry run (reads only)
 *   node scripts/_oneoff-2026-12-09-application-tag-backfill.mjs --apply    # paced writes
 *   node scripts/_oneoff-2026-12-09-application-tag-backfill.mjs --only <id> --apply
 *   node scripts/_oneoff-2026-12-09-application-tag-backfill.mjs --limit 1 --apply   # canary
 *
 * Per person: GET /people/{id}?fields=allFields (assert the returned id matches,
 * gotcha 17) -> skip if already tagged -> PUT {tags: current + tag} -> re-GET and
 * assert every original tag survived and the new one is present.
 *
 * EVERY tag write fires peopleUpdated -> one Identity Gate execution. So a
 * person is SKIPPED (and listed for a human) when that execution could do
 * something besides refresh a cache:
 *   would_ask_id    gated stage + phone + no Identity_Verifications row (by id or
 *                   phone last-10): the gate could send a FIRST verification SMS.
 *   would_alert     in the inquiry stage, no phone, and the watcher's stage cache
 *                   differs: the new-inquiry-lead alert would text staff.
 * Paced one write every 9 s (the 593-person lesson: pace, don't deactivate).
 * Journal: n8n/BEFORE-2026-12-09-application-tag-backfill/journal.json — the
 * tags each person had before, so any one can be restored by hand.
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
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const APPLY = process.argv.includes("--apply");
const oIdx = process.argv.indexOf("--only");
const ONLY = oIdx > -1 ? process.argv[oIdx + 1] : null;
const lIdx = process.argv.indexOf("--limit");
const LIMIT = lIdx > -1 ? Number(process.argv[lIdx + 1]) : Infinity;
const TAG = "Application Received";
const PACE_MS = 12000; // each write = one Identity Gate run (~4 Sheets reads on Project 2)
const GATED = ["tenant inquiry lead (do not contact)", "potential tenant with applications", "tenant still looking for rental", "tenants awaiting showing"];
const INQUIRY = "tenant inquiry lead (do not contact)";
const TRASH_TAGS = ["permanent trash", "no response trash", "denied credit"];

const FUB = "https://api.followupboss.com/v1";
const H = { Authorization: "Basic " + Buffer.from(process.env.FUB_API_KEY + ":").toString("base64"),
  "X-System": "RentingFreedom", "X-System-Key": "55e05a4d42e692a05db7be23f2178e04", "Content-Type": "application/json" };
const fub = async (path, opts = {}) => {
  const r = await fetch(FUB + path, { ...opts, headers: H });
  const txt = await r.text(); let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
};
const norm = (s) => String(s ?? "").trim().toLowerCase();
const last10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { google } = require("googleapis");
const sheets = google.sheets({ version: "v4", auth: new google.auth.GoogleAuth({
  credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n") },
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"] }) });
const SS = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
const tab = async (name) => {
  const v = (await sheets.spreadsheets.values.get({ spreadsheetId: SS, range: name })).data.values ?? [];
  const h = v[0] ?? []; return v.slice(1).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ""])));
};

const journalDir = resolve(__dirname, "../n8n/BEFORE-2026-12-09-application-tag-backfill");
const journalPath = resolve(journalDir, "journal.json");

async function main() {
  const apps = await tab("Rental Applications");
  const iv = await tab("Identity_Verifications");
  const ids = [...new Set(apps.map((a) => String(a.person_id ?? "").trim()).filter((x) => /^\d+$/.test(x)))];
  const targets = ONLY ? ids.filter((x) => x === ONLY) : ids;
  console.log(`Rental Applications rows=${apps.length}, distinct person ids=${ids.length}, targets=${targets.length}${APPLY ? "" : " (DRY RUN)"}`);
  const ivIds = new Set(iv.map((r) => String(r.lead_id ?? "").trim()));
  const ivPhones = new Set(iv.map((r) => last10(r.phone)).filter(Boolean));

  mkdirSync(journalDir, { recursive: true });
  const journal = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, "utf8")) : { tag: TAG, people: {} };
  const tally = {};
  const count = (k) => (tally[k] = (tally[k] ?? 0) + 1);
  const listed = [];
  let wrote = 0;

  for (const id of targets) {
    const g = await fub(`/people/${id}?fields=allFields`);
    if (g.status === 404) { count("not_found"); continue; }
    if (g.status >= 300 || Array.isArray(g.body?.people) || String(g.body?.id) !== id) { count("lookup_mismatch"); listed.push(`${id} lookup_mismatch ${g.status}`); continue; }
    const p = g.body;
    const tags = Array.isArray(p.tags) ? p.tags.map(String) : null;
    if (!tags) { count("tags_unreadable"); continue; }
    if (tags.some((t) => norm(t) === norm(TAG))) { count("already_tagged"); continue; }
    if (norm(p.firstName) === "test") { count("test_contact"); continue; }
    const stage = norm(p.stage);
    const phone = last10(p.phones?.[0]?.value);
    const trashTagged = tags.some((t) => TRASH_TAGS.includes(norm(t)));
    const hasIv = ivIds.has(id) || (phone && ivPhones.has(phone));
    if (GATED.includes(stage) && phone && !hasIv && !trashTagged) { count("skip_would_ask_id"); listed.push(`${id} ${p.firstName} ${p.lastName} — ${p.stage}: no ID row, a tag write could trigger a first verification SMS`); continue; }
    if (stage === INQUIRY && !phone && norm(p.customTrashGateLastStage) !== stage) { count("skip_would_alert"); listed.push(`${id} ${p.firstName} ${p.lastName} — inquiry stage, no phone, stale watcher cache: would fire a staff new-lead alert`); continue; }

    if (wrote >= LIMIT) { count("deferred_by_limit"); continue; }
    const next = [...tags, TAG];
    if (!APPLY) { count("would_tag"); continue; }
    if (!(id in journal.people)) { journal.people[id] = { before: tags, stage: p.stage }; writeFileSync(journalPath, JSON.stringify(journal, null, 2)); }
    const put = await fub(`/people/${id}`, { method: "PUT", body: JSON.stringify({ tags: next }) });
    if (put.status >= 300) { count("put_failed"); listed.push(`${id} PUT ${put.status} ${JSON.stringify(put.body).slice(0, 120)}`); await sleep(PACE_MS); continue; }
    const after = await fub(`/people/${id}?fields=allFields`);
    const got = (after.body?.tags ?? []).map(norm);
    const lost = tags.filter((t) => !got.includes(norm(t)));
    if (lost.length || !got.includes(norm(TAG))) { count("verify_failed"); listed.push(`${id} after-PUT tags ${JSON.stringify(after.body?.tags)} (lost ${JSON.stringify(lost)})`); }
    else count("tagged");
    journal.people[id].taggedAt = new Date().toISOString();
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    wrote++;
    console.log(`  ✓ ${id} ${p.firstName} ${p.lastName} (${p.stage}) tags=${JSON.stringify(after.body?.tags)}`);
    await sleep(PACE_MS);
  }
  console.log("\nTally:", JSON.stringify(tally));
  if (listed.length) { console.log("\nFor a human:"); for (const l of listed) console.log("  - " + l); }
  console.log(APPLY ? `\nWrote ${wrote}. Journal: ${journalPath}` : "\nDry run — nothing written.");
  if ((tally.verify_failed ?? 0) || (tally.put_failed ?? 0)) process.exitCode = 1;
}
main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
