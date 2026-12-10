#!/usr/bin/env node
/**
 * Identity Verification Result Handler — normalise the phone before the
 * "we couldn't verify you" SMS, and stop a failed send from losing the result.
 * RESULT_HANDLER_PHONE_MARKER
 *
 *   node scripts/n8n-fix-result-handler-phone.mjs                  # dry run
 *   node scripts/n8n-fix-result-handler-phone.mjs --apply
 *   node scripts/n8n-fix-result-handler-phone.mjs --revert --apply
 *   node scripts/result-handler-phone-verify.mjs                   # verifier
 *
 * THE BUG (exec 83600, 2026-11-05, Alondra Perez Garcia, FUB 3062):
 * `Find Verification Row` rebuilt the phone from the Identity_Verifications row
 * with `if (!phone.startsWith("+")) phone = "+" + phone`. That only works for
 * rows the Identity GATE wrote (it stores +1-normalised, which Sheets saves as
 * 11 digits). Identity Reminders and Identity Restart log the RAW FUB phone —
 * 10 digits. Live tab 2026-11-05: 274/274 Gate rows are 11 digits, 511/511
 * reminder/restart rows are 10. So any FAILED Stripe result on a session minted
 * by a reminder or restart sent to "+8035391352" — Twilio 21211, the lead was
 * never told. The verified path never reads the phone and was unaffected.
 *
 * Change 1 — `Find Verification Row`: digits only; 10 digits -> "+1"+digits,
 *   anything else -> "+"+digits; empty stays empty. The SAME formula the Gate's
 *   `Check Guards` uses, so both writers' rows resolve identically.
 *
 * Change 2 — `Send Failed SMS`: onError continueRegularOutput. Before, a Twilio
 *   throw aborted the execution and `Update Verification Row - Failed` never ran,
 *   so the row stayed `pending` and Identity Reminders kept texting the lead.
 *   SAFE for that node: it reads ONLY `$('Find Verification Row')` by name, never
 *   $json (gotcha 12/19) — asserted below.
 *
 * Change 3 — new terminal node `Assert Failed SMS Sent` after the row update.
 *   onError alone would turn a failed send into a GREEN execution, and the
 *   error workflow (zvwMJSOZBwqVM8Lo) would never page anyone — the lead would be
 *   silently untold, the exact failure this fixes. So once the row is recorded,
 *   this node THROWS if the send errored, and the alarm still fires.
 */

import { readFileSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const WF = "PHSdCWhovdbFDHlX";
const MARKER = "RESULT_HANDLER_PHONE_MARKER";
const FIND = "Find Verification Row";
const SEND = "Send Failed SMS";
const UPDATE = "Update Verification Row - Failed";
const ASSERT = "Assert Failed SMS Sent";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-result-handler-phone");

export const OLD_PHONE = `let phone = String(match.phone || "");
if (phone && !phone.startsWith("+")) phone = "+" + phone;`;

export const NEW_PHONE = `// ── ${MARKER} ──
// The Gate logs "+1..." (Sheets keeps 11 digits); Identity Reminders and
// Identity Restart log the RAW FUB phone (10 digits). Prefixing "+" alone sent
// 10-digit rows to an invalid number (exec 83600, Twilio 21211). Same formula
// as the Gate's Check Guards: 10 digits -> +1, anything else -> +digits.
const phoneDigits = String(match.phone ?? "").replace(/\\D/g, "");
const phone = phoneDigits === "" ? ""
  : phoneDigits.length === 10 ? "+1" + phoneDigits
  : "+" + phoneDigits;`;

export const ASSERT_CODE = `// ── ${MARKER} ──
// Send Failed SMS carries onError: continueRegularOutput so that the row update
// above still runs (before, a Twilio throw left the row \`pending\` and Identity
// Reminders kept texting the lead). But continuing would make the execution
// GREEN and the error workflow would never page anyone — the lead would be
// silently untold. So, once the row is recorded, fail loudly here.
const sent = $("Send Failed SMS").first().json || {};
if (sent.error) {
  const g = $("Find Verification Row").first().json || {};
  const msg = typeof sent.error === "string" ? sent.error : (sent.error.message || JSON.stringify(sent.error));
  throw new Error(
    "Failed-verification SMS NOT delivered to " + (g.lead_name || "?") +
    " (FUB " + (g.lead_id || "?") + ", to " + (g.phone || "(empty)") + "): " + msg +
    ". Row " + (g.row_number || "?") + " recorded as " + (g.status || "?") +
    ". Staff must contact the lead."
  );
}
return [{ json: { failed_sms_sent: true, sid: sent.sid || "" } }];`;

// The forward transform, exported so the verifier can run the PATCHED code
// against the live workflow in memory before anything is pushed.
export function applyPatch(wf) {
  const find = wf.nodes.find((n) => n.name === FIND);
  const send = wf.nodes.find((n) => n.name === SEND);
  const update = wf.nodes.find((n) => n.name === UPDATE);
  const code = String(find.parameters.jsCode ?? "");
  if (!code.includes(MARKER)) {
    if (!code.includes(OLD_PHONE)) throw new Error(`"${FIND}" does not contain the expected phone lines`);
    find.parameters.jsCode = code.replace(OLD_PHONE, NEW_PHONE);
  }
  send.onError = "continueRegularOutput";
  if (!wf.nodes.some((n) => n.name === ASSERT)) {
    wf.nodes.push({
      id: "res-assert-failed-sms-sent", name: ASSERT, type: "n8n-nodes-base.code", typeVersion: 2,
      position: [update.position[0] + 224, update.position[1]],
      parameters: { jsCode: ASSERT_CODE },
    });
    wf.connections[UPDATE] = { main: [[{ node: ASSERT, type: "main", index: 0 }]] };
  }
  return wf;
}

const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const api = (p, init = {}) => fetch(BASE + p, {
  ...init, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init.headers ?? {}) },
});
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({
  name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))),
  staticData: w.staticData ?? null,
});
const die = (m) => { console.error("✗ " + m); process.exit(1); };

