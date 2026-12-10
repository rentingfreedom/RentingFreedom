#!/usr/bin/env node
/**
 * Verifier for the "Tenants Awaiting Showing" stage + "Application Received" tag
 * (AWAITING_SHOWING_STAGE_MARKER / APPLICATION_TAG_MARKER / AWAITING_STAGE_MOVE_MARKER,
 * docs/scope-awaiting-showings-stage.md). Sends nothing, writes nothing.
 *
 *   node scripts/awaiting-showing-verify.mjs                 # live deployed code
 *   node scripts/awaiting-showing-verify.mjs --js <dir>      # emitted (unapplied) code
 *   node scripts/awaiting-showing-verify.mjs --only A,B      # sections
 *
 * Sections are pinned to SYNTHETIC data; live data only supplies the code.
 *   A  Cal Cron Poll post-visit gate: stage + tag
 *   B  Zillow flow: Application Received tag on new + existing applicants
 *   C  Cal Immediate Sends: booked showing -> Tenants Awaiting Showing
 */
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { getWorkflow } from "./lib-awaiting-showing-n8n.mjs";

const arg = (k) => { const i = process.argv.indexOf(k); return i === -1 ? null : process.argv[i + 1]; };
const JS = arg("--js");
const ONLY = arg("--only") ? new Set(arg("--only").split(",")) : null;
const want = (s) => !ONLY || ONLY.has(s);

