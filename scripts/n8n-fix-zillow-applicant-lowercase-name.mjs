// Fixes Parse & Resolve Application (X1lih7X05rpnTPmb) mangling an applicant
// who typed their name in lower case. Marker: ZILLOW_LOWERCASE_NAME_MARKER.
//
// 2026-11-02, Codye Webb (FUB 3059). Zillow's snippet read:
//   "codye webb completed an application for 103 Duke Ln Zillow Rentals Zillow
//    Rentals Application received Hi Renting, Great news! codye webb has
//    completed their rental application for 103 Duke Ln,"
//
// Both name regexes required a CAPITAL first letter ([A-Z]):
//   - the anchored one (^... completed an application for) failed outright;
//   - the fallback (... has completed their rental application for X,) was
//     NOT anchored, so it started at the first capital letter anywhere — the
//     "D" of "Duke Ln" — and captured
//     "Duke Ln Zillow Rentals Zillow Rentals Application received Hi Renting,
//      Great news! codye webb" as the name.
// FUB person 3059 was created as firstName "Duke", and he received an ID
// verification SMS opening "Hi Duke" (execution 81043). His second email
// (107 Woodvine Way, execution 80866) was truncated before the comma, so the
// fallback could not match either and it became a parse-failed alert.
//
// Fix, all inside the one block that finds the name:
//   1. the anchored regex accepts any letter as the first character — the ^
//      anchor plus "completed an application for" is the real boilerplate
//      protection, not the capital letter;
//   2. the fallback is anchored to start-of-line or "Great news! ", and the
//      name may not contain "," or "!" — so it can never start inside the
//      address or swallow the greeting;
//   3. a name that is ENTIRELY lower case is title-cased ("codye webb" ->
//      "Codye Webb"). Mixed case is left alone ("Charles frierson", "McDonald");
//   4. a "name" longer than 6 words is rejected, so a future snippet change
//      produces a parse-failed alert for a human, never a garbage FUB person.
//
// Idempotent, refuses if the expected block is missing, backup in
// n8n/BEFORE-zillow-applicant-lowercase-name/. --revert swaps the block back
// (it does not restore the whole node, so it cannot undo unrelated edits).
//
// Usage:
//   node scripts/n8n-fix-zillow-applicant-lowercase-name.mjs            # dry run
//   node scripts/n8n-fix-zillow-applicant-lowercase-name.mjs --apply
//   node scripts/n8n-fix-zillow-applicant-lowercase-name.mjs --revert --apply

import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';

dotenv.config({ path: '.env.local', quiet: true });

const WORKFLOW_ID = 'X1lih7X05rpnTPmb';
const NODE_NAME = 'Parse & Resolve Application';
const MARKER = 'ZILLOW_LOWERCASE_NAME_MARKER';
const BACKUP_DIR = path.join(process.cwd(), 'n8n', 'BEFORE-zillow-applicant-lowercase-name');
const BACKUP_FILE = path.join(BACKUP_DIR, `${WORKFLOW_ID}.json`);

const OLD_BLOCK = String.raw`  const altMatch = body.match(/^([A-Z][^\n.]*?) completed an application for\s+([^\n]+?)(?:\.(?=\s|$)|\s+Zillow Rentals\b|$)/m);
  if (altMatch) { applicantName = altMatch[1].trim(); bodyAddress = altMatch[2].trim(); }
  if (!applicantName) {
    const bodyMatch = body.match(/([A-Z][^\n.]*?) has completed their rental application for\s+([^\n,]+),/);
    if (bodyMatch) { applicantName = bodyMatch[1].trim(); bodyAddress = bodyAddress || bodyMatch[2].trim(); }
  }`;

const NEW_BLOCK = String.raw`  // ZILLOW_LOWERCASE_NAME_MARKER: applicants can type their name in lower
  // case ("codye webb", 2026-11-02). The first letter may be any letter; the ^
  // anchor is what keeps boilerplate out of the name.
  const altMatch = body.match(/^([A-Za-z][^\n.]*?) completed an application for\s+([^\n]+?)(?:\.(?=\s|$)|\s+Zillow Rentals\b|$)/m);
  if (altMatch) { applicantName = altMatch[1].trim(); bodyAddress = altMatch[2].trim(); }
  if (!applicantName) {
    // Anchored to line start or "Great news! ", and no "," or "!" in the name,
    // so it cannot start inside the address ("Duke Ln ... codye webb").
    const bodyMatch = body.match(/(?:^|Great news!\s+)([A-Za-z][^\n.,!]*?) has completed their rental application for\s+([^\n,]+),/m);
    if (bodyMatch) { applicantName = bodyMatch[1].trim(); bodyAddress = bodyAddress || bodyMatch[2].trim(); }
  }
  if (applicantName && applicantName === applicantName.toLowerCase()) {
    const titled = applicantName.replace(/(^|[\s'-])([a-z])/g, (m, sep, ch) => sep + ch.toUpperCase());
    console.log("[zillow-parse] title-cased all-lowercase applicant name", JSON.stringify(applicantName), "->", JSON.stringify(titled));
    applicantName = titled;
  }
  if (applicantName && applicantName.split(/\s+/).length > 6) {
    console.log("[zillow-parse] rejecting implausible applicant name (>6 words):", JSON.stringify(applicantName));
    applicantName = "";
  }`;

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

