#!/usr/bin/env node
/**
 * Verifier for BLANK_CODE_GUARD_MARKER (scripts/n8n-add-blank-code-guard.mjs).
 * Read-only: pulls the LIVE workflows, runs their real jsCode against stubs,
 * sends nothing, writes nothing.
 *
 *   A  graph + config, both workflows: Build SMS -> Code Missing? -> Send only
 *      on false; the true branch never reaches Twilio; Mark/Fail wiring
 *   B  the live Build SMS nodes + the IF expression: the real Populife 920
 *      response (108 Prospect Way) routes to "missing"; a real code does not;
 *      the reuse branch does not
 *   C  the true-branch nodes: Fail throws (that is the page), Log returns []
 *   D  Find Ready Showings (live): a blocked_code_failed row is inert; a row the
 *      Created path skipped is still ready, so the cron retries it
 *   E  Find Missed Codes (live sweep): a blocked_code_failed upcoming showing is
 *      a finding
 *
 *   node scripts/blank-code-guard-verify.mjs
 */

import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { MISSING_EXPR, BLOCKED_STATUS } from "./n8n-add-blank-code-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const get = async (id) => (await fetch(`${BASE}/workflows/${id}`, { headers: { "X-N8N-API-KEY": KEY } })).json();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "  ✓" : "  ✗"} ${label}${cond || !extra ? "" : "  — " + extra}`); };
const section = (s) => console.log(`\n${s}`);
const tryRun = (label, f) => { try { return f(); } catch (e) { ok(label + " (crashed)", false, e.message); return undefined; } };

const [dispatch, handler, sweep] = await Promise.all(["ztUEx7Htu620SLbj", "gR6FWXMcc08ps8LT", "PKdaOsoHatbuRTfZ"].map(get));
const node = (wf, n) => wf.nodes.find((x) => x.name === n);
const outs = (wf, n, b = 0) => (wf.connections[n]?.main?.[b] || []).map((c) => c.node);
// Every node reachable from `start` (all branches).
function reach(wf, start) {
  const seen = new Set(), q = [start];
  while (q.length) { const n = q.shift(); for (const br of wf.connections[n]?.main || []) for (const c of br || []) if (!seen.has(c.node)) { seen.add(c.node); q.push(c.node); } }
  return seen;
}
const evalExpr = (expr, $json) => new Function("$json", `return (${expr.replace(/^=\{\{/, "").replace(/\}\}$/, "")});`)($json);
const runJs = (js, $) => new Function("$", "$input", "$getWorkflowStaticData", "console", js)($, undefined, () => ({}), { log() {} });

// ── A. graph ───────────────────────────────────────────────────────────
for (const [wf, sfx, trueNode] of [[dispatch, "Cron", "Mark Code Failed (Cron)"], [handler, "Created", "Log Code Missing (Created)"]]) {
  section(`A. ${wf.name}`);
  const build = `Build SMS (${sfx})`, iff = `Code Missing? (${sfx})`, send = `Send Access Code SMS (${sfx})`;
  ok(`A1 ${wf.name}: active, errorWorkflow attached`, wf.active && wf.settings?.errorWorkflow === "zvwMJSOZBwqVM8Lo");
  ok(`A2 ${build} feeds ONLY ${iff}`, JSON.stringify(outs(wf, build)) === JSON.stringify([iff]), JSON.stringify(outs(wf, build)));
  const ifN = node(wf, iff);
  ok(`A3 ${iff} uses the builder's condition`, ifN?.parameters?.conditions?.conditions?.[0]?.leftValue === MISSING_EXPR);
  ok(`A4 ${iff} [false] -> ${send} only`, JSON.stringify(outs(wf, iff, 1)) === JSON.stringify([send]));
  ok(`A5 ${iff} [true] -> ${trueNode} only`, JSON.stringify(outs(wf, iff, 0)) === JSON.stringify([trueNode]));
  // The safety property itself: from the true branch, no Twilio node is reachable.
  const fromTrue = new Set([trueNode, ...reach(wf, trueNode)]);
  const twilio = wf.nodes.filter((n) => n.type.endsWith(".twilio")).map((n) => n.name);
  // Not vacuous pre-fix: there Build SMS fed the Twilio node directly.
  ok(`A6 Build SMS never feeds Twilio directly, and no Twilio node is reachable on the missing-code branch`,
    ifN && !outs(wf, build).some((n) => twilio.includes(n)) && !twilio.some((t) => fromTrue.has(t)), [...outs(wf, build), ...fromTrue].join(","));
  ok(`A7 ${send} still reads $json (an IF passes Build SMS items through)`,
    node(wf, send)?.parameters?.to === "={{ $json.phone }}" && node(wf, send)?.parameters?.message === "={{ $json.message }}");
}
{
  const mark = node(dispatch, "Mark Code Failed (Cron)"), ref = node(dispatch, "Update Showings Row (Cron)");
  const v = mark?.parameters?.columns?.value || {};
  ok("A8 Mark Code Failed writes status blocked_code_failed, keyed on booking_uid", v.status === BLOCKED_STATUS &&
    JSON.stringify(mark?.parameters?.columns?.matchingColumns) === '["booking_uid"]' && /Find Ready Showings/.test(v.booking_uid || ""));
  ok("A9 Mark Code Failed touches ONLY booking_uid/status/updated_at", JSON.stringify(Object.keys(v).sort()) === '["booking_uid","status","updated_at"]');
  ok("A10 Mark Code Failed has columns.schema (gotcha 13)", (mark?.parameters?.columns?.schema || []).length === 3);
  ok("A11 Mark Code Failed copies the credential of the node already writing Showings (gotcha 22)",
    JSON.stringify(mark?.credentials) === JSON.stringify(ref?.credentials) && mark?.parameters?.authentication === ref?.parameters?.authentication);
  ok("A12 Mark Code Failed -> Fail: No Access Code (Cron), and Fail is terminal",
    JSON.stringify(outs(dispatch, "Mark Code Failed (Cron)")) === '["Fail: No Access Code (Cron)"]' && !dispatch.connections["Fail: No Access Code (Cron)"]);
  ok("A13 Mark Code Failed has onError continue, so a failed mark still pages", mark?.onError === "continueRegularOutput");
  ok("A14 Log Code Missing (Created) is terminal", !handler.connections["Log Code Missing (Created)"]);
}

