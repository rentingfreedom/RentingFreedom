#!/usr/bin/env node
/**
 * BLANK_CODE_GUARD_MARKER (2026-12-09) — never text a lead an empty door code.
 *
 * Incident: 108 Prospect Way's lock id 260500777 is rejected by Populife with
 * HTTP 200 + `{"success":false,"code":920,"msg":"LockId is invalid","data":null}`
 * (Access Code Dispatch execs 119288 / 119335, Booking Handler 119376). Neither
 * Generate Code path checked for that, so `Build SMS` rendered `{{code}}` as ""
 * and the lead was texted "...is: ." — and the row was stamped `code_sent`, so
 * the Missed Access Code Sweep could not see it either.
 *
 * Fix: one IF directly in front of each access-code Twilio node, on the code
 * that Build SMS actually rendered (whatever the reason it is blank).
 *
 *   Access Code Dispatch (ztUEx7Htu620SLbj) — cron, immediate-dispatch webhook,
 *   and therefore the reschedule path (Booking Handler POSTs that webhook):
 *     Build SMS (Cron) -> Code Missing? (Cron)
 *        [false] -> Send Access Code SMS (Cron)                       (unchanged)
 *        [true]  -> Mark Code Failed (Cron)   status = blocked_code_failed
 *                -> Fail: No Access Code (Cron)  THROWS -> error workflow pages staff
 *
 *   Booking Handler (gR6FWXMcc08ps8LT) — the at-booking immediate send:
 *     Build SMS (Created) -> Code Missing? (Created)
 *        [false] -> Send Access Code SMS (Created)                    (unchanged)
 *        [true]  -> Log Code Missing (Created)   logs, returns [] (terminal)
 *   The row is left `scheduled` with empty window stamps, so the dispatch cron
 *   retries Populife within 5 minutes — one free retry for a transient — and
 *   if it is still blank there, the cron guard blocks and pages.
 *
 * Why stamp `blocked_code_failed` rather than just skip: Find Ready Showings
 * hands the loop ONE row per tick (DISPATCH_ONE_PER_TICK_MARKER). A row left
 * ready would head the queue every tick and starve every other showing — the
 * Garrett Kaplan / Aneisa Langston failure. A `blocked_*` status is inert to
 * dispatch (it only takes scheduled/code_sent) and is reported by the sweep
 * (`status.startsWith('blocked')`). Recovery after fixing the lock id: set the
 * Showings row's `populife_lock_id` and `status = scheduled` by hand; the cron
 * sends on its next tick.
 *
 * Gotcha 19: an IF passes items through unchanged, and both Twilio nodes read
 * $json from Build SMS — the builder refuses if that ever stops being true or
 * if Build SMS no longer feeds the Twilio node directly.
 *
 *   node scripts/n8n-add-blank-code-guard.mjs                   # dry run
 *   node scripts/n8n-add-blank-code-guard.mjs --apply
 *   node scripts/n8n-add-blank-code-guard.mjs --revert --apply
 *
 * Backup n8n/BEFORE-blank-code-guard/ (written once, never overwritten).
 * Verifier: scripts/blank-code-guard-verify.mjs
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

const KEY = process.env.N8N_API_KEY;
if (!KEY) { console.error("✗ N8N_API_KEY missing from .env.local"); process.exit(1); }

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const BASE = "https://automation.rentingfreedom.com/api/v1";
const MARKER = "BLANK_CODE_GUARD_MARKER";
export const BLOCKED_STATUS = "blocked_code_failed";

const ALLOWED_SETTINGS = new Set([
  "executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone",
]);

// The IF condition. Exported so the verifier evaluates the same string.
export const MISSING_EXPR = "={{ String($json.code ?? '').trim() === '' }}";

function ifNode(name, id, position) {
  return {
    id, name, type: "n8n-nodes-base.if", typeVersion: 2.2, position,
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: "", typeValidation: "loose" },
        // Same shape as the deployed `Code SMS Send Failed?` (raw boolean
        // rightValue, no singleValue) — the shape proven to match here.
        conditions: [{
          leftValue: MISSING_EXPR,
          rightValue: true,
          operator: { type: "boolean", operation: "true" },
        }],
        combinator: "and",
      },
      options: {},
    },
  };
}

export const FAIL_CRON_JS = `// ${MARKER}: Populife returned no code, so the lead was NOT texted and the
// Showings row is now status ${BLOCKED_STATUS} (inert to dispatch, reported by
// the Missed Access Code Sweep). Throwing here is deliberate: it is what makes
// the error workflow page staff on the FIRST occurrence. The message carries
// the booking uid so two different showings are two different alerts.
const row = $('Build SMS (Cron)').first().json;
let populife = 'no Populife response on this path';
try {
  const r = $('Populife - Generate Code (Cron)').first().json;
  populife = 'Populife ' + (r?.code ?? '?') + ' ' + (r?.msg ?? JSON.stringify(r).slice(0, 120));
} catch (e) { /* Generate Code did not run on this path */ }
let when = row.showing_time;
try {
  when = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(row.showing_time)) + ' ET';
} catch (e) {}
const msg = 'NO DOOR CODE for ' + (row.property_address || row.property_key || '?') +
  ' showing ' + when + ' (' + (row.person_name || 'unknown lead') + ', booking ' + row.booking_uid + '). ' +
  populife + ', lock id ' + (row.populifeLockId || row.populife_lock_id || '(empty)') +
  '. Lead was NOT texted; Showings row set to ${BLOCKED_STATUS}. Fix the lock id, then set the row back to scheduled.';
