#!/usr/bin/env node
/**
 * Verifier for ALERT_EMAIL_MARKER — the staff-alert email branches.
 *
 *   node scripts/alert-email-verify.mjs              # LIVE deployed code + graph
 *   node scripts/alert-email-verify.mjs --js <dir>   # code from n8n-add-alert-emails.mjs --emit-js
 *
 * Sends nothing, writes nothing. Runs each email build node's jsCode against
 * synthetic upstream data with stubbed `$` / `$items`, and (live mode) asserts
 * the wiring: every email branch is a PARALLEL terminal sibling of the SMS path,
 * the Gmail node is plain text with onError, and the shared helper is
 * byte-identical in all five nodes (the error workflow included). The error
 * workflow's own behaviour is covered by error-workflow-verify.mjs section E.
 */
import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { TARGETS } from "./n8n-add-alert-emails.mjs";
import { ALERT_EMAIL_HELPER_JS } from "./alert-email-helper.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim(); const i = t.indexOf("=");
    if (!t || t.startsWith("#") || i === -1) continue;
    process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}
const JS_IDX = process.argv.indexOf("--js");
const JS_DIR = JS_IDX === -1 ? null : process.argv[JS_IDX + 1];
const BASE = "https://automation.rentingfreedom.com/api/v1";
const api = async (p) => {
  const r = await fetch(BASE + p, { headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY } });
  if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`);
  return r.json();
};

let pass = 0; const failures = [];
const ok = (label, cond, detail = "") => { if (cond) { pass++; return true; } failures.push(`${label}${detail ? `  — ${detail}` : ""}`); return false; };

const jsonBlock = (body) => {
  const m = String(body ?? "").match(/---RF-ALERT-JSON---\s*([\s\S]*?)\s*---END-RF-ALERT-JSON---/);
  if (!m) return null; try { return JSON.parse(m[1]); } catch { return null; }
};

// Every email any section produces, for the wrap-safety check in section G.
const produced = [];

// Run a build node. `named` maps node name -> array of json items.
function run(js, inputItems, named = {}) {
  const wrap = (arr) => (arr ?? []).map((json) => ({ json }));
  const $ = (n) => {
    if (!(n in named)) throw new Error(`unstubbed node reference $('${n}')`);
    const items = wrap(named[n]);
    return { all: () => items, first: () => items[0], item: items[0] };
  };
  const $items = (n) => { if (!(n in named)) throw new Error(`unstubbed $items('${n}')`); return wrap(named[n]); };
  const input = wrap(inputItems);
  const $input = { all: () => input, first: () => input[0] };
  const logs = [];
  const fn = new Function("$input", "$", "$items", "$workflow", "$execution", "console", js);
  const out = fn($input, $, $items, { id: "WF_STUB", name: "stub" }, { id: "EXEC_STUB" }, { log: (...a) => logs.push(a.join(" ")) });
  for (const e of out ?? []) if (e?.json?.message) produced.push(e.json);
  return { out: out ?? [], logs };
}

const START = new Date(Date.now() + 90 * 60000).toISOString();

async function main() {
  console.log("═".repeat(72));
  console.log(`ALERT EMAIL VERIFY — ${JS_DIR ? `local js: ${JS_DIR}` : "LIVE deployed code"}`);
  console.log("═".repeat(72));

  const code = {}; const live = {};
  for (const t of TARGETS) {
    if (JS_DIR) {
      const p = resolve(JS_DIR, `${t.build}.js`);
      code[t.build] = existsSync(p) ? readFileSync(p, "utf8") : null;
    } else {
      const w = await api(`/workflows/${t.wfId}`);
      live[t.wfId] = w;
      code[t.build] = w.nodes.find((n) => n.name === t.build)?.parameters?.jsCode ?? null;
    }
    ok(`A0  ${t.build}: code present`, !!code[t.build]);
  }

  // ── A. graph (live only) ────────────────────────────────────────────────
  if (!JS_DIR) {
    console.log("\nA. Wiring");
    for (const t of TARGETS) {
      const w = live[t.wfId]; const by = Object.fromEntries(w.nodes.map((n) => [n.name, n]));
      const outs = (w.connections[t.anchor]?.main?.[0] ?? []).map((c) => c.node);
      ok(`A1  ${t.label}: ${t.anchor} feeds the SMS path AND the email branch, in parallel`,
         JSON.stringify(outs) === JSON.stringify([t.sms, t.build]), JSON.stringify(outs));
      ok(`A2  ${t.label}: ${t.build} -> ${t.send} only`,
         JSON.stringify((w.connections[t.build]?.main?.[0] ?? []).map((c) => c.node)) === JSON.stringify([t.send]));
      ok(`A3  ${t.label}: ${t.send} is terminal`, !(w.connections[t.send]?.main?.flat() ?? []).length);
      const feeders = Object.entries(w.connections).filter(([, v]) => (v.main ?? []).flat().some((c) => c?.node === t.sms)).map(([k]) => k);
      ok(`A4  ${t.label}: ${t.sms} is still fed ONLY by ${t.anchor} (nothing inserted in front)`,
         JSON.stringify(feeders) === JSON.stringify([t.anchor]), JSON.stringify(feeders));
      const g = by[t.send];
      ok(`A5  ${t.label}: Gmail, plain text, to $json.to, onError continue`,
         g?.type === "n8n-nodes-base.gmail" && g?.parameters?.emailType === "text" &&
         String(g?.parameters?.sendTo).includes("$json.to") && g?.onError === "continueRegularOutput", JSON.stringify(g?.parameters));
      ok(`A6  ${t.label}: Gmail uses the estate's Gmail credential`, g?.credentials?.gmailOAuth2?.id === "8F2JkQuOKIKFO18Z");
      ok(`A7  ${t.label}: build node has onError continue`, by[t.build]?.onError === "continueRegularOutput");
      ok(`A8  ${t.label}: workflow still active with the alarm attached`,
         w.active === true && w.settings?.errorWorkflow === "zvwMJSOZBwqVM8Lo");
    }
    if (TARGETS.some((t) => t.wfId === "3hGnl6mPnu2AMbZ1")) {
      const t = TARGETS.find((x) => x.wfId === "3hGnl6mPnu2AMbZ1"); const w = live[t.wfId];
      const by = Object.fromEntries(w.nodes.map((n) => [n.name, n]));
      ok("A9  Cal Cron: email branch sits ABOVE Mark Step Failed (v1 runs it before the loop advances)",
         by[t.build]?.position?.[1] < by["Mark Step Failed"]?.position?.[1]);
      ok("A10 Cal Cron: email branch does NOT rejoin Loop Back (that would skip a step)",
         !Object.entries(w.connections).some(([k, v]) => (k === t.build || k === t.send) &&
           (v.main ?? []).flat().some((c) => c?.node === "Loop Back")));
    }
    const err = await api("/workflows/zvwMJSOZBwqVM8Lo");
    const errJs = err.nodes.find((n) => n.name === "Build Alert Email")?.parameters?.jsCode ?? "";
    ok("A11 the shared helper is byte-identical in the error workflow's email node", errJs.includes(ALERT_EMAIL_HELPER_JS));
  }
  for (const t of TARGETS) {
    ok(`A12 ${t.build}: carries the shared helper byte-for-byte`, String(code[t.build] ?? "").includes(ALERT_EMAIL_HELPER_JS));
  }

  // ── B. Missed code ─────────────────────────────────────────────────────
  console.log("\nB. Missed code email");
  {
    const js = code["Build Missed Code Email"];
    const findings = [
      { uid: "UID_A", kind: "no_phone", window: "UPCOMING", start_time: START, startMs: Date.parse(START),
        property: "109 Larkspur Drive", who: "Erica Test", phone: "", showings_status: "scheduled" },
      { uid: "UID_B", kind: "no_showings_row", window: "UPCOMING", start_time: START, startMs: Date.parse(START),
        property: "5815 Hume", who: "Pat Lead", phone: "+18035550100", showings_status: "(no row)" },
    ];
    const sms = ["+18434945244", "+18038047847"].map((phone) => ({ phone, from_number: "+18548886242",
      message: "RF MISSED ACCESS CODE - 2 issue(s)\n...", finding_count: 2, findings }));
    const named = {
      "Read Cal Bookings": [
        { booking_uid: "UID_A", invitee_name: "Erica Test", invitee_email: "e@x.com", invitee_phone: "", fub_person_id: "",
          created_at: "2026-11-04T14:00:00.000Z", reconfirm_token: "SECRET_TOKEN" },
        { booking_uid: "UID_B", invitee_name: "Pat Lead", invitee_email: "p@x.com", invitee_phone: "+18035550100", fub_person_id: "3001",
          created_at: "2026-11-03T14:00:00.000Z" },
      ],
      "Read Showings": [
        { booking_uid: "UID_A", status: "scheduled", populife_lock_id: "L123", person_phone: "", access_code: "4455" },
      ],
    };
    let r = null, threw = null;
    try { r = run(js, sms, named); } catch (e) { threw = e.message; }
    ok("B1  runs without throwing", threw === null, threw ?? "");
    const out = r?.out ?? [];
    ok("B2  ONE email PER FINDING (2 findings, 2 SMS recipients -> 2 emails)", out.length === 2, `${out.length}`);
    const a = out[0]?.json ?? {}, ja = jsonBlock(a.message);
    ok("B3  subject `[RF-ALERT] missed_code no_phone UID_A`", String(a.subject).startsWith("[RF-ALERT] missed_code no_phone UID_A"), a.subject);
    ok("B4  says the booking came via a plain link when fub_person_id is empty",
       String(a.message).includes("NONE - booked via a plain link") && ja?.data?.booked_via_plain_link === true);
    ok("B5  carries the Showings status and lock id", String(a.message).includes("status=scheduled") && String(a.message).includes("lock=L123"));
    ok("B6  carries the invitee email and created_at", String(a.message).includes("e@x.com") && String(a.message).includes("2026-11-04T14:00:00.000Z"));
    ok("B7  shows the showing time in ET", / ET\b/.test(String(a.message)));
    ok("B8  NEVER carries the door code or reconfirm token",
       !String(a.message).includes("4455") && !String(a.message).includes("SECRET_TOKEN") &&
       ja?.data?.showing?.access_code_present === true);
    const jb = jsonBlock(out[1]?.json?.message);
    ok("B9  the no-row finding has showing:null and fub id 3001",
       jb?.data?.showing === null && jb?.data?.fub_person_id === "3001", JSON.stringify(jb?.data)?.slice(0, 200));
    ok("B10 JSON names both SMS recipients", ja?.sms_recipients?.length === 2);
    ok("B11 addressed to andrew@compoundconsulting.ai", a.to === "andrew@compoundconsulting.ai");
    ok("B12 no findings -> no email", run(js, [], named).out.length === 0);
  }

  // ── C. Lockbox ─────────────────────────────────────────────────────────
  console.log("\nC. No-lockbox email");
  {
    const js = code["Build Lockbox Email"];
    const row = { booking_uid: "UID_L", property_key: "313-oakbend-street", property_address: "313 Oakbend Street",
      person_id: "2999", personId: "2999", person_name: "Kim Lead", person_email: "k@x.com", person_phone: "+18035550111",
      showing_time: START, status: "blocked_no_lockbox", populife_lock_id: "", access_code: "" };
    const sms = ["+18434945244", "+18038047847"].map((phone) => ({ phone, message: "RF ACTION NEEDED: ...", booking_uid: "UID_L" }));
    let r = null, threw = null;
    try { r = run(js, sms, { "Build Showing Row": [row] }); } catch (e) { threw = e.message; }
    ok("C1  runs without throwing", threw === null, threw ?? "");
    const e = r?.out?.[0]?.json ?? {};
    ok("C2  exactly one email for two SMS recipients", r?.out?.length === 1);
    ok("C3  subject `[RF-ALERT] no_lockbox UID_L`", String(e.subject).startsWith("[RF-ALERT] no_lockbox UID_L"), e.subject);
    ok("C4  carries property, lead and FUB id", String(e.message).includes("313 Oakbend Street") &&
       String(e.message).includes("Kim Lead") && String(e.message).includes("FUB person id: 2999"));
    ok("C5  JSON carries the parked showing row", jsonBlock(e.message)?.data?.showing?.status === "blocked_no_lockbox");
  }

  // ── D. Sheets unavailable ──────────────────────────────────────────────
  console.log("\nD. Sheets-unavailable email");
  {
    const js = code["Build Sheets-Unavailable Email"];
    const alert = { message: "RF ALERT: Google Sheets stayed unavailable ...", alert_phone: "+18038047847", from_number: "+18548886242",
      person_id: "3010", person_name: "Lee Lead", reason: "sheets_unavailable", sent_at: new Date().toISOString() };
    const named = {
      "FUB - Get Person": [{ people: [{ id: 3010, stage: "Tenant Inquiry Lead (Do Not Contact)", tags: [], phones: [{ value: "8035550122" }] }] }],
      "Check Guards": [{ reason: "sheets_unavailable", proceed: false }],
      "Retry Decision": [{ attempts_made: 3, should_retry: false }],
    };
    let r = null, threw = null;
    try { r = run(js, [alert], named); } catch (e) { threw = e.message; }
    ok("D1  runs without throwing", threw === null, threw ?? "");
    const e = r?.out?.[0]?.json ?? {}; const j = jsonBlock(e.message);
    ok("D2  subject `[RF-ALERT] sheets_unavailable person 3010`", String(e.subject).startsWith("[RF-ALERT] sheets_unavailable person 3010"), e.subject);
    ok("D3  carries stage, attempts and the guard reason",
       j?.data?.stage === "Tenant Inquiry Lead (Do Not Contact)" && j?.data?.retry_decision?.attempts_made === 3 &&
       j?.data?.guard_reason === "sheets_unavailable");
    ok("D4  includes the SMS text", String(e.message).includes("Google Sheets stayed unavailable"));
  }

  // ── E. Cal send failure ────────────────────────────────────────────────
  console.log("\nE. Cal send-failure email");
  {
    const js = code["Build Send-Failure Email"];
    const d = { booking_uid: "UID_C", step_key: "reminder_2h_sms", channel: "sms", recipient: "invitee", to: "+1555",
      invitee_name: "Max Lead", property_address: "12 Elm", event_category: "showing", range: "Cal Bookings!X5:Y5",
      errorMessage: "The 'To' number +1555 is not a valid phone number.", alertPhone: "+18038047847",
      alertMessage: "RF ALERT: reminder_2h_sms (sms) failed ..." };
    let r = null, threw = null;
    try { r = run(js, [d], {}); } catch (e) { threw = e.message; }
    ok("E1  runs without throwing (and references no other node)", threw === null, threw ?? "");
    const e = r?.out?.[0]?.json ?? {};
    ok("E2  subject `[RF-ALERT] cal_send_failure reminder_2h_sms UID_C`",
       String(e.subject).startsWith("[RF-ALERT] cal_send_failure reminder_2h_sms UID_C"), e.subject);
    ok("E3  carries the Twilio error", String(e.message).includes("is not a valid phone number"));
    const r2 = run(js, [{ ...d, alertPhone: "" }], {});
    const e2 = r2.out[0]?.json ?? {};
    ok("E4  an EMPTY alert phone still emails, and says no SMS was sent",
       r2.out.length === 1 && String(e2.message).includes("EMPTY - no SMS was sent") && jsonBlock(e2.message)?.sms_text === null);
  }

  // ── F. failure isolation ───────────────────────────────────────────────
  console.log("\nF. Isolation");
  for (const t of TARGETS) {
    let threw = null, out = null;
    // Garbage input and NO stubs: every named reference throws, and the
    // wrapper must turn that into [] rather than an exception.
    try { out = run(code[t.build], [{ junk: true }], {}).out; } catch (e) { threw = e.message; }
    ok(`F1  ${t.build}: a broken upstream never throws (returns [] or an email)`, threw === null && Array.isArray(out), threw ?? "");
  }

  // ── G. survives Gmail's hard wrap ──────────────────────────────────────
  // Gmail turns spaces into CRLF in text/plain bodies (observed on the first
  // live sample, 2026-11-04). Worst case: EVERY space becomes a line break.
  console.log("\nG. JSON block survives Gmail line-wrapping");
  ok("G0  sections B–E produced emails to check", produced.length >= 6, `${produced.length}`);
  for (const e of produced) {
    const wrapped = String(e.message).replace(/ /g, "\r\n");
    const j = jsonBlock(wrapped.replace(/\r\n/g, "\n"));
    ok(`G1  ${e.subject.slice(0, 60)}: JSON parses after every space is wrapped`, j?.schema === "rf-alert/1");
  }

  console.log("\n" + "─".repeat(72));
  if (!failures.length) { console.log(`✓ ${pass} assertions passed, 0 failures.`); return; }
  console.log(`✗ ${pass} passed, ${failures.length} FAILED:\n`);
  for (const f of failures) console.log(`   ✗ ${f}`);
  process.exitCode = 1;
}
await main();
