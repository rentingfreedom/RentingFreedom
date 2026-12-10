#!/usr/bin/env node
/**
 * AWAITING_STAGE_MOVE_MARKER — "Toured Stage Mover": one hour after a
 * self-guided showing ends, move the lead from "Tenants Awaiting Showing" to
 * "Potential Tenant with Applications". Rollout step 7 of
 * docs/scope-awaiting-showings-stage.md.
 *
 *   node scripts/n8n-create-toured-stage-mover.mjs                 # dry run (prints what it would create)
 *   node scripts/n8n-create-toured-stage-mover.mjs --apply         # creates it INACTIVE
 *   node scripts/n8n-create-toured-stage-mover.mjs --update --apply   # sync code/wiring to an existing one
 *   node scripts/n8n-create-toured-stage-mover.mjs --activate --apply
 *   node scripts/n8n-create-toured-stage-mover.mjs --emit-js <dir>
 *   node scripts/n8n-create-toured-stage-mover.mjs --delete <id>
 *
 *   Hourly -> Read Settings -> Read Cal Bookings (executeOnce) -> Read Showings
 *   (executeOnce, fails as data) -> Find Toured Leads -> FUB - Get Person (Toured)
 *   -> Decide Toured Move -> FUB - Move To Toured Stage -> Check Toured Move
 *   -> FUB - Note Toured Move
 *
 * Standalone rather than a branch on the 5-minute Cron Poll (the Missed Access
 * Code Sweep reasoning): it ships inactive, it does not edit the workflow that
 * sends every reminder, and it costs 3 Sheets reads an hour.
 *
 * NO Sheets writes and no new column. Idempotency comes from the stage itself:
 * a lead is moved ONLY while their live FUB stage is exactly
 * "Tenants Awaiting Showing", so once moved (or moved anywhere by Nicole) every
 * later tick skips them. Candidates are bounded to showings whose end +
 * toured_move_delay_hours fell within the last 24 h, so each lead is re-read at
 * most ~24 times and history is never walked.
 *
 * A candidate is skipped (left in Awaiting Showing for a human) when:
 *   - no door code was delivered for that booking (no Showings row, or not
 *     code_sent) — the tour probably did not happen; SHOWING_CODE_GATE logic;
 *     the Missed Access Code Sweep already alerts staff about these;
 *   - the same person has another non-cancelled showing still to come;
 *   - the showing ended before stage_moves_start_at (go-forward only);
 *   - Showings is unreadable (defer — next tick retries);
 *   - FUB errors, returns someone else, or the person carries a trash tag.
 * Kill switch stage_moves_enabled (shared with the booked move).
 */
import { writeFileSync, mkdirSync } from "fs";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { APPLY, n8n, getWorkflow, assertParses } from "./lib-awaiting-showing-n8n.mjs";

const NAME = "RentingFreedom Production - Toured Stage Mover";
const ERROR_WF = "zvwMJSOZBwqVM8Lo";
const SS = "1wo_G5EVfT80lUd-2FFi_TVrCQuiXTPrpdVIG1Tr_iuw";
const SHEETS_CRED = { googleSheetsOAuth2Api: { id: "B1NdndfWsQ3pFzEV", name: "Google Sheets account" } };
const FUB_CRED = { httpBasicAuth: { id: "Iap4KzaMs92QWwSR", name: "FUB Owner" } };
const FUB_HEADERS = { parameters: [{ name: "X-System", value: "RentingFreedom" }, { name: "X-System-Key", value: "55e05a4d42e692a05db7be23f2178e04" }] };
const arg = (k) => { const i = process.argv.indexOf(k); return i === -1 ? null : process.argv[i + 1]; };

