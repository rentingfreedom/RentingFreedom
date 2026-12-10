#!/usr/bin/env node
/**
 * RESCHEDULE_CLEARS_WINDOW_STAMPS (2026-12-08) — Booking Handler gR6FWXMcc08ps8LT.
 *
 * Incident: Steven McPherson (FUB 3251), 108 Prospect Way. Booked 12:30 PM ET,
 * both code windows fired (10:30 + 11:30), then he rescheduled to 1:30 PM at
 * 11:47. `Update Showings Row (Reschedule)` reset status/access_code/
 * access_code_id/code_sent_at but NOT `code_sent_2h_at` / `code_sent_1h_at`
 * (ACCESS_CODE_TWO_WINDOW_MARKER added those columns and never taught the
 * reschedule branch about them). `Find Ready Showings` only fires a window
 * whose stamp is empty, so the immediate dispatch and every cron tick after
 * it returned hasReady:false and no code was sent for the new time.
 * Executions: 119346 (reschedule), 119348 (immediate dispatch, hasReady:false),
 * 119450 (Missed Access Code Sweep alert).
 *
 * Fix: map both stamps to "" in that node, same as the other code fields it
 * already blanks. Nothing else changes. The existing `Trigger Immediate
 * Dispatch` downstream then sends straight away for any window the new time
 * has already passed, and the cron owes the rest — the same rules as a new
 * booking.
 *
 * Gotcha 13: both columns are also added to `columns.schema`, or the Sheets
 * update node cannot resolve them.
 *
 *   node scripts/n8n-fix-reschedule-clear-window-stamps.mjs                   # dry run
 *   node scripts/n8n-fix-reschedule-clear-window-stamps.mjs --apply
 *   node scripts/n8n-fix-reschedule-clear-window-stamps.mjs --revert --apply
 *
 * Idempotent (checks current column values). Backup in
 * n8n/BEFORE-reschedule-clear-window-stamps/ (written once, never overwritten).
 * Verifier: scripts/two-window-access-codes-verify.mjs section G.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

const KEY = process.env.N8N_API_KEY;
if (!KEY) { console.error("✗ N8N_API_KEY missing from .env.local"); process.exit(1); }

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const BASE = "https://automation.rentingfreedom.com/api/v1";
const WF_ID = "gR6FWXMcc08ps8LT";
const NODE = "Update Showings Row (Reschedule)";
const STAMPS = ["code_sent_2h_at", "code_sent_1h_at"];
// Fields this node already blanks — if any stops being blanked, the node has
// drifted and the fix's reasoning ("treat the stamps like the other code
// fields") no longer holds.
const ALREADY_BLANKED = ["access_code", "access_code_id", "code_sent_at"];

const ALLOWED_SETTINGS = new Set([
  "executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone",
]);

async function n8n(path, opts = {}) {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const txt = await r.text();
  let body;
  try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
}

const got = await n8n(`/workflows/${WF_ID}`);
if (got.status !== 200) { console.error(`✗ fetch failed ${got.status}`); process.exit(1); }
const wf = got.body;
console.log(`· fetched "${wf.name}" active=${wf.active}`);

const node = wf.nodes.find((n) => n.name === NODE);
if (!node) { console.error(`✗ node "${NODE}" not found`); process.exit(1); }
const cols = node.parameters?.columns;
if (!cols?.value || !Array.isArray(cols.schema)) { console.error("✗ node has no columns.value/schema — refusing to guess"); process.exit(1); }
if (JSON.stringify(cols.matchingColumns) !== JSON.stringify(["booking_uid"])) {
  console.error(`✗ matchingColumns drifted (${JSON.stringify(cols.matchingColumns)}) — refusing to guess`); process.exit(1);
}
for (const f of ALREADY_BLANKED) {
  if (cols.value[f] !== "") { console.error(`✗ ${f} is no longer blanked by this node (${JSON.stringify(cols.value[f])}) — refusing to guess`); process.exit(1); }
}
if (cols.value.status !== "scheduled") { console.error(`✗ status is no longer reset to "scheduled" — refusing to guess`); process.exit(1); }

const present = STAMPS.filter((s) => s in cols.value);
const applied = present.length === STAMPS.length && STAMPS.every((s) => cols.value[s] === "");
console.log(`· current: ${STAMPS.map((s) => `${s}=${s in cols.value ? JSON.stringify(cols.value[s]) : "(unmapped)"}`).join(", ")}`);

if (present.length && !applied) {
  console.error("✗ stamps are partly mapped or mapped to a non-empty value — inconsistent state, refusing to guess"); process.exit(1);
}

const backupDir = resolve(__dirname, "../n8n/BEFORE-reschedule-clear-window-stamps");
const backupFile = `${backupDir}/${WF_ID}.json`;

if (REVERT) {
  if (!applied) { console.log("✓ already reverted — nothing to do"); process.exit(0); }
  for (const s of STAMPS) delete cols.value[s];
  cols.schema = cols.schema.filter((c) => !STAMPS.includes(c.id));
  console.log(`· revert: ${NODE} no longer touches ${STAMPS.join(" / ")}`);
} else {
  if (applied) { console.log("✓ already applied — nothing to do"); process.exit(0); }
  if (APPLY && !existsSync(backupFile)) {
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(backupFile, JSON.stringify(wf, null, 2));
    console.log(`· backup written: ${backupFile}`);
  }
  for (const s of STAMPS) {
    cols.value[s] = "";
    if (!cols.schema.some((c) => c.id === s)) {
      cols.schema.push({ id: s, displayName: s, required: false, defaultMatch: false, display: true, type: "string", canBeUsedToMatch: true });
    }
  }
  console.log(`· patch: ${NODE} now blanks ${STAMPS.join(" / ")} alongside access_code / access_code_id / code_sent_at`);
}

if (!APPLY) { console.log("(dry run — not pushed)"); process.exit(0); }

const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
const put = await n8n(`/workflows/${WF_ID}`, {
  method: "PUT",
  body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
});
if (put.status >= 300) {
  // Gotcha 22: a failed PUT may still have saved. Re-fetch before concluding anything.
  console.error(`✗ PUT failed ${put.status}: ${JSON.stringify(put.body).slice(0, 500)} — re-fetch before assuming nothing changed`);
  process.exit(1);
}

const after = (await n8n(`/workflows/${WF_ID}`)).body;
const v = after.nodes.find((n) => n.name === NODE).parameters.columns.value;
const okNow = REVERT ? STAMPS.every((s) => !(s in v)) : STAMPS.every((s) => v[s] === "");
console.log(`${okNow ? "✓" : "✗"} re-fetched: ${STAMPS.map((s) => `${s}=${s in v ? JSON.stringify(v[s]) : "(unmapped)"}`).join(", ")}; active=${after.active}; errorWorkflow=${after.settings?.errorWorkflow}`);
process.exit(okNow ? 0 : 1);
