// Fixes Parse & Resolve Application (X1lih7X05rpnTPmb) rejecting every
// application email once Zillow dropped the period after the address.
// Marker: ZILLOW_NO_PERIOD_MARKER.
//
// The only body text the Gmail Trigger hands us is Gmail's `snippet` (no
// textPlain — see n8n-fix-zillow-applicant-name-parse.mjs). Up to 2026-10-26
// it read:
//   "Stacey Frierson completed an application for 107 Woodvine Way. Zillow Rentals ..."
// From 2026-10-29 (execution 76758, two emails) it reads:
//   "Stacey Frierson completed an application for 107 Woodvine Way Zillow Rentals ..."
//
// The anchored name regex required a literal "." after the address, so it no
// longer matched. The fallback ("... has completed their rental application
// for <address>,") cannot rescue it: the snippet is truncated right after
// "for 107", before the comma. No name -> `no_address_or_name_parsed` ->
// parse-failed alert, no FUB person, no rows, no task.
//
// Fix: the address now ends at a sentence period (". " or end of line), at
// " Zillow Rentals", or at end of line — whichever comes first. The name half
// of the pattern is unchanged, so the boilerplate protection from the
// 2026-08-07 name fix (anchor on ^, capital first letter) is preserved. The
// address still comes from the SUBJECT first; the body address is only a
// fallback.
//
// Idempotent: checks current jsCode before patching, refuses if the expected
// text is missing. Backup in n8n/BEFORE-zillow-application-no-period/.
// --revert swaps the block back (it does not restore the whole node, so it
// cannot undo later, unrelated edits).
//
// Usage:
//   node scripts/n8n-fix-zillow-application-no-period.mjs            # dry run
//   node scripts/n8n-fix-zillow-application-no-period.mjs --apply
//   node scripts/n8n-fix-zillow-application-no-period.mjs --revert --apply

import 'dotenv/config';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';

dotenv.config({ path: '.env.local' });

const WORKFLOW_ID = 'X1lih7X05rpnTPmb';
const NODE_NAME = 'Parse & Resolve Application';
const BACKUP_DIR = path.join(process.cwd(), 'n8n', 'BEFORE-zillow-application-no-period');
const BACKUP_FILE = path.join(BACKUP_DIR, `${WORKFLOW_ID}.json`);

const OLD_BLOCK = `  const altMatch = body.match(/^([A-Z][^\\n.]*?) completed an application for\\s+([^\\n.]+)\\./m);`;

const NEW_BLOCK = `  // ZILLOW_NO_PERIOD_MARKER: Zillow dropped the "." after the address on
  // 2026-10-29, so the address may end at ". ", " Zillow Rentals" or end of line.
  const altMatch = body.match(/^([A-Z][^\\n.]*?) completed an application for\\s+([^\\n]+?)(?:\\.(?=\\s|$)|\\s+Zillow Rentals\\b|$)/m);`;

const apply = process.argv.includes('--apply');
const revert = process.argv.includes('--revert');

const key = process.env.N8N_API_KEY;
if (!key) throw new Error('N8N_API_KEY missing from .env.local');
const base = 'https://automation.rentingfreedom.com/api/v1';

const ALLOWED_SETTINGS_KEYS = ['executionOrder', 'saveManualExecutions', 'callerPolicy', 'errorWorkflow', 'timezone'];
function pickAllowedSettings(settings) {
  const out = {};
  for (const k of ALLOWED_SETTINGS_KEYS) if (settings && k in settings) out[k] = settings[k];
  return out;
}

async function getWorkflow() {
  const r = await fetch(`${base}/workflows/${WORKFLOW_ID}`, { headers: { 'X-N8N-API-KEY': key } });
  if (!r.ok) throw new Error(`GET workflow failed: ${r.status} ${await r.text()}`);
  return r.json();
}

