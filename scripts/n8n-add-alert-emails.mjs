#!/usr/bin/env node
/**
 * ALERT_EMAIL_MARKER — email every staff-alert SMS to andrew@compoundconsulting.ai
 * too, with the detail an SMS cannot hold, for the scheduled Claude triage task.
 *
 *   node scripts/n8n-add-alert-emails.mjs                  # dry run
 *   node scripts/n8n-add-alert-emails.mjs --apply
 *   node scripts/n8n-add-alert-emails.mjs --update-code [--apply]   # resync build-node code only
 *   node scripts/n8n-add-alert-emails.mjs --revert [--apply]
 *   node scripts/n8n-add-alert-emails.mjs --emit-js <dir>  # the four build nodes, for the verifier
 *
 * The fifth source — the error workflow — is in its own builder
 * (n8n-create-error-workflow.mjs --update-code), because that builder owns the
 * whole node set and refuses nodes it does not define.
 *
 * Shape, identical in every workflow:
 *
 *   <SMS build node> ─┬─> <existing Twilio send>            (untouched)
 *                     └─> <Build X Email> -> <Send X Email>  (NEW, terminal)
 *
 * · PARALLEL, never in front of anything (gotcha 19). No existing node's input
 *   changes, and no existing jsCode is edited: the new build nodes read the SMS
 *   build node's output plus named references to nodes that already ran.
 * · Both new nodes carry onError: continueRegularOutput, and the build body is
 *   wrapped in try/catch returning [], so a Gmail outage or a bug here can only
 *   cost the email — never the SMS, never the execution.
 * · No new Sheets read anywhere, so nothing is added to the quota bucket.
 * · Cal Cron Poll: the failure path is INSIDE a SplitInBatches loop and the
 *   existing branch ends at Loop Back. The email branch is terminal (rejoining
 *   Loop Back would advance the batch twice and skip a step), and is placed
 *   ABOVE Mark Step Failed on the canvas because executionOrder v1 runs sibling
 *   branches top to bottom: the email then goes before the loop moves on,
 *   instead of after the whole remaining loop.
 *
 * Backup: n8n/BEFORE-alert-emails/<id>.json (pre-change, first apply only).
 * Revert removes exactly the two nodes and the one edge per workflow.
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { wrapEmailBuild, gmailNode } from "./alert-email-helper.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const UPDATE = process.argv.includes("--update-code");
const EMIT_IDX = process.argv.indexOf("--emit-js");
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const ALLOWED_SETTINGS = new Set(["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"]);
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-alert-emails");

// Strip values nobody should be emailed: the door code itself and the reconfirm
// token. Presence is kept as a boolean, which is what triage needs.
const SCRUB_JS = `
const rfScrub = (row) => {
  const out = {};
  for (const [k, v] of Object.entries(row ?? {})) {
    if (k === 'access_code' || k === 'reconfirm_token') out[k + '_present'] = String(v ?? '').trim() !== '';
    else out[k] = v;
  }
  return out;
};`;

// ───────────────────────── 1. Missed Access Code Sweep ─────────────────────
const MISSED_BODY = `
${SCRUB_JS}
const items = $input.all().map((i) => i.json);
const first = items[0];
if (!first || !Array.isArray(first.findings) || first.findings.length === 0) return [];
const recipients = items.map((i) => i.phone).filter(Boolean);

const low = (v) => String(v ?? '').trim();
const byUid = (rows) => { const m = new Map(); for (const r of rows) { const u = low(r.booking_uid); if (u) m.set(u, r); } return m; };
const bookings = byUid($('Read Cal Bookings').all().map((i) => i.json));
const showings = byUid($('Read Showings').all().map((i) => i.json));

const WHY = {
  no_showings_row: 'NO Showings row: the Booking Handler never recorded this showing, so no code will ever be sent.',
  no_code_sent: 'The showing has passed and no code was sent.',
  no_phone: 'The Showings row has NO PHONE: a code is minted but can never be texted.',
};

// One email PER FINDING, so each can be triaged and labelled on its own.
return first.findings.map((f) => {
  const b = bookings.get(f.uid) ?? {};
  const s = showings.get(f.uid) ?? null;
  const fubId = low(b.fub_person_id);
  const lines = [
    'Finding: ' + f.kind + '  [' + f.window + ']',
    WHY[f.kind] ?? ('Showings status: ' + f.showings_status),
    '',
    'Showing: ' + rfFmtET(f.start_time) + '  (' + f.start_time + ')',
    'Property: ' + f.property,
    'Booking uid: ' + f.uid,
    'Invitee as booked: ' + (low(b.invitee_name) || f.who) + ' | ' + (low(b.invitee_email) || '(no email)') +
      ' | ' + (low(b.invitee_phone) || '(no phone)'),
    'FUB person id: ' + (fubId || 'NONE - booked via a plain link (no metadata)'),
    'Cal Bookings created_at: ' + (low(b.created_at) ? rfFmtET(b.created_at) + ' (' + low(b.created_at) + ')' : '(unknown)'),
    'Showings row: ' + (s ? 'status=' + low(s.status) + ' lock=' + (low(s.populife_lock_id) || '(none)') +
      ' phone=' + (low(s.person_phone) || '(none)') + ' code_sent_at=' + (low(s.code_sent_at) || '(none)') : '(none)'),
  ];
  return rfAlertEmail({
    type: 'missed_code',
    key: f.kind + ' ' + f.uid,
    summary: f.property + ' ' + rfFmtET(f.start_time),
    lines,
    smsText: first.message, smsRecipients: recipients,
    data: { finding: f, fub_person_id: fubId || null, booked_via_plain_link: !fubId,
            cal_booking: rfScrub(b), showing: s ? rfScrub(s) : null,
            findings_in_this_tick: first.findings.length },
  });
});
`;

// ───────────────────────── 2. Booking Handler — no lockbox ─────────────────
const LOCKBOX_BODY = `
${SCRUB_JS}
const items = $input.all().map((i) => i.json);
if (!items.length) return [];
const r = $('Build Showing Row').first().json;
const lines = [
  'A self-guided showing was booked on a property with NO LOCKBOX. The row is parked',
  '(status blocked_no_lockbox) and NO door code will be sent until a lockbox is assigned.',
  '',
  'Showing: ' + rfFmtET(r.showing_time) + '  (' + r.showing_time + ')',
  'Property: ' + (r.property_address || '') + '  [' + (r.property_key || '') + ']',
  'Booking uid: ' + r.booking_uid,
  'Lead: ' + (r.person_name || '(unknown)') + ' | ' + (r.person_email || '(no email)') + ' | ' + (r.person_phone || '(no phone)'),
  'FUB person id: ' + (r.personId || r.person_id || 'NONE - booked via a plain link (no metadata)'),
];
return [rfAlertEmail({
  type: 'no_lockbox',
  key: String(r.booking_uid || 'unknown'),
  summary: (r.property_address || r.property_key || '') + ' ' + rfFmtET(r.showing_time),
  lines,
  smsText: items[0].message, smsRecipients: items.map((i) => i.phone).filter(Boolean),
  data: { showing: rfScrub(r) },
})];
`;

// ───────────────────────── 3. Identity Gate — Sheets unavailable ───────────
const SHEETS_BODY = `
const a = $input.first()?.json;
if (!a) return [];
const person = $items('FUB - Get Person')[0]?.json?.people?.[0] || {};
const guard = $('Check Guards').first().json || {};
let retry = {};
try { retry = $('Retry Decision').first().json || {}; } catch (e) { retry = {}; }
const lines = [
  'Google Sheets stayed unavailable through every automatic retry while the Identity Gate',
  'was processing this lead. They did NOT get the ID verification SMS and no row was written.',
  '',
  'Lead: ' + a.person_name + '  (FUB #' + a.person_id + ')',
  'Stage: ' + (person.stage || '(unknown)') + '  | tags: ' + ((person.tags || []).join(', ') || '(none)'),
  'Phone on file: ' + ((person.phones && person.phones[0]) ? 'yes' : 'no'),
  'Guard reason: ' + (guard.reason || a.reason) + '  | attempts: ' + (retry.attempts_made ?? '?'),
];
return [rfAlertEmail({
  type: 'sheets_unavailable',
  key: 'person ' + a.person_id,
  summary: a.person_name,
  lines,
  smsText: a.message, smsRecipients: [a.alert_phone].filter(Boolean),
  data: { person_id: a.person_id, person_name: a.person_name, stage: person.stage ?? null,
          tags: person.tags ?? [], has_phone: !!(person.phones && person.phones[0]),
          guard_reason: guard.reason ?? a.reason, retry_decision: retry },
})];
`;

// ───────────────────────── 4. Cal Cron Poll — reminder send failure ────────
const CALFAIL_BODY = `
return $input.all().map((i) => i.json).map((d) => rfAlertEmail({
  type: 'cal_send_failure',
  key: String(d.step_key || 'unknown') + ' ' + String(d.booking_uid || 'unknown'),
  summary: (d.invitee_name || '') + ' ' + (d.property_address || ''),
  lines: [
    'A Cal.com reminder/follow-up step FAILED to send and is now marked "failed" (it will not retry).',
    '',
    'Step: ' + d.step_key + '  channel=' + d.channel + '  recipient=' + (d.recipient || 'invitee'),
    'Sent to: ' + (d.to || '(empty)'),
    'Booking uid: ' + d.booking_uid + '  category=' + (d.event_category || '?'),
    'Invitee: ' + (d.invitee_name || '(unknown)') + '  | property: ' + (d.property_address || '(none)'),
    'Error: ' + d.errorMessage,
    'SMS alert phone (cal_send_failure_alert_phone): ' + (d.alertPhone || '(EMPTY - no SMS was sent for this)'),
  ],
  smsText: d.alertPhone ? d.alertMessage : null,
  smsRecipients: [d.alertPhone].filter(Boolean),
  data: d,
}));
`;

export const TARGETS = [
  {
    wfId: "PKdaOsoHatbuRTfZ", label: "Missed Access Code Sweep",
    anchor: "Find Missed Codes", sms: "Send Missed Code Alert",
    build: "Build Missed Code Email", send: "Send Missed Code Email",
    body: MISSED_BODY, tag: "missed-code", dy: 200,
    // the named references the build node relies on — must exist upstream
    refs: ["Read Cal Bookings", "Read Showings"],
  },
  {
    wfId: "gR6FWXMcc08ps8LT", label: "Booking Handler (no lockbox)",
    anchor: "Build Lockbox Alert", sms: "Send Lockbox Alert",
    build: "Build Lockbox Email", send: "Send Lockbox Email",
    body: LOCKBOX_BODY, tag: "lockbox", dy: 200,
    refs: ["Build Showing Row"],
  },
  {
    wfId: "L13GUyrWbjSJwn8p", label: "Identity Gate (sheets unavailable)",
    anchor: "Build Sheets-Unavailable Alert", sms: "Send Sheets-Unavailable Alert",
    build: "Build Sheets-Unavailable Email", send: "Send Sheets-Unavailable Email",
    body: SHEETS_BODY, tag: "sheets-unavailable", dy: 200,
    refs: ["FUB - Get Person", "Check Guards", "Retry Decision"],
  },
  {
    wfId: "3hGnl6mPnu2AMbZ1", label: "Cal Cron Poll (send failure)",
    anchor: "Build Send-Failure Record", sms: "Mark Step Failed",
    build: "Build Send-Failure Email", send: "Send Send-Failure Email",
    body: CALFAIL_BODY, tag: "cal-send-failure", dy: -120,   // ABOVE Mark Step Failed: v1 runs it first
    refs: ["Build Message"],
  },
];

for (const t of TARGETS) t.js = wrapEmailBuild(t.tag, t.body);

const api = async (path, init) => {
  const r = await fetch(BASE + path, {
    ...init,
    headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
};

async function main() {
  if (EMIT_IDX !== -1) {
    const dir = process.argv[EMIT_IDX + 1];
    if (!dir) { console.error("✗ --emit-js needs a directory"); process.exitCode = 1; return; }
    mkdirSync(dir, { recursive: true });
    for (const t of TARGETS) writeFileSync(resolve(dir, `${t.build}.js`), t.js);
    console.log(`✓ wrote ${TARGETS.length} build nodes to ${dir}`);
    return;
  }

  console.log("═".repeat(72));
  console.log(`ALERT EMAILS — ${REVERT ? "REVERT" : "ADD"}${APPLY ? "" : "  (dry run)"}`);
  console.log("═".repeat(72));

  let failed = 0;
  for (const t of TARGETS) {
    console.log(`\n· ${t.wfId}  ${t.label}`);
    const got = await api(`/workflows/${t.wfId}`);
    if (got.status !== 200) { console.error(`  ✗ fetch ${got.status}`); failed++; continue; }
    const wf = got.body;
    const byName = Object.fromEntries(wf.nodes.map((n) => [n.name, n]));
    const has = !!byName[t.build] || !!byName[t.send];

    if (REVERT) {
      if (!has) { console.log("  ✓ not present — nothing to revert"); continue; }
      wf.nodes = wf.nodes.filter((n) => n.name !== t.build && n.name !== t.send);
      delete wf.connections[t.build];
      delete wf.connections[t.send];
      const out = wf.connections[t.anchor]?.main?.[0];
      if (out) wf.connections[t.anchor].main[0] = out.filter((c) => c.node !== t.build);
      console.log(`  - remove ${t.build}, ${t.send} and the ${t.anchor} -> ${t.build} edge`);
    } else {
      if (has) {
        // --update-code: resync ONLY the build node's jsCode to this script.
        const b = byName[t.build];
        if (!b || !byName[t.send]) { console.error("  ✗ half-applied (one node missing) — revert first"); failed++; continue; }
        if (b.parameters.jsCode === t.js) { console.log("  ✓ already applied and current — nothing to do"); continue; }
        if (!UPDATE) { console.log("  ! applied but the build code differs from this script — re-run with --update-code"); continue; }
        new Function("$input", "$", "$items", "$workflow", "$execution", "console", t.js);   // syntax only
        b.parameters.jsCode = t.js;
        console.log(`  ~ update ${t.build} jsCode`);
      } else {
      // Preconditions: the anchor exists, still feeds the SMS path, and every
      // named reference the build node uses is a node in this workflow.
      const anchor = byName[t.anchor];
      const outs = (wf.connections[t.anchor]?.main?.[0] ?? []).map((c) => c.node);
      const missingRefs = t.refs.filter((r) => !byName[r]);
      if (!anchor) { console.error(`  ✗ anchor "${t.anchor}" not found — refusing`); failed++; continue; }
      if (JSON.stringify(outs) !== JSON.stringify([t.sms])) {
        console.error(`  ✗ ${t.anchor} feeds ${JSON.stringify(outs)}, expected ["${t.sms}"] — wiring moved, refusing`);
        failed++; continue;
      }
      if (missingRefs.length) { console.error(`  ✗ referenced node(s) missing: ${missingRefs.join(", ")} — refusing`); failed++; continue; }
      new Function("$input", "$", "$items", "$workflow", "$execution", "console", t.js);   // syntax only

      const [x, y] = anchor.position;
      wf.nodes.push({
        id: `alert-email-build-${t.tag}`, name: t.build, type: "n8n-nodes-base.code", typeVersion: 2,
        position: [x + 220, y + t.dy], onError: "continueRegularOutput",
        parameters: { mode: "runOnceForAllItems", jsCode: t.js },
      });
      wf.nodes.push(gmailNode({ id: `alert-email-send-${t.tag}`, name: t.send, position: [x + 440, y + t.dy] }));
      wf.connections[t.anchor].main[0].push({ node: t.build, type: "main", index: 0 });
      wf.connections[t.build] = { main: [[{ node: t.send, type: "main", index: 0 }]] };
      console.log(`  + ${t.anchor} ─┬─> ${t.sms}  (unchanged)`);
      console.log(`    ${" ".repeat(t.anchor.length)}  └─> ${t.build} -> ${t.send}`);
      if (APPLY) {
        mkdirSync(BACKUP_DIR, { recursive: true });
        const bp = resolve(BACKUP_DIR, `${t.wfId}.json`);
        if (!existsSync(bp)) writeFileSync(bp, JSON.stringify(got.body, null, 2));
      }
      }
    }

    if (!APPLY) continue;
    const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
    const put = await api(`/workflows/${t.wfId}`, {
      method: "PUT",
      body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
    });
    // Gotcha 22: re-fetch regardless; a failed PUT can still have saved.
    const after = (await api(`/workflows/${t.wfId}`)).body;
    const aNames = new Set(after.nodes.map((n) => n.name));
    const present = aNames.has(t.build) && aNames.has(t.send);
    const problems = [];
    if (put.status >= 300) problems.push(`PUT ${put.status}: ${JSON.stringify(put.body).slice(0, 300)}`);
    if (REVERT ? present : !present) problems.push(`nodes ${REVERT ? "still present" : "missing"} after write`);
    if (after.active !== got.body.active) problems.push(`active ${got.body.active} -> ${after.active}`);
    if (String(after.settings?.errorWorkflow ?? "") !== String(got.body.settings?.errorWorkflow ?? "")) problems.push("errorWorkflow changed");
    if (!REVERT) {
      const outs = (after.connections[t.anchor]?.main?.[0] ?? []).map((c) => c.node);
      if (JSON.stringify(outs) !== JSON.stringify([t.sms, t.build])) problems.push(`anchor feeds ${JSON.stringify(outs)}`);
    }
    if (problems.length) { console.error(`  ✗ ${problems.join("; ")}`); failed++; }
    else console.log(`  ✓ pushed, active=${after.active}, errorWorkflow intact`);
  }

  if (!APPLY) console.log("\nDry run — nothing written. Re-run with --apply.");
  if (failed) { console.error(`\n✗ ${failed} workflow(s) failed`); process.exitCode = 1; }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