export const FIND_JS = `// AWAITING_STAGE_MOVE_MARKER — which leads finished a showing ~1h ago?
const settings = {};
for (const i of $('Read Settings').all()) if (i.json && i.json.key) settings[i.json.key] = i.json.value;
const norm = (s) => String(s ?? '').trim().toLowerCase();
const H = 3600000;
const now = Date.now();
const log = (m) => console.log('[stage-move:toured] ' + m);

if (norm(settings.stage_moves_enabled) !== 'true') { log('disabled'); return []; }
const awaiting = String(settings.awaiting_showing_stage ?? '').trim();
const toured = String(settings.toured_stage ?? '').trim();
if (!awaiting || !toured) { log('awaiting_showing_stage / toured_stage not set'); return []; }
const startAt = Date.parse(settings.stage_moves_start_at || '');
if (!Number.isFinite(startAt)) { log('stage_moves_start_at not set — nothing moves (fails closed)'); return []; }
const delayRaw = Number(String(settings.toured_move_delay_hours ?? '').trim());
const delayH = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 1;
const WINDOW_H = 24;

const showingItems = $('Read Showings').all().map((i) => i.json || {});
if (showingItems.some((s) => s.error) || showingItems.length === 0) { log('Showings unreadable/empty — defer'); return []; }
const codeFor = new Map();
for (const s of showingItems) {
  const uid = String(s.booking_uid ?? '').trim();
  if (!uid) continue;
  const delivered = ['code_sent', 'completed'].includes(norm(s.status)) || String(s.code_sent_at ?? '').trim() !== '';
  codeFor.set(uid, (codeFor.get(uid) ?? false) || delivered);
}

const rows = $input.all().map((i) => i.json || {});
const isLive = (r) => norm(r.event_category) === 'showing' && norm(r.status) !== 'cancelled' && norm(r.is_test) !== 'true';
const pidOf = (r) => String(r.fub_person_id ?? '').trim();
const upcoming = new Set(rows.filter((r) => isLive(r) && /^\\d+$/.test(pidOf(r)) && Date.parse(r.start_time) > now).map(pidOf));

const out = new Map();
for (const r of rows) {
  if (!isLive(r)) continue;
  const pid = pidOf(r);
  if (!/^\\d+$/.test(pid)) continue;
  const endMs = Date.parse(r.end_time || r.start_time || '');
  if (!Number.isFinite(endMs)) continue;
  const due = endMs + delayH * H;
  if (now < due || now >= due + WINDOW_H * H) continue;
  const uid = String(r.booking_uid ?? '').trim();
  if (endMs < startAt) { log('skip ' + uid + ' person=' + pid + ' ended_before_stage_moves_start_at'); continue; }
  if (!codeFor.get(uid)) { log('skip ' + uid + ' person=' + pid + ' no_code_delivered — left for a human'); continue; }
  if (upcoming.has(pid)) { log('skip ' + uid + ' person=' + pid + ' another_showing_upcoming'); continue; }
  if (out.has(pid)) continue;
  out.set(pid, { person_id: pid, booking_uid: uid, property_address: r.property_address || '', end_time: r.end_time || '',
    awaiting_stage: awaiting, target_stage: toured });
}
log('candidates=' + out.size);
return [...out.values()].map((json) => ({ json }));`;

export const DECIDE_JS = `// AWAITING_STAGE_MOVE_MARKER — move only someone still in Awaiting Showing.
// HTTP node output is 1:1 with its input (onError: continueRegularOutput), so
// index i here is candidate i.
const cands = $('Find Toured Leads').all().map((i) => i.json);
const resps = $input.all().map((i) => i.json || {});
const norm = (s) => String(s ?? '').trim().toLowerCase();
const out = [];
resps.forEach((resp, i) => {
  const d = cands[i];
  if (!d) return;
  const tag = '[stage-move:toured] ' + d.booking_uid + ' person=' + d.person_id + ' ';
  if (resp.error) { console.log(tag + 'skip fub_error ' + JSON.stringify(resp.error).slice(0, 160)); return; }
  if (Array.isArray(resp.people) || String(resp.id ?? '') !== d.person_id) { console.log(tag + 'skip person_mismatch:' + (resp.id ?? 'none')); return; }
  const tags = (Array.isArray(resp.tags) ? resp.tags : []).map(norm);
  if (tags.some((t) => ['permanent trash', 'no response trash', 'denied credit'].includes(t))) { console.log(tag + 'skip trash_tagged'); return; }
  const stage = String(resp.stage ?? '').trim();
  if (norm(stage) !== norm(d.awaiting_stage)) { console.log(tag + 'skip not_in_awaiting_stage:"' + stage + '"'); return; }
  console.log(tag + 'MOVE "' + stage + '" -> "' + d.target_stage + '"');
  out.push({ json: { ...d, from_stage: stage } });
});
return out;`;

