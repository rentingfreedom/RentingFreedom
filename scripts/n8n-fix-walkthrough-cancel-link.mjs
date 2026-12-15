#!/usr/bin/env node
/**
 * WALKTHROUGH_CANCEL_LINK_MARKER (2026-12-15)
 *
 * The owner-facing walkthrough cancellation email (Cal Reminder - Immediate
 * Sends, `Build Cancellation Email`) told the invitee to "reschedule using the
 * property's Cal.com booking link". The hosted cal.com account was closed on
 * 2026-12-15; bookings live on booking.rentingfreedom.com. The email now links
 * the walkthrough booking page from Settings `cal_property_walkthrough_url`,
 * and drops the rebook sentence entirely if that key is empty.
 * Consult and showing cancellation copy is unchanged.
 *
 *   node scripts/n8n-fix-walkthrough-cancel-link.mjs                  # dry run
 *   node scripts/n8n-fix-walkthrough-cancel-link.mjs --apply
 *   node scripts/n8n-fix-walkthrough-cancel-link.mjs --revert --apply
 *
 * Backup: n8n/BEFORE-walkthrough-cancel-link/ (written once, never overwritten).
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
if (!KEY) { console.error("✗ N8N_API_KEY missing"); process.exit(1); }

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const BASE = "https://automation.rentingfreedom.com/api/v1";
const WF_ID = "5LwTZS4dw5qmInL2";
const NODE = "Build Cancellation Email";
const MARKER = "WALKTHROUGH_CANCEL_LINK_MARKER";

const OLD = "  message = `Hi ${b.attendeeName}, Your ${eventName} with ${b.hostName} at ${timeStr} on ${dateStr} has been canceled. You can reschedule using the property's Cal.com booking link if needed.`;";
const NEW = [
  "  // WALKTHROUGH_CANCEL_LINK_MARKER: hosted cal.com is closed; link the live booking page instead.",
  "  const rebookUrl = String(settings.cal_property_walkthrough_url ?? '').trim();",
  "  message = `Hi ${b.attendeeName}, Your ${eventName} with ${b.hostName} at ${timeStr} on ${dateStr} has been canceled.`",
  "    + (rebookUrl ? ` If you'd like to pick a new time, you can book one here: <a href=\"${rebookUrl}\">Schedule a Property Walk Through</a>` : '');",
].join("\n");

const ALLOWED_SETTINGS = new Set(["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"]);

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
if (!node?.parameters?.jsCode) { console.error(`✗ node "${NODE}" not found or has no jsCode`); process.exit(1); }
const code = node.parameters.jsCode;
// The patch reads `settings` built from Read Settings (Cancel); refuse if that moved.
if (!code.includes("$('Read Settings (Cancel)').all().forEach")) { console.error("✗ node no longer builds `settings` from Read Settings (Cancel) — refusing"); process.exit(1); }

const applied = code.includes(MARKER);
const hasOld = code.includes(OLD);
if (applied && hasOld) { console.error("✗ both old and new copy present — inconsistent, refusing"); process.exit(1); }
if (!applied && !hasOld) { console.error("✗ neither old nor new copy found — the node drifted, refusing to guess"); process.exit(1); }

const backupDir = resolve(__dirname, "../n8n/BEFORE-walkthrough-cancel-link");
const backupFile = `${backupDir}/${WF_ID}.json`;

if (REVERT) {
  if (!applied) { console.log("✓ already reverted — nothing to do"); process.exit(0); }
  if (!code.includes(NEW)) { console.error("✗ patched block was edited since apply — refusing to revert blind"); process.exit(1); }
  node.parameters.jsCode = code.replace(NEW, OLD);
  console.log("· revert: restoring the Cal.com sentence");
} else {
  if (applied) { console.log("✓ already applied — nothing to do"); process.exit(0); }
  if (APPLY && !existsSync(backupFile)) {
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(backupFile, JSON.stringify(wf, null, 2));
    console.log(`· backup written: ${backupFile}`);
  }
  node.parameters.jsCode = code.replace(OLD, NEW);
  console.log("· patch: walkthrough cancellation email links cal_property_walkthrough_url instead of mentioning Cal.com");
}

// Self-test the walkthrough branch with and without the Settings key.
function render(jsCode, url) {
  const items = [{ json: { key: "cal_property_walkthrough_url", value: url } }];
  const $ = (n) => n === "Parse Booking"
    ? { first: () => ({ json: { eventTypeId: 6, attendeeName: "Pat Owner", attendeeEmail: "o@example.com", hostName: "Emily", startTime: "2026-12-20T15:00:00Z", eventTypeTitle: "Property Walk Through" } }) }
    : { all: () => items };
  return new Function("$", jsCode)($)[0].json.message;
}
for (const url of ["https://booking.rentingfreedom.com/rentingfreedom/property-walk-through", ""]) {
  const m = render(node.parameters.jsCode, url);
  console.log(`  [url=${url ? "set" : "empty"}] ${m}`);
  if (!REVERT && /cal\.com/i.test(m.replace(/booking\.rentingfreedom\.com/g, ""))) { console.error("✗ rendered copy still mentions cal.com"); process.exit(1); }
}

if (!APPLY) { console.log("(dry run — not pushed)"); process.exit(0); }

const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
const put = await n8n(`/workflows/${WF_ID}`, {
  method: "PUT",
  body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
});
if (put.status >= 300) {
  console.error(`✗ PUT failed ${put.status}: ${JSON.stringify(put.body).slice(0, 500)} — re-fetch before assuming nothing changed (gotcha 22)`);
  process.exit(1);
}
const after = (await n8n(`/workflows/${WF_ID}`)).body;
const c2 = after.nodes.find((n) => n.name === NODE).parameters.jsCode;
const ok = REVERT ? c2.includes(OLD) && !c2.includes(MARKER) : c2.includes(NEW);
console.log(`${ok ? "✓" : "✗"} re-fetched; active=${after.active}; errorWorkflow=${after.settings?.errorWorkflow}`);
process.exit(ok ? 0 : 1);
