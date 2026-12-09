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

const sections = { A: sectionA };
for (const [k, fn] of Object.entries(sections)) if (want(k)) {
  try { await fn(); } catch (e) { fails.push(`${k} crashed: ${e.message}`); }
}
console.log(`\n${fails.length ? "✗ " + fails.length + " FAILED" : "✓ ALL PASS"} — ${pass} passed`);
for (const f of fails) console.log("  FAIL " + f);
process.exitCode = fails.length ? 1 : 0;