export const CHECK_JS = `// AWAITING_STAGE_MOVE_MARKER — only note a move that actually happened.
const moves = $('Decide Toured Move').all().map((i) => i.json);
const resps = $input.all().map((i) => i.json || {});
const out = [];
resps.forEach((resp, i) => {
  const d = moves[i];
  if (!d) return;
  if (resp.error || String(resp.stage ?? '').trim().toLowerCase() !== String(d.target_stage).toLowerCase()) {
    console.log('[stage-move:toured] ' + d.booking_uid + ' person=' + d.person_id + ' PUT FAILED ' + JSON.stringify(resp.error ?? resp.stage).slice(0, 160));
    return;
  }
  let when = d.end_time;
  try { when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(d.end_time)) + ' ET'; } catch (e) {}
  out.push({ json: { ...d, note_body: 'Self-guided showing' + (d.property_address ? ' at ' + d.property_address : '') +
    ' ended ' + when + ' (door code was delivered). Stage moved from "' + d.from_stage + '" to "' + d.target_stage + '".' } });
});
return out;`;

const sheetsRead = (id, name, tab, pos, extra = {}) => ({
  id, name, type: "n8n-nodes-base.googleSheets", typeVersion: 4.5, position: pos,
  parameters: { documentId: { __rl: true, value: SS, mode: "id" }, sheetName: { __rl: true, value: tab, mode: "name" }, options: {} },
  credentials: SHEETS_CRED, retryOnFail: true, maxTries: 5, waitBetweenTries: 15000, ...extra,
});
const http = (id, name, method, url, pos, jsonBody) => ({
  id, name, type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: pos, onError: "continueRegularOutput", credentials: FUB_CRED,
  parameters: { method, url, authentication: "genericCredentialType", genericAuthType: "httpBasicAuth", sendHeaders: true, headerParameters: FUB_HEADERS,
    ...(jsonBody ? { sendBody: true, specifyBody: "json", jsonBody } : {}), options: {} },
});
const code = (id, name, jsCode, pos) => ({ id, name, type: "n8n-nodes-base.code", typeVersion: 2, position: pos, parameters: { jsCode } });

export function buildWorkflow() {
  const p = (i) => [200 + 220 * i, 300];
  const nodes = [
    { id: "tsm-trigger", name: "Hourly", type: "n8n-nodes-base.scheduleTrigger", typeVersion: 1.2, position: p(0),
      parameters: { rule: { interval: [{ field: "hours", hoursInterval: 1, triggerAtMinute: 23 }] } } },
    sheetsRead("tsm-settings", "Read Settings", "Settings", p(1)),
    sheetsRead("tsm-bookings", "Read Cal Bookings", "Cal Bookings", p(2), { executeOnce: true }),
    sheetsRead("tsm-showings", "Read Showings", "Showings", p(3), { executeOnce: true, alwaysOutputData: true, onError: "continueRegularOutput" }),
    code("tsm-find", "Find Toured Leads", FIND_JS, p(4)),
    http("tsm-get", "FUB - Get Person (Toured)", "GET", "=https://api.followupboss.com/v1/people/{{ $json.person_id }}?fields=allFields", p(5)),
    code("tsm-decide", "Decide Toured Move", DECIDE_JS, p(6)),
    http("tsm-put", "FUB - Move To Toured Stage", "PUT", "=https://api.followupboss.com/v1/people/{{ $json.person_id }}", p(7), "={{ JSON.stringify({ stage: $json.target_stage }) }}"),
    code("tsm-check", "Check Toured Move", CHECK_JS, p(8)),
    http("tsm-note", "FUB - Note Toured Move", "POST", "https://api.followupboss.com/v1/notes", p(9),
      "={{ JSON.stringify({ personId: Number($json.person_id), subject: 'Automation: stage moved (showing done)', body: $json.note_body }) }}"),
  ];
  // Read Cal Bookings must feed Read Showings, and Find Toured Leads must receive
  // the BOOKINGS as $input — so Showings sits before Find but Find reads Bookings
  // by name. Simpler: chain Settings -> Showings -> Bookings -> Find.
  const order = ["Hourly", "Read Settings", "Read Showings", "Read Cal Bookings", "Find Toured Leads", "FUB - Get Person (Toured)",
    "Decide Toured Move", "FUB - Move To Toured Stage", "Check Toured Move", "FUB - Note Toured Move"];
  const connections = {};
  for (let i = 0; i < order.length - 1; i++) connections[order[i]] = { main: [[{ node: order[i + 1], type: "main", index: 0 }]] };
  return { name: NAME, nodes, connections, settings: { executionOrder: "v1", errorWorkflow: ERROR_WF } };
}