// Self-test: run NEW_BLOCK itself (not a copy of its regexes) over every real
// snippet shape on record plus the verifier's textPlain shape.
{
  const runBlock = new Function('body', `let applicantName = ""; let bodyAddress = "";\n${NEW_BLOCK}\nreturn [applicantName, bodyAddress];`);
  const cases = [
    // [label, body, expected name, expected bodyAddress]
    ['codye webb, 103 Duke Ln (exec 80877)',
      'codye webb completed an application for 103 Duke Ln Zillow Rentals Zillow Rentals Application received Hi Renting, Great news! codye webb has completed their rental application for 103 Duke Ln,',
      'Codye Webb', '103 Duke Ln'],
    ['codye webb, 107 Woodvine Way (exec 80866)',
      'codye webb completed an application for 107 Woodvine Way Zillow Rentals Zillow Rentals Application received Hi Renting, Great news! codye webb has completed their rental application for 107 Woodvine',
      'Codye Webb', '107 Woodvine Way'],
    ['period form (exec 72591)',
      'Chakera Frierson completed an application for 107 Woodvine Way. Zillow Rentals Zillow Rentals Application rece',
      'Chakera Frierson', '107 Woodvine Way'],
    ['mixed case is left alone (exec 76758)',
      'Charles frierson completed an application for 107 Woodvine Way Zillow Rentals Zillow Rentals Application recei',
      'Charles frierson', '107 Woodvine Way'],
    ['no-period form (exec 80861)',
      'Savannah Wheatley completed an application for 1173 Camden St Zillow Rentals Zillow Rentals Application received Hi Renting, Great news! Savannah Wheatley has completed their rental application for',
      'Savannah Wheatley', '1173 Camden St'],
    ['suffix (exec 70051)',
      'Charles Mixon Jr completed an application for 105 Kitridge Point. Zillow Rentals Zillow Rentals Application re',
      'Charles Mixon Jr', '105 Kitridge Point'],
    ['textPlain shape (zillow-flow-verify makeEmail)',
      'Great news!\n\nLeon Mays has completed their rental application for 188 Woodward Rd, including their credit and background check.',
      'Leon Mays', '188 Woodward Rd'],
    ['fallback only, lowercase name after Great news!',
      'Hi Renting, Great news! codye webb has completed their rental application for 103 Duke Ln, including',
      'Codye Webb', '103 Duke Ln'],
    ['fallback cannot start inside the address',
      'xx Zillow Rentals Application received 103 Duke Ln Hi Renting, codye webb has completed their rental application for 103 Duke Ln,',
      '', ''],
    ['hyphen / apostrophe names title-case per part',
      "mary-jane o'neil completed an application for 1 Main St Zillow Rentals",
      "Mary-Jane O'Neil", '1 Main St'],
  ];
  let bad = 0;
  for (const [label, text, name, addr] of cases) {
    const [gotName, gotAddr] = runBlock(text);
    const ok = gotName === name && gotAddr === addr;
    if (!ok) { bad++; console.error(`SELF-TEST FAIL [${label}]: got ${JSON.stringify([gotName, gotAddr])}, expected ${JSON.stringify([name, addr])}`); }
  }
  if (bad) throw new Error(`${bad} self-test case(s) failed — refusing to run.`);
  console.log(`Self-test: ${cases.length}/${cases.length} cases pass against NEW_BLOCK.`);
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
  console.log('Would restore the capital-letter-only name regexes.');
  if (apply) {
    node.parameters.jsCode = code.replace(NEW_BLOCK, OLD_BLOCK);
    const result = await putWorkflow(w);
    console.log(`Reverted. Workflow active (after): ${result.active}`);
  } else {
    console.log('\nDry run only — pass --apply to write.');
  }
  process.exit(0);
}

if (code.includes(MARKER)) {
  console.log('Already patched — nothing to do.');
  process.exit(0);
}
if (code.split(OLD_BLOCK).length !== 2) {
  throw new Error('Expected name-parsing block not found exactly once — refusing to patch blind. Inspect jsCode manually.');
}

console.log(`Workflow active (before): ${active}`);
console.log('Would replace the applicant-name block (lowercase names, anchored fallback, title-case, length guard).');

if (apply) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(w, null, 2));
  console.log(`Backup written: ${BACKUP_FILE}`);

  node.parameters.jsCode = code.replace(OLD_BLOCK, NEW_BLOCK);
  const result = await putWorkflow(w);
  console.log(`Applied. Workflow active (after): ${result.active}`);
  if (result.active !== active) console.error('WARNING: active state changed as a side effect of this PUT!');

  // Gotcha 22: re-fetch rather than trusting the PUT response.
  const after = await getWorkflow();
  const afterNode = after.nodes.find((n) => n.name === NODE_NAME);
  if (!afterNode.parameters.jsCode.includes(NEW_BLOCK)) throw new Error('Re-fetch does not show the patch!');
  console.log(`Re-fetched: patch present, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? '(none)'}`);
} else {
  console.log('\nDry run only — pass --apply to write.');
}