console.log('[blank-code-guard] ' + msg);
throw new Error(msg);
`;

export const LOG_CREATED_JS = `// ${MARKER}: Populife returned no code at booking time, so the lead is NOT
// texted a blank code. Nothing is written: the Showings row stays 'scheduled'
// with empty window stamps, so Access Code Dispatch retries within 5 minutes
// and, if the code is still blank there, blocks the row and pages staff.
const row = $('Build SMS (Created)').first().json;
let populife = '?';
try { const r = $('Populife - Generate Code (Created)').first().json; populife = (r?.code ?? '?') + ' ' + (r?.msg ?? ''); } catch (e) {}
console.log('[blank-code-guard] at-booking code blank for ' + (row.booking_uid || '?') + ' (' +
  (row.property_key || row.property_address || '?') + ', lock ' + (row.populife_lock_id || '(empty)') +
  '): Populife ' + populife + '. Not texted; left for the dispatch cron to retry.');
return [];
`;

const PLAN = [
  {
    wfId: "ztUEx7Htu620SLbj",
    build: "Build SMS (Cron)",
    send: "Send Access Code SMS (Cron)",
    ifName: "Code Missing? (Cron)",
    credFrom: "Update Showings Row (Cron)",
    make(wf) {
      const b = wf.nodes.find((n) => n.name === this.build).position;
      const src = wf.nodes.find((n) => n.name === this.credFrom);
      const mark = {
        id: "blank-code-mark-cron", name: "Mark Code Failed (Cron)",
        type: "n8n-nodes-base.googleSheets", typeVersion: src.typeVersion,
        position: [b[0] + 220, b[1] + 220],
        // A failed mark must not stop the page below; the row then stays ready
        // and the next tick fails and pages again (throttled by the alarm).
        onError: "continueRegularOutput",
        retryOnFail: true, maxTries: 5, waitBetweenTries: 15000,
        credentials: src.credentials,
        parameters: {
          ...(src.parameters.authentication ? { authentication: src.parameters.authentication } : {}),
          operation: "update",
          documentId: src.parameters.documentId,
          sheetName: src.parameters.sheetName,
          columns: {
            mappingMode: "defineBelow",
            value: {
              booking_uid: "={{ $('Find Ready Showings').first().json.booking_uid }}",
              status: BLOCKED_STATUS,
              updated_at: "={{ new Date().toISOString() }}",
            },
            matchingColumns: ["booking_uid"],
            schema: ["booking_uid", "status", "updated_at"].map((id) => ({
              id, displayName: id, required: false, defaultMatch: id === "booking_uid",
              display: true, type: "string", canBeUsedToMatch: true,
            })),
          },
          options: {},
        },
      };
      const fail = {
        id: "blank-code-fail-cron", name: "Fail: No Access Code (Cron)",
        type: "n8n-nodes-base.code", typeVersion: 2,
        position: [b[0] + 440, b[1] + 220],
        parameters: { jsCode: FAIL_CRON_JS },
      };
      return {
        nodes: [ifNode(this.ifName, "blank-code-if-cron", [b[0] + 110, b[1] + 120]), mark, fail],
        edges: { [this.ifName]: [[mark.name], [this.send]], [mark.name]: [[fail.name]] },
      };
    },
  },
  {
    wfId: "gR6FWXMcc08ps8LT",
    build: "Build SMS (Created)",
    send: "Send Access Code SMS (Created)",
    ifName: "Code Missing? (Created)",
    make(wf) {
      const b = wf.nodes.find((n) => n.name === this.build).position;
      const log = {
        id: "blank-code-log-created", name: "Log Code Missing (Created)",
        type: "n8n-nodes-base.code", typeVersion: 2,
        position: [b[0] + 330, b[1] - 180],
        parameters: { jsCode: LOG_CREATED_JS },
      };
      return {
        nodes: [ifNode(this.ifName, "blank-code-if-created", [b[0] + 110, b[1] - 120]), log],
        edges: { [this.ifName]: [[log.name], [this.send]] },
      };
    },
  },
];

async function n8n(path, opts = {}) {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const txt = await r.text();
  let body;
  try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
}

const conn = (names) => ({ main: names.map((branch) => branch.map((node) => ({ node, type: "main", index: 0 }))) });
const targets = (wf, name) => (wf.connections[name]?.main?.[0] || []).map((c) => c.node);

if (import.meta.url === `file://${process.argv[1]}`) {
  const backupDir = resolve(__dirname, "../n8n/BEFORE-blank-code-guard");
  let failed = false;

  for (const p of PLAN) {
    const got = await n8n(`/workflows/${p.wfId}`);
    if (got.status !== 200) { console.error(`✗ fetch ${p.wfId} failed ${got.status}`); process.exit(1); }
    const wf = got.body;
    console.log(`\n· ${wf.name} (${p.wfId}) active=${wf.active} errorWorkflow=${wf.settings?.errorWorkflow}`);
    const has = wf.nodes.some((n) => n.name === p.ifName);
    const planned = p.make(wf);
    const newNames = planned.nodes.map((n) => n.name);

    if (REVERT) {
      if (!has) { console.log("  ✓ already reverted"); continue; }
      wf.nodes = wf.nodes.filter((n) => !newNames.includes(n.name));
      for (const n of newNames) delete wf.connections[n];
      wf.connections[p.build] = conn([[p.send]]);
      console.log(`  · revert: removed ${newNames.join(", ")}; ${p.build} -> ${p.send} restored`);
    } else {
      if (has) {
        const ok = newNames.every((n) => wf.nodes.some((x) => x.name === n)) &&
          JSON.stringify(targets(wf, p.build)) === JSON.stringify([p.ifName]);
        console.log(ok ? "  ✓ already applied" : "  ✗ partly applied — inconsistent, refusing");
        if (!ok) failed = true;
        continue;
      }
      // Preconditions — the insertion's whole safety argument.
      const send = wf.nodes.find((n) => n.name === p.send);
      if (JSON.stringify(targets(wf, p.build)) !== JSON.stringify([p.send])) {
        console.error(`  ✗ ${p.build} no longer feeds ONLY ${p.send} (${JSON.stringify(targets(wf, p.build))}) — refusing`); failed = true; continue;
      }
      const sp = send.parameters;
      if (sp.to !== "={{ $json.phone }}" || sp.message !== "={{ $json.message }}") {
        console.error(`  ✗ ${p.send} no longer reads $json.phone/$json.message — refusing`); failed = true; continue;
      }
      const buildJs = wf.nodes.find((n) => n.name === p.build).parameters.jsCode;
      if (!buildJs.includes("keyboardPwd") || !/\n\s*code, codeId,\n/.test(buildJs)) {
        console.error(`  ✗ ${p.build} no longer emits code from keyboardPwd — refusing`); failed = true; continue;
      }
      if (APPLY) {
        mkdirSync(backupDir, { recursive: true });
        const f = `${backupDir}/${p.wfId}.json`;
        if (!existsSync(f)) { writeFileSync(f, JSON.stringify(wf, null, 2)); console.log(`  · backup written: ${f}`); }
      }
      wf.nodes.push(...planned.nodes);
      wf.connections[p.build] = conn([[p.ifName]]);
      for (const [from, branches] of Object.entries(planned.edges)) wf.connections[from] = conn(branches);
      console.log(`  · patch: ${p.build} -> ${p.ifName} [false] -> ${p.send}; [true] -> ${Object.values(planned.edges).flat(2).filter((n) => n !== p.send).join(" -> ")}`);
    }

    if (!APPLY) { console.log("  (dry run — not pushed)"); continue; }
    const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
    const put = await n8n(`/workflows/${p.wfId}`, {
      method: "PUT",
      body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
    });
    if (put.status >= 300) {
      // Gotcha 22: a failed PUT may still have saved. Re-fetch before concluding anything.
      console.error(`  ✗ PUT failed ${put.status}: ${JSON.stringify(put.body).slice(0, 500)} — re-fetch before assuming nothing changed`);
      failed = true; continue;
    }
    const after = (await n8n(`/workflows/${p.wfId}`)).body;
    const ok = REVERT
      ? !after.nodes.some((n) => newNames.includes(n.name)) && JSON.stringify(targets(after, p.build)) === JSON.stringify([p.send])
      : newNames.every((n) => after.nodes.some((x) => x.name === n)) && JSON.stringify(targets(after, p.build)) === JSON.stringify([p.ifName]);
    console.log(`  ${ok ? "✓" : "✗"} re-fetched: active=${after.active} errorWorkflow=${after.settings?.errorWorkflow} ${p.build} -> ${JSON.stringify(targets(after, p.build))}`);
    if (!ok || !after.active) failed = true;
  }
  process.exit(failed ? 1 : 0);
}