async function findExisting() {
  const r = await n8n(`/workflows?limit=250`);
  return (r.body.data ?? []).find((w) => w.name === NAME) ?? null;
}

async function main() {
  const wf = buildWorkflow();
  for (const n of wf.nodes) if (n.parameters.jsCode) assertParses(n.name, n.parameters.jsCode);
  const emit = arg("--emit-js");
  if (emit) {
    mkdirSync(emit, { recursive: true });
    writeFileSync(resolve(emit, "find-toured-leads.js"), FIND_JS);
    writeFileSync(resolve(emit, "decide-toured-move.js"), DECIDE_JS);
    writeFileSync(resolve(emit, "check-toured-move.js"), CHECK_JS);
    console.log(`emitted to ${emit}`); return;
  }
  const del = arg("--delete");
  if (del) {
    if (!APPLY) { console.log(`dry run: would DELETE ${del}`); return; }
    const r = await n8n(`/workflows/${del}`, { method: "DELETE" }); console.log(`DELETE ${del}: ${r.status}`); return;
  }
  const existing = await findExisting();
  if (process.argv.includes("--activate")) {
    if (!existing) throw new Error("not created yet");
    if (!APPLY) { console.log(`dry run: would activate ${existing.id}`); return; }
    const r = await n8n(`/workflows/${existing.id}/activate`, { method: "POST" });
    const after = await getWorkflow(existing.id);
    console.log(`activate ${r.status}; active=${after.active} errorWorkflow=${after.settings?.errorWorkflow}`);
    if (!after.active || after.settings?.errorWorkflow !== ERROR_WF) process.exitCode = 1;
    return;
  }
  if (process.argv.includes("--update")) {
    if (!existing) throw new Error("not created yet");
    const cur = await getWorkflow(existing.id);
    if (!APPLY) { console.log(`dry run: would sync ${existing.id} (${cur.nodes.length} -> ${wf.nodes.length} nodes)`); return; }
    const r = await n8n(`/workflows/${existing.id}`, { method: "PUT", body: JSON.stringify({ ...wf, staticData: cur.staticData ?? null }) });
    const after = await getWorkflow(existing.id);
    console.log(`PUT ${r.status}; active=${after.active} errorWorkflow=${after.settings?.errorWorkflow} nodes=${after.nodes.length}`);
    return;
  }
  if (existing) { console.log(`already exists: ${existing.id} active=${existing.active}`); return; }
  console.log(`would create "${NAME}" (INACTIVE): ${wf.nodes.map((n) => n.name).join(" -> ")}`);
  if (!APPLY) { console.log("dry run. Re-run with --apply."); return; }
  const r = await n8n(`/workflows`, { method: "POST", body: JSON.stringify(wf) });
  if (r.status >= 300) { console.error("✗ create failed", r.status, JSON.stringify(r.body).slice(0, 300)); process.exitCode = 1; return; }
  console.log(`✓ created ${r.body.id} active=${r.body.active} errorWorkflow=${r.body.settings?.errorWorkflow}`);
}
// Only when run directly: the verifier imports this module for its code strings.
if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