let pass = 0; const fails = [];
const ok = (label, cond, detail = "") => { if (cond) pass++; else fails.push(`${label}${detail ? "  [" + detail + "]" : ""}`); };
const eq = (label, a, b) => ok(label, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const section = (s) => console.log(`\n── ${s}`);
const mk = (arr) => arr.map((json) => ({ json }));
const H = 3600000;
const iso = (hFromNow) => new Date(Date.now() + hFromNow * H).toISOString();

const wfCache = new Map();
async function code(wfId, node, emitted) {
  if (JS && emitted && existsSync(resolve(JS, emitted))) return readFileSync(resolve(JS, emitted), "utf8");
  if (!wfCache.has(wfId)) wfCache.set(wfId, await getWorkflow(wfId));
  const n = wfCache.get(wfId).nodes.find((x) => x.name === node);
  if (!n) throw new Error(`${wfId}: node ${node} missing`);
  return n.parameters.jsCode;
}

// ── A ────────────────────────────────────────────────────────────────────
async function sectionA() {
  section("A. Cal Cron Poll — post-visit gate is stage + Application Received tag");
  const find = await code("3hGnl6mPnu2AMbZ1", "Find Due Notifications", "find-due-notifications.js");
  const verdict = await code("3hGnl6mPnu2AMbZ1", "Check Stage Verdict", "check-stage-verdict.js");
  ok("A0 both nodes carry APPLICATION_TAG_MARKER", find.includes("APPLICATION_TAG_MARKER") && verdict.includes("APPLICATION_TAG_MARKER"));

  const settings = [
    ["cal_reminders_enabled", "true"], ["cal_showing_enabled", "true"], ["cal_consult_enabled", "true"],
    ["cal_walkthrough_enabled", "true"], ["cal_reminder_24h_offset_hours", "24"], ["cal_reminder_2h_offset_hours", "2"],
    ["cal_reconfirm_offset_hours", "48"], ["cal_showing_reconfirm_offset_hours", "1"], ["cal_host_sms_offset_hours", "1"],
    ["allowed_stages", "Tenant Inquiry Lead (Do Not Contact),Potential Tenant with Applications,Tenants Awaiting Showing"],
    ["postvisit_followup_stages", "Tenant Inquiry Lead (Do Not Contact),Tenants Awaiting Showing,Potential Tenant with Applications"],
    ["postvisit_suppress_tags", "Application Received"],
  ].map(([key, value]) => ({ key, value }));
  const runFind = (bookings, showings) => {
    const named = { "Read Settings (Cron)": mk(settings), "Read Showings": mk(showings), "Read Outreach Suppression": [], "Read Properties (Cron)": [] };
    const $ = (name) => { if (!(name in named)) throw new Error(`node "${name}" not stubbed`); return { all: () => named[name], first: () => named[name][0] }; };
    const $input = { all: () => mk(bookings), first: () => mk(bookings)[0] };
    const out = new Function("$", "$input", "console", find)($, $input, { log: () => {} });
    return (out ?? []).map((i) => i.json).filter((j) => j.hasDue !== false && j.step_key);
  };
  const base = { row_number: 5, booking_uid: "uid-T", event_category: "showing", status: "scheduled", is_test: "false",
    created_at: iso(-300), updated_at: iso(-300), invitee_name: "Pat Lee", invitee_first_name: "Pat",
    invitee_email: "p@example.com", invitee_phone: "+18035550101", fub_person_id: "9001", property_address: "1 Test St" };
  const post = runFind([{ ...base, start_time: iso(-27), end_time: iso(-26) }],
    [{ booking_uid: "uid-T", status: "code_sent", code_sent_at: iso(-28) }]);
  const d1 = post.find((x) => x.step_key === "followup_1day_sms");
  ok("A1 a day-1 follow-up is due (fixture is live)", !!d1, `steps=${post.map((x) => x.step_key).join(",")}`);
  if (d1) {
    eq("A2 post-visit step carries the suppress tag list", d1.stage_suppress_tags, ["application received"]);
    eq("A3 post-visit step still stage-checked via FUB", d1.stage_check, "fub");
  }
  const pre = runFind([{ ...base, booking_uid: "uid-P", start_time: iso(20), end_time: iso(20.25) }], []);
  const r24 = pre.find((x) => x.step_key === "reminder_24h_sms" || x.step_key === "reminder_2h_sms" || x.step_key === "reminder_24h_email");
  ok("A4 a pre-visit step is due (fixture is live)", !!r24, `steps=${pre.map((x) => x.step_key).join(",")}`);
  if (r24) eq("A5 pre-visit step carries NO tag list (the tag never mutes reminders)", r24.stage_suppress_tags, []);

  const runVerdict = (d, resp) => {
    const $ = (name) => { if (name !== "Build Message") throw new Error(`unexpected ${name}`); return { item: { json: d } }; };
    const out = new Function("$", "$json", "console", verdict)($, resp, { log: () => {} });
    return (Array.isArray(out) ? out[0] : out).json;
  };
  const dPost = { step_key: "followup_1day_sms", booking_uid: "u", fub_person_id: "9001",
    stage_allowed: ["tenant inquiry lead (do not contact)", "tenants awaiting showing", "potential tenant with applications"],
    stage_suppress_tags: ["application received"] };
  const person = (stage, tags) => ({ id: 9001, stage, tags });
  eq("A6 toured, no tag, in Applications -> send", runVerdict(dPost, person("Potential Tenant with Applications", ["Ladson"])).stage_verdict, "send");
  const tagged = runVerdict(dPost, person("Potential Tenant with Applications", ["Ladson", "Application Received"]));
  eq("A7 tagged -> skip", tagged.stage_verdict, "skip");
  eq("A8 tagged reason", tagged.stage_reason, "tag_suppressed:application received");
  eq("A9 tag match is case/space-insensitive", runVerdict(dPost, person("Tenants Awaiting Showing", ["  APPLICATION received "])).stage_verdict, "skip");
  eq("A10 Cold stage still skips on stage (stage gate intact)", runVerdict(dPost, person("Cold Rental Lead 1 month Hold", [])).stage_reason, "stage_not_allowed");
  eq("A11 empty suppress list never blocks", runVerdict({ ...dPost, stage_suppress_tags: [] }, person("Tenants Awaiting Showing", ["Application Received"])).stage_verdict, "send");
  eq("A12 pre-visit (no list) with the tag still sends", runVerdict({ ...dPost, step_key: "reminder_2h_sms", stage_suppress_tags: undefined }, person("Tenants Awaiting Showing", ["Application Received"])).stage_verdict, "send");
  eq("A13 re-emits Build Message's item (gotcha 19)", runVerdict(dPost, person("Tenants Awaiting Showing", [])).step_key, "followup_1day_sms");
  eq("A14 wrong id still defers (gotcha 17)", runVerdict(dPost, { id: 1, stage: "Tenants Awaiting Showing", tags: [] }).stage_verdict, "defer");
}

// ── B ────────────────────────────────────────────────────────────────────
async function sectionB() {
  section("B. Zillow flow — Application Received tag");
  const payload = await code("X1lih7X05rpnTPmb", "Build Person Payload", "build-person-payload.js");
  const tagJs = await code("X1lih7X05rpnTPmb", "Build Application Tag", "build-application-tag.js");
  const S = (over = {}) => Object.entries({ allowed_stages: "Tenant Inquiry Lead (Do Not Contact),Potential Tenant with Applications",
    fub_nicole_user_id: "2", zillow_application_tag: "Application Received", ...over }).map(([key, value]) => ({ json: { key, value } }));
  const app = { first_name: "Pat", last_name: "Lee", fub_source: "Zillow Rental Manager", fub_stage: "Potential Tenant with Applications", applicant_name: "Pat Lee" };
  const runPayload = (settings, a = app) => {
    const $ = (n) => { if (n !== "Parse & Resolve Application") throw new Error(`unexpected ${n}`); return { item: { json: a } }; };
    const $items = (n) => { if (n !== "Read Settings") throw new Error(`unexpected $items ${n}`); return settings; };
    return new Function("$", "$items", "console", payload)($, $items, { log: () => {} }).json;
  };
  eq("B1 new person created WITH the tag", runPayload(S()).tags, ["Application Received"]);
  eq("B2 stage unchanged", runPayload(S()).stage, "Potential Tenant with Applications");
  eq("B3 empty setting = no tags key (off)", "tags" in runPayload(S({ zillow_application_tag: "" })), false);
  eq("B4 Cold applicant still tagged, not assigned", [runPayload(S(), { ...app, fub_stage: "Cold Rental Lead 1 month Hold" }).tags, "assignedUserId" in runPayload(S(), { ...app, fub_stage: "Cold Rental Lead 1 month Hold" })], [["Application Received"], false]);

  const runTag = (rt, search, settings = S()) => {
    const $ = (n) => { if (n !== "FUB - Search Existing Person") throw new Error(`unexpected ${n}`); return { item: { json: search } }; };
    const $items = (n) => { if (n !== "Read Settings") throw new Error(`unexpected $items ${n}`); return settings; };
    return new Function("$json", "$", "$items", "console", tagJs)(rt, $, $items, { log: () => {} }).json;
  };
  const people = (tags) => ({ people: [{ id: 3100, tags }, { id: 3101, tags: ["Other"] }] });
  let o = runTag({ person_id: "3100", is_existing: true }, people(["Ladson", "29456"]));
  eq("B5 existing match: needs_tag", o.needs_tag, true);
  eq("B6 existing tags preserved + new appended (PUT replaces the array)", o.tags, ["Ladson", "29456", "Application Received"]);
  eq("B7 picks the matched person by id, not people[0]", runTag({ person_id: "3101", is_existing: true }, people(["Ladson"])).tags, ["Other", "Application Received"]);
  o = runTag({ person_id: "3100", is_existing: true }, people(["application received "]));
  eq("B8 already tagged (case-insensitive) -> no write", [o.needs_tag, o.reason], [false, "already_tagged"]);
  eq("B9 new-person branch -> no PUT (tagged at create)", runTag({ person_id: "3200", is_existing: false }, people([])).reason, "new_person_tagged_at_create");
  eq("B10 tags unreadable -> no write on a guess", runTag({ person_id: "3100", is_existing: true }, { people: [{ id: 3100 }] }).reason, "current_tags_unreadable");
  eq("B11 person missing from search -> no write", runTag({ person_id: "3999", is_existing: true }, people([])).needs_tag, false);
  eq("B12 setting empty -> off", runTag({ person_id: "3100", is_existing: true }, people([]), S({ zillow_application_tag: "" })).reason, "disabled");
  eq("B13 bad id -> no write (gotcha 17)", runTag({ person_id: "", is_existing: true }, people([])).reason, "no_person_id");

  if (!JS) {
    const wf = await getWorkflow("X1lih7X05rpnTPmb");
    const outs = (src, br = 0) => ((wf.connections[src]?.main ?? [])[br] ?? []).map((c) => c.node).sort();
    const node = (n) => wf.nodes.find((x) => x.name === n);
    eq("B14 Build Review Task -> both IFs + Build Application Tag", outs("Build Review Task"), ["Application Tag Needed?", "Assign Needed?", "Task Needed?"].map((x) => x === "Application Tag Needed?" ? "Build Application Tag" : x).sort());
    eq("B15 Build Application Tag -> Application Tag Needed?", outs("Build Application Tag"), ["Application Tag Needed?"]);
    eq("B16 IF true -> FUB - Tag Applicant, false terminal", [outs("Application Tag Needed?", 0), outs("Application Tag Needed?", 1)], [["FUB - Tag Applicant"], []]);
    eq("B17 nothing hangs off the PUT", outs("FUB - Tag Applicant"), []);
    eq("B18 PUT isolated", node("FUB - Tag Applicant")?.onError, "continueRegularOutput");
    eq("B19 PUT body is tags only (no id in body)", node("FUB - Tag Applicant")?.parameters?.jsonBody, "={{ JSON.stringify({ tags: $json.tags }) }}");
    eq("B20 Build Application Tag runs per item (gotchas 11/21)", node("Build Application Tag")?.parameters?.mode, "runOnceForEachItem");
    eq("B21 note fan-out unchanged (4 siblings)", outs("FUB - Add Note To Existing").length, 4);
  }
}

// ── C ────────────────────────────────────────────────────────────────────
async function sectionC() {
  section("C. Immediate Sends — booked showing moves the lead to Tenants Awaiting Showing");
  const build = await code("5LwTZS4dw5qmInL2", "Build Booked Stage Move", "build-booked-stage-move.js");
  const decide = await code("5LwTZS4dw5qmInL2", "Decide Booked Move", "decide-booked-move.js");
  const check = await code("5LwTZS4dw5qmInL2", "Check Booked Move", "check-booked-move.js");
  const S = (over = {}) => Object.entries({ stage_moves_enabled: "true", awaiting_showing_stage: "Tenants Awaiting Showing",
    booked_move_from_stages: "Tenant Inquiry Lead (Do Not Contact),Potential Tenant with Applications,Tenant Still Looking For Rental", ...over })
    .map(([key, value]) => ({ json: { key, value } }));
  const B = (over = {}) => ({ uid: "u1", category: "showing", isTest: false, personId: "3100", startTime: iso(20), endTime: iso(20.25), propertyAddress: "1 Test St", ...over });
  const runBuild = (b, settings = S()) => {
    const $ = (n) => { if (n !== "Classify & Build Row") throw new Error(`unexpected ${n}`); return { first: () => ({ json: b }) }; };
    return (new Function("$", "$input", "console", build)($, { all: () => settings }, { log: () => {} }) ?? []).map((i) => i.json);
  };
  let o = runBuild(B());
  eq("C1 showing with a person id -> one candidate", o.length, 1);
  eq("C2 candidate fields", o[0] && [o[0].person_id, o[0].target_stage], ["3100", "Tenants Awaiting Showing"]);
  eq("C3 kill switch off -> nothing", runBuild(B(), S({ stage_moves_enabled: "false" })).length, 0);
  eq("C4 kill switch missing -> nothing (fails closed)", runBuild(B(), S({ stage_moves_enabled: "" })).length, 0);
  eq("C5 consult -> never moved (owner lead)", runBuild(B({ category: "consult" })).length, 0);
  eq("C6 walkthrough -> never moved", runBuild(B({ category: "walkthrough" })).length, 0);
  eq("C7 test booking -> no move", runBuild(B({ isTest: true })).length, 0);
  eq("C8 bare link (no person id) -> no move, no matching by phone", runBuild(B({ personId: "" })).length, 0);
  eq("C9 garbage id -> no move (gotcha 17)", runBuild(B({ personId: "undefined" })).length, 0);
  eq("C10 showing already over -> no move", runBuild(B({ startTime: iso(-3), endTime: iso(-2.75) })).length, 0);

  const cand = runBuild(B())[0];
  const runDecide = (resp) => {
    const $ = (n) => { if (n !== "Build Booked Stage Move") throw new Error(`unexpected ${n}`); return { first: () => ({ json: cand }) }; };
    return (new Function("$", "$input", "console", decide)($, { first: () => ({ json: resp }) }, { log: () => {} }) ?? []).map((i) => i.json);
  };
  const P = (stage, tags = []) => ({ id: 3100, stage, tags });
  eq("C11 Inquiry stage -> move", runDecide(P("Tenant Inquiry Lead (Do Not Contact)")).length, 1);
  eq("C12 Applications stage (Zillow applicant) -> move", runDecide(P("Potential Tenant with Applications")).length, 1);
  eq("C13 records from_stage", runDecide(P("Potential Tenant with Applications"))[0]?.from_stage, "Potential Tenant with Applications");
  eq("C14 Cold -> left alone", runDecide(P("Cold Rental Lead 1 month Hold")).length, 0);
  eq("C15 PM Lead Onboarding (owner) -> left alone", runDecide(P("PM Lead Onboarding")).length, 0);
  eq("C16 Tenants Awaiting Move In (housed) -> left alone", runDecide(P("Tenants Awaiting Move In")).length, 0);
  eq("C17 already in target -> no write", runDecide(P("Tenants Awaiting Showing")).length, 0);
  eq("C18 trash tag in an allowed stage -> left alone", runDecide(P("Tenant Inquiry Lead (Do Not Contact)", ["Denied Credit"])).length, 0);
  eq("C19 wrong id -> no write (gotcha 17)", runDecide({ id: 999, stage: "Tenant Inquiry Lead (Do Not Contact)" }).length, 0);
  eq("C20 list-shaped response -> no write", runDecide({ people: [P("Tenant Inquiry Lead (Do Not Contact)")] }).length, 0);
  eq("C21 FUB error -> no write", runDecide({ error: { message: "500" } }).length, 0);
  eq("C22 stage compare is case/space-insensitive", runDecide(P("  tenant inquiry lead (do not contact) ")).length, 1);

  const decided = runDecide(P("Tenant Inquiry Lead (Do Not Contact)"))[0];
  const runCheck = (resp) => {
    const $ = (n) => { if (n !== "Decide Booked Move") throw new Error(`unexpected ${n}`); return { first: () => ({ json: decided }) }; };
    return (new Function("$", "$input", "console", check)($, { first: () => ({ json: resp }) }, { log: () => {} }) ?? []).map((i) => i.json);
  };
  eq("C23 successful PUT -> one note", runCheck({ id: 3100, stage: "Tenants Awaiting Showing" }).length, 1);
  ok("C24 note names both stages", /Tenant Inquiry Lead.*Tenants Awaiting Showing/.test(runCheck({ id: 3100, stage: "Tenants Awaiting Showing" })[0]?.note_body ?? ""));
  eq("C25 failed PUT -> no note claiming a move", runCheck({ error: { message: "400" } }).length, 0);

  if (!JS) {
    const wf = await getWorkflow("5LwTZS4dw5qmInL2");
    const outs = (src) => ((wf.connections[src]?.main ?? [])[0] ?? []).map((c) => c.node);
    const node = (n) => wf.nodes.find((x) => x.name === n);
    ok("C26 Read Settings (Immediate) keeps its 3 siblings and adds the move", ["Build Confirmation Email", "Build Nicole Immediate Email", "Build Confirmation SMS", "Build Booked Stage Move"].every((x) => outs("Read Settings (Immediate)").includes(x)) && outs("Read Settings (Immediate)").length === 4);
    eq("C27 chain", ["Build Booked Stage Move", "FUB - Get Person (Booked Move)", "Decide Booked Move", "FUB - Move To Awaiting Showing", "Check Booked Move"].map(outs),
      [["FUB - Get Person (Booked Move)"], ["Decide Booked Move"], ["FUB - Move To Awaiting Showing"], ["Check Booked Move"], ["FUB - Note Booked Move"]]);
    eq("C28 nothing hangs off the note", outs("FUB - Note Booked Move"), []);
    for (const n of ["FUB - Get Person (Booked Move)", "FUB - Move To Awaiting Showing", "FUB - Note Booked Move"]) eq(`C29 ${n} isolated`, node(n)?.onError, "continueRegularOutput");
    eq("C30 PUT body is the stage only", node("FUB - Move To Awaiting Showing")?.parameters?.jsonBody, "={{ JSON.stringify({ stage: $json.target_stage }) }}");
  }
}

const sections = { A: sectionA, B: sectionB, C: sectionC };
for (const [k, fn] of Object.entries(sections)) if (want(k)) {
  try { await fn(); } catch (e) { fails.push(`${k} crashed: ${e.message}`); }
}
console.log(`\n${fails.length ? "✗ " + fails.length + " FAILED" : "✓ ALL PASS"} — ${pass} passed`);
for (const f of fails) console.log("  FAIL " + f);
process.exitCode = fails.length ? 1 : 0;