// Only run as a CLI (the verifier imports the constants above).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log("═".repeat(72));
  console.log(`RESULT HANDLER PHONE FIX${REVERT ? "  (REVERT)" : ""}${APPLY ? "" : "  (dry run)"}`);
  console.log("═".repeat(72));

  const wf = await (await api(`/workflows/${WF}`)).json();
  if (!wf.nodes) die("could not fetch the workflow.");
  console.log(`\n${wf.name}  active=${wf.active}  nodes=${wf.nodes.length}  errorWorkflow=${wf.settings?.errorWorkflow}`);

  const find = wf.nodes.find((n) => n.name === FIND);
  const send = wf.nodes.find((n) => n.name === SEND);
  const update = wf.nodes.find((n) => n.name === UPDATE);
  if (!find || !send || !update) die(`missing one of "${FIND}", "${SEND}", "${UPDATE}". Refusing.`);

  // Wiring the change depends on: Send -> Update, and Update terminal (or -> Assert).
  const out = (n) => (wf.connections?.[n]?.main ?? []).flat().map((c) => c.node);
  if (JSON.stringify(out(SEND)) !== JSON.stringify([UPDATE])) die(`"${SEND}" no longer feeds only "${UPDATE}" (${out(SEND)}). Refusing.`);
  const updOut = out(UPDATE);
  if (!(updOut.length === 0 || JSON.stringify(updOut) === JSON.stringify([ASSERT]))) die(`"${UPDATE}" has unexpected outputs (${updOut}). Refusing.`);

  // Gotcha 12/19: the update must not read the send's output, or onError would feed it Twilio's error object.
  const updParams = JSON.stringify(update.parameters);
  if (/\$json|\$input/.test(updParams)) die(`"${UPDATE}" reads $json/$input — continuing past a send error would corrupt it. Refusing.`);
  if (!updParams.includes(`$('${FIND}')`)) die(`"${UPDATE}" no longer reads "${FIND}" by name. Refusing.`);

  const code = String(find.parameters.jsCode ?? "");
  const patched = code.includes(MARKER);
  const hasAssert = wf.nodes.some((n) => n.name === ASSERT);
  const onErr = send.onError === "continueRegularOutput";
  console.log(`\nCurrent: phone patch=${patched}  ${SEND}.onError=${send.onError ?? "(none)"}  ${ASSERT} present=${hasAssert}`);

  if (!REVERT) {
    if (patched && onErr && hasAssert) { console.log("\n✓ already applied — nothing to do."); process.exit(0); }
    if (!patched && !code.includes(OLD_PHONE)) die(`"${FIND}" does not contain the expected phone lines. Refusing.`);
  } else {
    if (!patched && !onErr && !hasAssert) { console.log("\n✓ already reverted — nothing to do."); process.exit(0); }
  }

  console.log(REVERT
    ? `\nWill: restore the "+"-only phone repair; remove onError from "${SEND}"; delete "${ASSERT}".`
    : `\nWill: normalise 10-digit phones to +1 in "${FIND}"; set onError=continueRegularOutput on "${SEND}";\n      add "${ASSERT}" after "${UPDATE}" (throws if the send failed, so the alarm still fires).`);
  if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply."); process.exit(0); }

  mkdirSync(BACKUP_DIR, { recursive: true });
  const backupPath = `${BACKUP_DIR}/${WF}.json`;
  if (!REVERT && !existsSync(backupPath)) {
    writeFileSync(backupPath, JSON.stringify(wf, null, 2));
    console.log(`\n✓ backup written to n8n/BEFORE-result-handler-phone/${WF}.json`);
  } else if (!REVERT) console.log(`\n· backup already exists, not overwriting`);

  if (!REVERT) {
    applyPatch(wf);
  } else {
    if (patched) {
      if (!code.includes(NEW_PHONE)) die(`"${FIND}" marker present but block differs from this script's. Refusing to guess.`);
      find.parameters.jsCode = code.replace(NEW_PHONE, OLD_PHONE);
    }
    delete send.onError;
    wf.nodes = wf.nodes.filter((n) => n.name !== ASSERT);
    delete wf.connections[ASSERT];
    delete wf.connections[UPDATE];
  }

  const res = await api(`/workflows/${WF}`, { method: "PUT", body: JSON.stringify(putBody(wf)) });
  if (!res.ok) {
    console.error(`✗ PUT failed ${res.status}: ${await res.text()}`);
    die(`gotcha 22: a failed PUT may STILL have saved. Re-fetch before concluding otherwise.`);
  }
  console.log(`✓ PUT ok`);

  const after = await (await api(`/workflows/${WF}`)).json();
  const aFind = after.nodes.find((n) => n.name === FIND);
  const aSend = after.nodes.find((n) => n.name === SEND);
  const aAssert = after.nodes.some((n) => n.name === ASSERT);
  console.log(`\nRe-fetched: phone patch=${String(aFind.parameters.jsCode).includes(MARKER)}  onError=${aSend.onError ?? "(none)"}  ${ASSERT}=${aAssert}  active=${after.active}  errorWorkflow=${after.settings?.errorWorkflow}`);
  if (after.active !== wf.active) console.error(`⚠ active changed: ${wf.active} -> ${after.active}`);
  if (after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) console.error(`⚠ errorWorkflow changed!`);
}
