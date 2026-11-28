#!/usr/bin/env node
/**
 * Identity Restart — make `Log Restart Row`'s original_webhook_body replayable.
 * RESTART_REPLAY_BODY_MARKER
 *
 *   node scripts/n8n-fix-restart-replay-body.mjs                  # dry run
 *   node scripts/n8n-fix-restart-replay-body.mjs --apply
 *   node scripts/n8n-fix-restart-replay-body.mjs --revert --apply
 *   node scripts/identity-restart-verify.mjs --live               # section F is this
 *   node scripts/identity-restart-mutations.mjs                   # M22/M23 are this
 *
 * THE BUG (exec 91710, 2026-11-12, Kiyla Bolger, FUB 3087):
 * The Result Handler (PHSdCWhovdbFDHlX), on a VERIFIED result, re-POSTs the
 * Identity_Verifications row's `original_webhook_body` VERBATIM to the sweep
 * webhook (`Trigger Cal Link SMS Workflow`). The sweep's `FUB - Get Person`
 * URL is `={{ $json.body.uri }}&fields=allFields`. Identity Restart logged
 * `{"restarted_by": "<actor>"}` — no uri — so the URL rendered as
 * "&fields=allFields" and the sweep threw. Any lead who verified on a
 * restart-minted session verified into silence.
 *
 * It also SPREADS: Identity Reminders' `Find Due Reminders` copies
 * `latest.original_webhook_body` from the newest row on the ladder into every
 * reminder row, so days 1-4 after a restart inherited the broken body too.
 * Fixing the restart row fixes those going forward, with no change to the
 * reminders. (No Response Follow-Up never reads the column.)
 *
 * THE FIX: write `{"uri":"https://api.followupboss.com/v1/people?id=<id>"}` —
 * the list-style `?id=` shape every real FUB event carries, which is what the
 * Gate's rows already store. `restarted_by` is dropped from the column; the
 * actor is still in the FUB note ("RESTARTED by …") and the dashboard audit
 * log. Nothing read it.
 *
 * Expression-only edit to one node; nothing added or rewired. The string comes
 * from n8n-create-identity-restart.mjs, so a later `--update` keeps it.
 */

import { readFileSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { RESTART_REPLAY_BODY_EXPR as NEW, RESTART_REPLAY_BODY_EXPR_OLD as OLD } from "./n8n-create-identity-restart.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split(/\r?\n/)) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const WF = "BGUJz6otsRaCTFGR";
const NODE = "Log Restart Row";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-restart-replay-body");

const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const api = (p, init = {}) => fetch(BASE + p, {
  ...init, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init.headers ?? {}) },
});
// settings MERGES on PUT and binaryMode is rejected — send only the allowed keys.
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({
  name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))),
  staticData: w.staticData ?? null,
});
const die = (m) => { console.error("✗ " + m); process.exit(1); };
const strip = (w) => JSON.stringify({ nodes: w.nodes.map((n) => ({ ...n, parameters: n.name === NODE ? "<target>" : n.parameters })), connections: w.connections });

console.log("═".repeat(72));
console.log(`IDENTITY RESTART REPLAY BODY FIX${REVERT ? "  (REVERT)" : ""}${APPLY ? "" : "  (dry run)"}`);
console.log("═".repeat(72));

const wf = await (await api(`/workflows/${WF}`)).json();
if (!wf.nodes) die("could not fetch the workflow.");
console.log(`\n${wf.name}  active=${wf.active}  nodes=${wf.nodes.length}  errorWorkflow=${wf.settings?.errorWorkflow}`);

const node = wf.nodes.find((n) => n.name === NODE);
const cols = node?.parameters?.columns?.value;
if (!cols) die(`"${NODE}" not found or has no column mapping. Refusing.`);
if (node.parameters.operation !== "append") die(`"${NODE}" is no longer an append. Refusing.`);
if (!(node.parameters.columns.schema ?? []).some((c) => c.id === "original_webhook_body")) die(`schema lacks original_webhook_body (gotcha 13). Refusing.`);
// The expression reads Build Restart SMS by name; that node must still emit person_id.
const build = wf.nodes.find((n) => n.name === "Build Restart SMS");
if (!/person_id/.test(String(build?.parameters?.jsCode ?? ""))) die(`"Build Restart SMS" no longer emits person_id. Refusing.`);

const cur = String(cols.original_webhook_body ?? "");
console.log(`\nCurrent original_webhook_body:\n  ${cur}`);
const target = REVERT ? OLD : NEW;
if (cur === target) { console.log(`\n✓ already ${REVERT ? "reverted" : "applied"} — nothing to do.`); process.exit(0); }
if (cur !== (REVERT ? NEW : OLD)) die(`value is neither the expected before nor after string. Refusing to guess.`);

console.log(`\nWill set it to:\n  ${target}`);
if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply."); process.exit(0); }

mkdirSync(BACKUP_DIR, { recursive: true });
const backupPath = `${BACKUP_DIR}/${WF}.json`;
if (!REVERT && !existsSync(backupPath)) {
  writeFileSync(backupPath, JSON.stringify(wf, null, 2));
  console.log(`\n✓ backup written to n8n/BEFORE-restart-replay-body/${WF}.json`);
} else if (!REVERT) console.log(`\n· backup already exists, not overwriting`);

const before = strip(wf);
cols.original_webhook_body = target;
const res = await api(`/workflows/${WF}`, { method: "PUT", body: JSON.stringify(putBody(wf)) });
if (!res.ok) {
  console.error(`✗ PUT failed ${res.status}: ${await res.text()}`);
  die(`gotcha 22: a failed PUT may STILL have saved. Re-fetch before concluding otherwise.`);
}
console.log(`✓ PUT ok`);

const after = await (await api(`/workflows/${WF}`)).json();
const aVal = after.nodes.find((n) => n.name === NODE)?.parameters?.columns?.value?.original_webhook_body;
console.log(`\nRe-fetched: value matches=${aVal === target}  active=${after.active}  errorWorkflow=${after.settings?.errorWorkflow}`);
if (strip(after) !== before) console.error(`⚠ something OTHER than "${NODE}" changed — inspect against the backup.`);
if (after.active !== wf.active) console.error(`⚠ active changed: ${wf.active} -> ${after.active}`);
if (after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) console.error(`⚠ errorWorkflow changed!`);
if (aVal !== target) process.exitCode = 1;
