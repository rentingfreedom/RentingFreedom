#!/usr/bin/env node
/**
 * Verifier for RESULT_HANDLER_PHONE_MARKER (n8n-fix-result-handler-phone.mjs).
 *
 *   node scripts/result-handler-phone-verify.mjs              # the LIVE workflow
 *   node scripts/result-handler-phone-verify.mjs --simulate   # live + the patch applied in memory
 *   node scripts/result-handler-phone-verify.mjs --from <wf.json>   # any saved copy (e.g. the backup — must go RED)
 *
 * Runs the deployed jsCode of `Find Verification Row` and `Assert Failed SMS Sent`
 * against stubbed inputs, and asserts the config/graph the fix depends on.
 * Sends nothing, writes nothing.
 */
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { applyPatch } from "./n8n-fix-result-handler-phone.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const fromIdx = process.argv.indexOf("--from");
let wf;
if (fromIdx > -1) wf = JSON.parse(readFileSync(process.argv[fromIdx + 1], "utf8"));
else {
  const r = await fetch("https://automation.rentingfreedom.com/api/v1/workflows/PHSdCWhovdbFDHlX",
    { headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY } });
  wf = await r.json();
  if (process.argv.includes("--simulate")) applyPatch(wf);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  — " + extra : "")); }
};
const node = (n) => wf.nodes.find((x) => x.name === n);
const out = (n) => (wf.connections?.[n]?.main ?? []).flat().map((c) => c.node);

// Run a Code node's jsCode with named-node stubs. Returns { items } or { error }.
function run(code, named) {
  const $ = (n) => {
    if (!(n in named)) throw new Error("unstubbed node " + n);
    const items = named[n];
    return { first: () => items[0], all: () => items, item: items[0] };
  };
  const $items = (n) => $(n).all();
  try { return { items: new Function("$", "$items", code)($, $items) }; }
  catch (e) { return { error: e }; }
}

// ── A. Find Verification Row: phone normalisation ─────────────────────────
console.log("\nA. Find Verification Row — phone normalisation");
const findCode = String(node("Find Verification Row")?.parameters?.jsCode ?? "");
ok("A0 carries RESULT_HANDLER_PHONE_MARKER", findCode.includes("RESULT_HANDLER_PHONE_MARKER"));
const phoneFor = (stored) => {
  const r = run(findCode, {
    Webhook: [{ json: { body: { session_id: "vs_test", status: "requires_input" } } }],
    "Read Identity Verifications": [{ json: { session_id: "vs_test", phone: stored, lead_id: 1, lead_name: "T Est", row_number: 9 } }],
    "Read Settings": [{ json: { key: "from_number", value: "+18548886242" } }],
  });
  return r.error ? "THREW: " + r.error.message : r.items[0].json.phone;
};
const cases = [
  ["A1 10-digit number (reminder/restart row, exec 83600)", 8035391352, "+18035391352"],
  ["A2 10-digit string", "8035391352", "+18035391352"],
  ["A3 11-digit number (Gate row, Sheets stripped the +)", 18035391352, "+18035391352"],
  ["A4 already E.164", "+18035391352", "+18035391352"],
  ["A5 formatted FUB value", "(803) 539-1352", "+18035391352"],
  ["A6 empty stays empty (not a bare '+')", "", ""],
  ["A7 missing stays empty", undefined, ""],
  ["A8 non-US E.164 kept", "+447700900123", "+447700900123"],
];
for (const [name, input, want] of cases) { const got = phoneFor(input); ok(name, got === want, `got ${JSON.stringify(got)}`); }

// ── B. Send Failed SMS isolation + graph ──────────────────────────────────
console.log("\nB. Failed-send isolation and wiring");
ok("B1 Send Failed SMS onError = continueRegularOutput", node("Send Failed SMS")?.onError === "continueRegularOutput");
ok("B2 Send Failed SMS -> Update Verification Row - Failed (only)", JSON.stringify(out("Send Failed SMS")) === JSON.stringify(["Update Verification Row - Failed"]));
const upd = JSON.stringify(node("Update Verification Row - Failed")?.parameters ?? {});
ok("B3 Update row reads no $json/$input (gotcha 12/19)", !/\$json|\$input/.test(upd));
ok("B4 Update row has no onError (a Sheets failure still fails loudly)", !node("Update Verification Row - Failed")?.onError);
ok("B5 Update -> Assert Failed SMS Sent", JSON.stringify(out("Update Verification Row - Failed")) === JSON.stringify(["Assert Failed SMS Sent"]));
ok("B6 Assert is terminal", out("Assert Failed SMS Sent").length === 0);
ok("B7 Assert has no onError (it must fail the execution)", node("Assert Failed SMS Sent") && !node("Assert Failed SMS Sent").onError);
ok("B8 errorWorkflow still the alarm", wf.settings?.errorWorkflow === "zvwMJSOZBwqVM8Lo");

// ── C. Assert node behaviour ──────────────────────────────────────────────
console.log("\nC. Assert Failed SMS Sent — behaviour");
const assertCode = String(node("Assert Failed SMS Sent")?.parameters?.jsCode ?? "");
const guard = { json: { lead_name: "Alondra Perez Garcia", lead_id: 3062, phone: "+18035391352", row_number: 779, status: "requires_input" } };
const failed = run(assertCode, { "Send Failed SMS": [{ json: { error: { message: "Invalid 'To' Phone Number" } } }], "Find Verification Row": [guard] });
ok("C1 send error -> THROWS (alarm fires)", !!failed.error);
ok("C2 thrown message names the lead and FUB id", !!failed.error && /Alondra/.test(failed.error.message) && /3062/.test(failed.error.message), failed.error?.message);
const strErr = run(assertCode, { "Send Failed SMS": [{ json: { error: "plain string error" } }], "Find Verification Row": [guard] });
ok("C3 string-shaped error also throws", !!strErr.error && /plain string error/.test(strErr.error.message));
const okSend = run(assertCode, { "Send Failed SMS": [{ json: { sid: "SM123", status: "queued" } }], "Find Verification Row": [guard] });
ok("C4 successful send -> no throw, one item", !okSend.error && okSend.items?.length === 1, okSend.error?.message);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