// ── B. live Build SMS + condition ─────────────────────────────────────
section("B. live Build SMS nodes -> Code Missing?");
const POPULIFE_920 = { success: false, code: 920, msg: "LockId is invalid", data: null };   // exec 119335, verbatim
const POPULIFE_OK = { success: true, code: 200, data: { keyboardPwd: "48213907", keyboardPwdId: 555 } };
const settingsRows = [
  { key: "access_code_sms_template", value: "Hi {{first_name}}, your code for {{address}} is: {{code}}. {{valid_window}}" },
  { key: "from_number", value: "+18548886242" }, { key: "sms_footer", value: "" },
];
const showingIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();
const baseRow = { booking_uid: "uid-verify", property_key: "108-prospect-way", property_address: "108 Prospect Way",
  person_name: "Test Lead", person_phone: "+18035550100", showing_time: showingIso, populife_lock_id: "260500777" };
const all = (arr) => ({ all: () => arr.map((json) => ({ json })), first: () => ({ json: arr[0] }) });

function cronBuild(populife, rowExtra = {}) {
  const js = node(dispatch, "Build SMS (Cron)").parameters.jsCode;
  const row = { ...baseRow, smsTemplate: settingsRows[0].value, fromNumber: "+18548886242", populifeLockId: "260500777", ...rowExtra };
  return runJs(js, (n) => {
    if (n === "Calc Code Window (Cron)") return all([row]);
    if (n === "Read Settings (Cron)") return all(settingsRows);
    if (n === "Populife - Generate Code (Cron)") { if (!populife) throw new Error("Generate Code referenced on reuse branch"); return all([populife]); }
    throw new Error("unstubbed node " + n);
  })[0].json;
}
function createdBuild(populife) {
  const js = node(handler, "Build SMS (Created)").parameters.jsCode;
  return runJs(js, (n) => {
    if (n === "Build Showing Row") return all([{ ...baseRow, status: "scheduled" }]);
    if (n === "Populife - Generate Code (Created)") return all([populife]);
    if (n === "Read Settings (Code Gen)") return all(settingsRows);
    if (n === "Calc Code Window (Created)") return all([{ startDate: "x", endDate: "y" }]);
    throw new Error("unstubbed node " + n);
  })[0].json;
}
const missing = (j) => evalExpr(MISSING_EXPR, j) === true;
let o;
o = tryRun("B1", () => cronBuild(POPULIFE_920)); if (o) {
  ok("B1 cron: Populife 920 -> code is blank (the incident)", o.code === "", JSON.stringify(o.code));
  ok("B2 cron: ... and Code Missing? routes it to the guard", missing(o));
}
o = tryRun("B3", () => cronBuild(POPULIFE_OK)); if (o) ok("B3 cron: a real code passes to Send", o.code === "48213907" && !missing(o));
o = tryRun("B4", () => cronBuild(null, { access_code: "48213907" })); if (o) ok("B4 cron: reuse branch (code already on row) passes to Send", !missing(o));
o = tryRun("B5", () => cronBuild({ success: true, data: { keyboardPwd: "   " } })); if (o) ok("B5 cron: whitespace-only code is treated as missing", missing(o));
o = tryRun("B6", () => createdBuild(POPULIFE_920)); if (o) ok("B6 created: Populife 920 -> routed to the guard", o.code === "" && missing(o));
o = tryRun("B7", () => createdBuild(POPULIFE_OK)); if (o) ok("B7 created: a real code passes to Send", !missing(o));
ok("B8 the expression is not vacuous: numeric code 0 is NOT missing", evalExpr(MISSING_EXPR, { code: 0 }) === false);
ok("B9 undefined code is missing", evalExpr(MISSING_EXPR, {}) === true);

