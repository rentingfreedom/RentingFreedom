#!/usr/bin/env node
/**
 * APPLICATION_TAG_MARKER — every Zillow rental applicant gets the FUB tag in
 * Settings `zillow_application_tag` ("Application Received"). Rollout step 5 of
 * docs/scope-awaiting-showings-stage.md. The stage is untouched.
 *
 *   node scripts/n8n-awaiting-showing-application-tag.mjs                  # dry run
 *   node scripts/n8n-awaiting-showing-application-tag.mjs --apply
 *   node scripts/n8n-awaiting-showing-application-tag.mjs --revert --apply
 *   node scripts/n8n-awaiting-showing-application-tag.mjs --emit-js <dir>
 *
 * Zillow flow X1lih7X05rpnTPmb:
 *   NEW person      Build Person Payload adds `tags: [<tag>]` to the existing
 *                   POST /people body. No extra call, and an API-created person
 *                   fires peopleCreated only (no Identity Gate execution).
 *   EXISTING match  new terminal branch off Build Review Task (which emits one
 *                   item per application on BOTH branches, bails included):
 *                     Build Application Tag -> Application Tag Needed?
 *                       -> FUB - Tag Applicant (PUT /people/{id} {tags})
 *                   FUB's PUT REPLACES the tag array, so the body is the
 *                   person's CURRENT tags (from FUB - Search Existing Person's
 *                   own response, matched by id — no extra lookup) plus the new
 *                   tag. If the current tags cannot be read, NO write on a
 *                   guess. Already tagged -> no write. Not stage-gated: the tag
 *                   is a fact about the application (client decision 2026-12-09,
 *                   tag a Cold applicant too). A trashed existing person never
 *                   reaches a note node, so never reaches this branch.
 *
 * Empty `zillow_application_tag` = off on both branches; the key is created
 * empty, so applying this changes nothing until the cell is filled.
 * Gotcha 19: nothing inserted in front of an existing node; the new branch is
 * terminal and `FUB - Tag Applicant` carries onError: continueRegularOutput so
 * it can never cost the applicant the alert, the rows or the review task.
 * Backup n8n/BEFORE-awaiting-showing-application-tag/ (first capture kept).
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { APPLY, REVERT, getWorkflow, assertParses, editOnce, backupDir, writeBackupOnce, putAndVerify } from "./lib-awaiting-showing-n8n.mjs";

const WF = "X1lih7X05rpnTPmb";
const MARKER = "APPLICATION_TAG_MARKER";
const PAYLOAD = "Build Person Payload";
const REVIEW = "Build Review Task";
const N_BUILD = "Build Application Tag";
const N_IF = "Application Tag Needed?";
const N_PUT = "FUB - Tag Applicant";
const emitIdx = process.argv.indexOf("--emit-js");
const EMIT = emitIdx > -1 ? process.argv[emitIdx + 1] : null;

export function patchPayload(code) {
  if (code.includes(MARKER)) return code;
  return editOnce(PAYLOAD, code, "if (allowed && haveNicole) {",
    `// ${MARKER}: tag every Zillow applicant at creation (no extra call, and an\n` +
    "// API-created person fires no peopleUpdated). Empty Settings value = off.\n" +
    "const applicationTag = String(settings.zillow_application_tag ?? '').trim();\n" +
    "if (applicationTag) body.tags = [applicationTag];\n\n" +
    "if (allowed && haveNicole) {");
}

export const BUILD_TAG_JS = `// ${MARKER}
// Existing-match branch only: add the Zillow application tag to a person who
// already existed in FUB. The new-person branch sets it in the create body.
// Input is Build Review Task's item (one per application, both branches).
const rt = $json || {};
const settingsRows = $items("Read Settings").map((i) => i.json || {});
const settings = {};
for (const row of settingsRows) if (row.key) settings[row.key] = row.value;
const tag = String(settings.zillow_application_tag ?? '').trim();
const personId = String(rt.person_id ?? '').trim();
const out = { application_tag_marker: true, needs_tag: false, reason: '', person_id: personId, tag, tags: [] };
const skip = (reason) => {
  out.reason = reason;
  console.log('[application-tag] skip ' + reason + ' person=' + personId + ' existing=' + rt.is_existing);
  return { json: out };
};
if (!tag) return skip('disabled');
if (!rt.is_existing) return skip('new_person_tagged_at_create');
if (!/^\\d+$/.test(personId)) return skip('no_person_id');
// FUB's PUT replaces the whole tag array, so we must send what they have now.
// Read it from the search response we already hold, matched by id.
const searched = $('FUB - Search Existing Person').item.json || {};
const people = Array.isArray(searched.people) ? searched.people : [];
const hit = people.find((p) => String(p && p.id) === personId);
if (!hit || !Array.isArray(hit.tags)) return skip('current_tags_unreadable');
const current = hit.tags.map((t) => String(t));
if (current.some((t) => t.trim().toLowerCase() === tag.toLowerCase())) return skip('already_tagged');
out.needs_tag = true;
out.tags = [...current, tag];
console.log('[application-tag] tag person=' + personId + ' tags=' + JSON.stringify(out.tags));
return { json: out };`;

function addBranch(wf) {
  const by = new Map(wf.nodes.map((n) => [n.name, n]));
  const assignIf = by.get("Assign Needed?");
  const assignPut = by.get("FUB - Assign Person");
  const review = by.get(REVIEW);
  const [x, y] = review.position;
  wf.nodes.push({
    id: "app-tag-build", name: N_BUILD, type: "n8n-nodes-base.code", typeVersion: 2, position: [x + 220, y + 320],
    parameters: { mode: "runOnceForEachItem", jsCode: BUILD_TAG_JS },
  });
  const ifNode = structuredClone(assignIf);
  ifNode.id = "app-tag-if"; ifNode.name = N_IF; ifNode.position = [x + 440, y + 320];
  ifNode.parameters.conditions.conditions[0].id = "app-tag-if-c1";
  ifNode.parameters.conditions.conditions[0].leftValue = "={{ $json.needs_tag }}";
  wf.nodes.push(ifNode);
  const put = structuredClone(assignPut);
  put.id = "app-tag-put"; put.name = N_PUT; put.position = [x + 660, y + 320];
  put.parameters.url = "=https://api.followupboss.com/v1/people/{{ $json.person_id }}";
  put.parameters.jsonBody = "={{ JSON.stringify({ tags: $json.tags }) }}";
  put.onError = "continueRegularOutput";
  wf.nodes.push(put);
  wf.connections[REVIEW].main[0].push({ node: N_BUILD, type: "main", index: 0 });
  wf.connections[N_BUILD] = { main: [[{ node: N_IF, type: "main", index: 0 }]] };
  wf.connections[N_IF] = { main: [[{ node: N_PUT, type: "main", index: 0 }], []] };
}

async function main() {
  const live = await getWorkflow(WF);
  console.log(`${live.name} (${WF}) active=${live.active} updatedAt=${live.updatedAt}`);
  const by = new Map(live.nodes.map((n) => [n.name, n]));
  for (const n of [PAYLOAD, REVIEW, "Assign Needed?", "FUB - Assign Person", "FUB - Search Existing Person"]) if (!by.get(n)) throw new Error(`missing node ${n}`);
  // Preconditions: the search must return tags (fields=allFields / list default),
  // and Build Review Task must still emit person_id + is_existing on every path.
  if (!/fields=allFields/.test(by.get("FUB - Search Existing Person").parameters.url)) throw new Error("search no longer requests allFields; refusing");
  const rtJs = by.get(REVIEW).parameters.jsCode;
  if (!rtJs.includes("person_id: personId") || !rtJs.includes("is_existing: isExisting")) throw new Error("Build Review Task no longer emits person_id/is_existing; refusing");
  const dir = backupDir("BEFORE-awaiting-showing-application-tag");

  if (REVERT) {
    const bp = resolve(dir, `${WF}.json`);
    if (!existsSync(bp)) throw new Error(`no backup at ${bp}`);
    const saved = JSON.parse(readFileSync(bp, "utf8"));
    const next = structuredClone(live);
    next.nodes = next.nodes.filter((n) => ![N_BUILD, N_IF, N_PUT].includes(n.name));
    const p = next.nodes.find((n) => n.name === PAYLOAD);
    p.parameters.jsCode = saved.nodes.find((n) => n.name === PAYLOAD).parameters.jsCode;
    next.connections[REVIEW].main[0] = next.connections[REVIEW].main[0].filter((c) => c.node !== N_BUILD);
    delete next.connections[N_BUILD]; delete next.connections[N_IF];
    if (!APPLY) { console.log("dry run: would remove the 3 tag nodes and restore Build Person Payload"); return; }
    const { problems } = await putAndVerify(live, next, new Set([PAYLOAD]), next.connections);
    if (problems.filter((x) => !/node count/.test(x)).length) throw new Error(problems.join("; "));
    console.log("✓ reverted"); return;
  }

  const payloadJs = patchPayload(by.get(PAYLOAD).parameters.jsCode);
  assertParses(PAYLOAD, payloadJs); assertParses(N_BUILD, BUILD_TAG_JS);
  if (EMIT) {
    mkdirSync(EMIT, { recursive: true });
    writeFileSync(resolve(EMIT, "build-person-payload.js"), payloadJs);
    writeFileSync(resolve(EMIT, "build-application-tag.js"), BUILD_TAG_JS);
    console.log(`emitted to ${EMIT}`); return;
  }
  if (by.has(N_BUILD) && payloadJs === by.get(PAYLOAD).parameters.jsCode) { console.log("✓ already applied"); return; }
  if (by.has(N_BUILD)) throw new Error(`${N_BUILD} exists but payload unpatched — inspect by hand`);
  const next = structuredClone(live);
  next.nodes.find((n) => n.name === PAYLOAD).parameters.jsCode = payloadJs;
  addBranch(next);
  console.log(`would patch ${PAYLOAD}; add ${N_BUILD} -> ${N_IF} -> ${N_PUT} off ${REVIEW}`);
  if (!APPLY) { console.log("dry run. Re-run with --apply."); return; }
  console.log(`backup -> ${writeBackupOnce(dir, live)}`);
  const { problems } = await putAndVerify(live, next, new Set([PAYLOAD, N_BUILD, N_IF, N_PUT]), next.connections);
  if (problems.length) { console.error("✗ " + problems.join("; ") + "\n  Re-fetch before assuming nothing was saved (gotcha 22)."); process.exitCode = 1; return; }
  console.log("✓ applied and re-verified (active, errorWorkflow, wiring as intended, other nodes unchanged)");
}

main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
