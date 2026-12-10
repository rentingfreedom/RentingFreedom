#!/usr/bin/env node
/**
 * AWAITING_STAGE_MOVE_MARKER — booking a self-guided showing moves the lead to
 * the FUB stage "Tenants Awaiting Showing". Rollout step 6 of
 * docs/scope-awaiting-showings-stage.md.
 *
 *   node scripts/n8n-awaiting-showing-booked-move.mjs                  # dry run
 *   node scripts/n8n-awaiting-showing-booked-move.mjs --apply
 *   node scripts/n8n-awaiting-showing-booked-move.mjs --revert --apply
 *   node scripts/n8n-awaiting-showing-booked-move.mjs --emit-js <dir>
 *
 * Cal Immediate Sends (5LwTZS4dw5qmInL2), BOOKING_CREATED path only. A 4th
 * terminal sibling off Read Settings (Immediate), downstream of the
 * `Already Recorded?` dedup, so a redelivered or Cal.diy-overlap duplicate
 * webhook never moves anyone twice:
 *
 *   Read Settings (Immediate) -> Build Booked Stage Move -> FUB - Get Person (Booked Move)
 *     -> Decide Booked Move -> FUB - Move To Awaiting Showing -> Check Booked Move
 *     -> FUB - Note Booked Move
 *
 * Moves ONLY when all hold (else logs and returns [] — nothing written):
 *   stage_moves_enabled = true; category = showing (consult/walkthrough are
 *   owner leads); not a test booking; fub_person_id is digits (bare links carry
 *   none — never matched by phone/name, gotcha 17/23); the showing has not
 *   already ended; FUB returns exactly that person; no trash tag; and their LIVE
 *   stage is one of booked_move_from_stages. Anything else (Cold, trash, a stage
 *   Nicole chose, owners) is left alone. Already in the target stage -> no write.
 *
 * Every node carries onError: continueRegularOutput or cannot throw, so this
 * branch can never cost the lead their confirmation email/SMS or Nicole's
 * notice. The PUT fires peopleUpdated -> one Identity Gate run; the new stage is
 * already in allowed_stages and the gate's hardcoded lists (rollout steps 1-2).
 * Backup n8n/BEFORE-awaiting-showing-booked-move/ (first capture kept).
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { APPLY, REVERT, getWorkflow, assertParses, backupDir, writeBackupOnce, putAndVerify } from "./lib-awaiting-showing-n8n.mjs";

const WF = "5LwTZS4dw5qmInL2";
const SRC = "Read Settings (Immediate)";
const N = {
  build: "Build Booked Stage Move",
  get: "FUB - Get Person (Booked Move)",
  decide: "Decide Booked Move",
  put: "FUB - Move To Awaiting Showing",
  check: "Check Booked Move",
  note: "FUB - Note Booked Move",
};
const emitIdx = process.argv.indexOf("--emit-js");
const EMIT = emitIdx > -1 ? process.argv[emitIdx + 1] : null;

export const BUILD_JS = `// AWAITING_STAGE_MOVE_MARKER — booked showing -> "Tenants Awaiting Showing".
// Input: Read Settings (Immediate), one item per Settings row (runOnceForAllItems).
const b = $('Classify & Build Row').first().json || {};
const settings = {};
for (const i of $input.all()) if (i.json && i.json.key) settings[i.json.key] = i.json.value;
const norm = (s) => String(s ?? '').trim().toLowerCase();
const list = (v) => String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const tag = '[stage-move:booked] ' + (b.uid || '?') + ' ';
const skip = (reason) => { console.log(tag + 'skip ' + reason); return []; };

if (norm(settings.stage_moves_enabled) !== 'true') return skip('disabled');
const target = String(settings.awaiting_showing_stage ?? '').trim();
if (!target) return skip('no_awaiting_showing_stage');
if (b.category !== 'showing') return skip('category:' + b.category);
if (b.isTest) return skip('test_booking');
const personId = String(b.personId ?? '').trim();
if (!/^\\d+$/.test(personId)) return skip('no_fub_person_id (bare link)');
const endMs = Date.parse(b.endTime || b.startTime || '');
if (Number.isFinite(endMs) && endMs < Date.now()) return skip('showing_already_over');
const from = list(settings.booked_move_from_stages);
if (!from.length) return skip('no_booked_move_from_stages');

console.log(tag + 'candidate person=' + personId + ' target="' + target + '"');
return [{ json: {
  person_id: personId, target_stage: target, from_stages: from,
  booking_uid: b.uid || '', start_time: b.startTime || '', property_address: b.propertyAddress || '',
} }];`;

export const DECIDE_JS = `// AWAITING_STAGE_MOVE_MARKER — re-read the LIVE person before writing.
const d = $('${N.build}').first().json;
const resp = $input.first().json || {};
const norm = (s) => String(s ?? '').trim().toLowerCase();
const tag = '[stage-move:booked] ' + d.booking_uid + ' person=' + d.person_id + ' ';
const skip = (reason) => { console.log(tag + 'skip ' + reason); return []; };
if (resp.error) return skip('fub_error:' + JSON.stringify(resp.error).slice(0, 160));
// Gotcha 17: a list-shaped or wrong-id response is somebody else.
if (Array.isArray(resp.people) || String(resp.id ?? '') !== d.person_id) return skip('person_mismatch:' + (resp.id ?? 'none'));
const tags = (Array.isArray(resp.tags) ? resp.tags : []).map(norm);
if (tags.some((t) => ['permanent trash', 'no response trash', 'denied credit'].includes(t))) return skip('trash_tagged');
const stage = String(resp.stage ?? '').trim();
if (norm(stage) === norm(d.target_stage)) return skip('already_in_stage');
if (!d.from_stages.includes(norm(stage))) return skip('stage_not_movable:"' + stage + '"');
console.log(tag + 'MOVE "' + stage + '" -> "' + d.target_stage + '"');
return [{ json: { ...d, from_stage: stage } }];`;

export const CHECK_JS = `// AWAITING_STAGE_MOVE_MARKER — only note a move that actually happened.
const d = $('${N.decide}').first().json;
const resp = $input.first().json || {};
if (resp.error || String(resp.stage ?? '').trim().toLowerCase() !== String(d.target_stage).toLowerCase()) {
  console.log('[stage-move:booked] ' + d.booking_uid + ' person=' + d.person_id + ' PUT FAILED ' + JSON.stringify(resp.error ?? resp.stage).slice(0, 160));
  return [];
}
let when = d.start_time;
try { when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(d.start_time)) + ' ET'; } catch (e) {}
return [{ json: { ...d, note_body: 'Booked a self-guided showing' + (d.property_address ? ' at ' + d.property_address : '') +
  ' for ' + when + '. Stage moved from "' + d.from_stage + '" to "' + d.target_stage + '".' } }];`;

function httpNode(template, { id, name, method, url, jsonBody, position }) {
  const n = structuredClone(template);
  n.id = id; n.name = name; n.position = position; n.onError = "continueRegularOutput";
  n.parameters.method = method; n.parameters.url = url;
  if (jsonBody) { n.parameters.sendBody = true; n.parameters.specifyBody = "json"; n.parameters.jsonBody = jsonBody; }
  else { delete n.parameters.sendBody; delete n.parameters.specifyBody; delete n.parameters.jsonBody; }
  return n;
}
const codeNode = (id, name, jsCode, position) => ({ id, name, type: "n8n-nodes-base.code", typeVersion: 2, position, parameters: { jsCode } });

function addBranch(wf) {
  const tmpl = wf.nodes.find((n) => n.name === "FUB - Create Lead-Cancel Task");
  const [x, y] = wf.nodes.find((n) => n.name === SRC).position;
  const at = (i) => [x + 220 * (i + 1), y + 900];
  wf.nodes.push(
    codeNode("stage-move-build", N.build, BUILD_JS, at(0)),
    httpNode(tmpl, { id: "stage-move-get", name: N.get, method: "GET", url: "=https://api.followupboss.com/v1/people/{{ $json.person_id }}?fields=allFields", position: at(1) }),
    codeNode("stage-move-decide", N.decide, DECIDE_JS, at(2)),
    httpNode(tmpl, { id: "stage-move-put", name: N.put, method: "PUT", url: "=https://api.followupboss.com/v1/people/{{ $json.person_id }}", jsonBody: "={{ JSON.stringify({ stage: $json.target_stage }) }}", position: at(3) }),
    codeNode("stage-move-check", N.check, CHECK_JS, at(4)),
    httpNode(tmpl, { id: "stage-move-note", name: N.note, method: "POST", url: "https://api.followupboss.com/v1/notes", jsonBody: "={{ JSON.stringify({ personId: Number($json.person_id), subject: 'Automation: stage moved (showing booked)', body: $json.note_body }) }}", position: at(5) }),
  );
  wf.connections[SRC].main[0].push({ node: N.build, type: "main", index: 0 });
  const chain = [N.build, N.get, N.decide, N.put, N.check, N.note];
  for (let i = 0; i < chain.length - 1; i++) wf.connections[chain[i]] = { main: [[{ node: chain[i + 1], type: "main", index: 0 }]] };
}

async function main() {
  const live = await getWorkflow(WF);
  console.log(`${live.name} (${WF}) active=${live.active} updatedAt=${live.updatedAt}`);
  const by = new Map(live.nodes.map((n) => [n.name, n]));
  for (const n of [SRC, "Classify & Build Row", "FUB - Create Lead-Cancel Task", "Already Recorded?"]) if (!by.get(n)) throw new Error(`missing node ${n}`);
  // Preconditions: Classify & Build Row still emits what BUILD_JS reads, and
  // Read Settings (Immediate) is still only reached through the dedup check.
  const cbr = by.get("Classify & Build Row").parameters.jsCode;
  for (const k of ["...b,", "category", "isTest"]) if (!cbr.includes(k)) throw new Error(`Classify & Build Row no longer emits ${k}; refusing`);
  const intoSrc = Object.entries(live.connections).filter(([, v]) => (v.main ?? []).flat().some((c) => c.node === SRC)).map(([k]) => k);
  if (JSON.stringify(intoSrc) !== JSON.stringify(["Append Booking Row"])) throw new Error(`${SRC} reached from ${intoSrc.join(",")}; refusing`);
  for (const [n, c] of [[N.build, BUILD_JS], [N.decide, DECIDE_JS], [N.check, CHECK_JS]]) assertParses(n, c);
  const dir = backupDir("BEFORE-awaiting-showing-booked-move");

  if (EMIT) {
    mkdirSync(EMIT, { recursive: true });
    writeFileSync(resolve(EMIT, "build-booked-stage-move.js"), BUILD_JS);
    writeFileSync(resolve(EMIT, "decide-booked-move.js"), DECIDE_JS);
    writeFileSync(resolve(EMIT, "check-booked-move.js"), CHECK_JS);
    console.log(`emitted to ${EMIT}`); return;
  }
  if (REVERT) {
    if (!by.has(N.build)) { console.log("not applied; nothing to revert"); return; }
    const next = structuredClone(live);
    const names = new Set(Object.values(N));
    next.nodes = next.nodes.filter((n) => !names.has(n.name));
    next.connections[SRC].main[0] = next.connections[SRC].main[0].filter((c) => c.node !== N.build);
    for (const n of names) delete next.connections[n];
    if (!APPLY) { console.log("dry run: would remove the 6 stage-move nodes"); return; }
    const { problems } = await putAndVerify(live, next, new Set(), next.connections);
    if (problems.length) throw new Error(problems.join("; "));
    console.log("✓ reverted"); return;
  }
  if (by.has(N.build)) { console.log("✓ already applied"); return; }
  const next = structuredClone(live);
  addBranch(next);
  console.log(`would add ${Object.values(N).join(" -> ")} off ${SRC}`);
  if (!APPLY) { console.log("dry run. Re-run with --apply."); return; }
  console.log(`backup -> ${writeBackupOnce(dir, live)}`);
  const { problems } = await putAndVerify(live, next, new Set(Object.values(N)), next.connections);
  if (problems.length) { console.error("✗ " + problems.join("; ") + "\n  Re-fetch before assuming nothing was saved (gotcha 22)."); process.exitCode = 1; return; }
  console.log("✓ applied and re-verified");
}
main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