async function putWorkflow(w) {
  const body = {
    name: w.name,
    nodes: w.nodes,
    connections: w.connections,
    settings: pickAllowedSettings(w.settings),
    staticData: w.staticData ?? null,
  };
  const r = await fetch(`${base}/workflows/${WORKFLOW_ID}`, {
    method: 'PUT',
    headers: { 'X-N8N-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`PUT workflow failed: ${r.status} ${await r.text()}`);
  return r.json();
}

// Self-test the new pattern before touching the live workflow. Snippets are
// the real ones from executions 72591, 72550, 70051 and 76758.
{
  const re = /^([A-Z][^\n.]*?) completed an application for\s+([^\n]+?)(?:\.(?=\s|$)|\s+Zillow Rentals\b|$)/m;
  const cases = [
    ['Chakera Frierson completed an application for 107 Woodvine Way. Zillow Rentals Zillow Rentals Application rece', 'Chakera Frierson', '107 Woodvine Way'],
    ['Charles frierson completed an application for 107 Woodvine Way. Zillow Rentals Zillow Rentals Application rece', 'Charles frierson', '107 Woodvine Way'],
    ['Charles Mixon Jr completed an application for 105 Kitridge Point. Zillow Rentals Zillow Rentals Application re', 'Charles Mixon Jr', '105 Kitridge Point'],
    ['Stacey Frierson completed an application for 107 Woodvine Way Zillow Rentals Zillow Rentals Application received Hi Renting, Great news! Stacey Frierson has completed their rental application for 107', 'Stacey Frierson', '107 Woodvine Way'],
    ['Charles frierson completed an application for 107 Woodvine Way Zillow Rentals Zillow Rentals Application recei', 'Charles frierson', '107 Woodvine Way'],
    ['Leon Mays completed an application for 188 Woodward Rd', 'Leon Mays', '188 Woodward Rd'],
  ];
  let bad = 0;
  for (const [text, name, addr] of cases) {
    const m = text.match(re);
    const got = m ? [m[1].trim(), m[2].trim()] : null;
    const ok = got && got[0] === name && got[1] === addr;
    if (!ok) { bad++; console.error(`SELF-TEST FAIL: ${JSON.stringify(text.slice(0, 70))} -> ${JSON.stringify(got)}`); }
  }
  if (bad) throw new Error(`${bad} self-test case(s) failed — refusing to run.`);
  console.log(`Self-test: ${cases.length}/${cases.length} real snippet shapes parse correctly.`);
}

const w = await getWorkflow();
const node = w.nodes.find((n) => n.name === NODE_NAME);
if (!node) throw new Error(`Node "${NODE_NAME}" not found`);
const active = w.active;
const code = node.parameters.jsCode;

if (revert) {
  if (!code.includes(NEW_BLOCK)) {
    console.log('Patch not present — nothing to revert.');
    process.exit(0);
  }
  console.log('Would restore the period-requiring regex.');
  if (apply) {
    node.parameters.jsCode = code.replace(NEW_BLOCK, OLD_BLOCK);
    const result = await putWorkflow(w);
    console.log(`Reverted. Workflow active (after): ${result.active}`);
  } else {
    console.log('\nDry run only — pass --apply to write.');
  }
  process.exit(0);
}

if (code.includes(NEW_BLOCK)) {
  console.log('Already patched — nothing to do.');
  process.exit(0);
}
if (code.split(OLD_BLOCK).length !== 2) {
  throw new Error('Expected old regex line not found exactly once — refusing to patch blind. Inspect jsCode manually.');
}

console.log(`Workflow active (before): ${active}`);
console.log('Would relax the address terminator in the anchored applicant-name regex.');

if (apply) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(w, null, 2));
  console.log(`Backup written: ${BACKUP_FILE}`);

  node.parameters.jsCode = code.replace(OLD_BLOCK, NEW_BLOCK);
  const result = await putWorkflow(w);
  console.log(`Applied. Workflow active (after): ${result.active}`);
  if (result.active !== active) {
    console.error('WARNING: active state changed as a side effect of this PUT!');
  }

  // Gotcha 22: re-fetch rather than trusting the PUT response.
  const after = await getWorkflow();
  const afterNode = after.nodes.find((n) => n.name === NODE_NAME);
  if (!afterNode.parameters.jsCode.includes(NEW_BLOCK)) throw new Error('Re-fetch does not show the patch!');
  console.log(`Re-fetched: patch present, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? '(none)'}`);
} else {
  console.log('\nDry run only — pass --apply to write.');
}