// ── C. true-branch nodes ──────────────────────────────────────────────
section("C. true-branch nodes");
{
  const js = node(dispatch, "Fail: No Access Code (Cron)")?.parameters?.jsCode || "";
  let err = null;
  try { runJs(js, (n) => {
    if (n === "Build SMS (Cron)") return all([{ ...baseRow, code: "", populifeLockId: "260500777" }]);
    if (n === "Populife - Generate Code (Cron)") return all([POPULIFE_920]);
    throw new Error("unstubbed node " + n);
  }); } catch (e) { err = e; }
  ok("C1 Fail node throws (the throw is what pages staff)", !!err && !/unstubbed/.test(err.message), err?.message);
  ok("C2 ... naming the booking, the Populife error and the lock id", !!err && err.message.includes("uid-verify") && err.message.includes("920") && err.message.includes("260500777"));
  ok("C3 ... and saying the lead was NOT texted", !!err && /NOT texted/.test(err.message));
  let err2 = null;
  try { runJs(js, (n) => { if (n === "Build SMS (Cron)") return all([{ ...baseRow, code: "" }]); throw new Error("did not execute"); }); } catch (e) { err2 = e; }
  ok("C4 Fail node still throws its own message if Generate Code did not run", !!err2 && /NO DOOR CODE/.test(err2.message), err2?.message);

  const logJs = node(handler, "Log Code Missing (Created)")?.parameters?.jsCode || "";
  const r = tryRun("C5", () => runJs(logJs, (n) => {
    if (n === "Build SMS (Created)") return all([{ ...baseRow, code: "" }]);
    if (n === "Populife - Generate Code (Created)") return all([POPULIFE_920]);
    throw new Error("unstubbed node " + n);
  }));
  ok("C5 Log Code Missing (Created) returns [] without throwing", Array.isArray(r) && r.length === 0);
}

// ── D. dispatch selection ─────────────────────────────────────────────
section("D. Find Ready Showings (live)");
{
  const js = node(dispatch, "Find Ready Showings").parameters.jsCode;
  const run = (rows) => new Function("$input", "console", js)({ all: () => rows.map((json) => ({ json })) }, { log() {} })[0].json;
  const blocked = { ...baseRow, status: BLOCKED_STATUS, code_sent_2h_at: "", code_sent_1h_at: "" };
  const r1 = tryRun("D1", () => run([blocked]));
  ok("D1 a blocked_code_failed row is NOT picked (cannot head the one-per-tick queue)", r1 && r1.hasReady === false);
  const skipped = { ...baseRow, status: "scheduled", code_sent_2h_at: "", code_sent_1h_at: "", access_code: "" };
  const r2 = tryRun("D2", () => run([skipped]));
  ok("D2 a row the Created path skipped is still ready -> the cron retries Populife", r2 && r2.hasReady === true && r2.booking_uid === "uid-verify");
  const r3 = tryRun("D3", () => run([blocked, { ...skipped, booking_uid: "uid-other", showing_time: new Date(Date.now() + 100 * 60000).toISOString() }]));
  ok("D3 a blocked row does not starve the next showing", r3 && r3.booking_uid === "uid-other");
}

// ── E. sweep ──────────────────────────────────────────────────────────
section("E. Find Missed Codes (live sweep)");
{
  const js = node(sweep, "Find Missed Codes").parameters.jsCode;
  const start = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const res = tryRun("E1", () => new Function("$", "$getWorkflowStaticData", "console", js)((n) => {
    if (n === "Read Settings") return all([{ key: "missed_code_sweep_enabled", value: "true" }]);
    if (n === "Read Cal Bookings") return all([{ booking_uid: "uid-verify", event_category: "showing", is_test: "false", status: "scheduled", start_time: start, invitee_name: "Test Lead", property_address: "108 Prospect Way" }]);
    if (n === "Read Showings") return all([{ ...baseRow, showing_time: start, status: BLOCKED_STATUS }]);
    throw new Error("unstubbed node " + n);
  }, () => ({}), { log() {} }));
  const text = JSON.stringify(res || []);
  ok("E1 an upcoming blocked_code_failed showing is a sweep finding", text.includes("blocked:" + BLOCKED_STATUS) || (text.includes("uid-verify") && text.includes(BLOCKED_STATUS)), text.slice(0, 300));
}

console.log(`\n${fail ? "✗" : "✓"} ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
