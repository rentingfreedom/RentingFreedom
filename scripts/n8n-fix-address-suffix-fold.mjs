#!/usr/bin/env node
/**
 * Address matcher — fold long street-suffix spellings to their short form.
 * ADDRESS_SUFFIX_FOLD_MARKER
 *
 *   node scripts/n8n-fix-address-suffix-fold.mjs                  # dry run
 *   node scripts/n8n-fix-address-suffix-fold.mjs --apply
 *   node scripts/n8n-fix-address-suffix-fold.mjs --revert --apply
 *   node scripts/address-suffix-fold-verify.mjs                   # verifier
 *
 * THE BUG: six Zillow applications for "105 Kitridge Point" (2026-10-02..10-23,
 * FUB 2924/2957/2980/2981/2984/3006) were recorded `unmatched`, although
 * Properties has "105 Kitridge Pt". `normalizeAddress` strips a fixed suffix
 * list (street/st, road/rd, ... terrace/ter) and "point"/"pt" is not on it, so
 * "105kitridgepoint" != "105kitridgept". No Inquiries row, no cal link, and an
 * unmatched-address alert for a property that exists. (All six were handled by
 * hand in FUB; the house has since leased.)
 *
 * THE FIX: before the existing strip, fold point->pt, parkway->pkwy,
 * trail->trl, cove->cv, landing->lndg — the same pairs as SUFFIXES in
 * src/lib/doorloop/address-matcher.mjs. FOLDING, not stripping: nothing is
 * removed, so two addresses can only newly compare equal if they differ by
 * exactly these spellings. Stripping "point"/"way"/"run" would also delete them
 * when they are part of a street NAME and risk conflating different streets.
 *
 * TWO NODES, ONE FUNCTION — n8n Code nodes cannot import, so the identical line
 * lives in both, and the verifier asserts they stay byte-identical:
 *   X1lih7X05rpnTPmb  Zillow Rental Application  ->  Parse & Resolve Application
 *   JDsKrVRHf9TEVj7j  FUB Inquiry -> Record+Send ->  Resolve Inquiry
 * Only the `normalizeAddress` line changes. No wiring, no settings.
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

export const MARKER = "ADDRESS_SUFFIX_FOLD_MARKER";
export const TARGETS = [
  { wf: "X1lih7X05rpnTPmb", node: "Parse & Resolve Application" },
  { wf: "JDsKrVRHf9TEVj7j", node: "Resolve Inquiry" },
];
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-address-suffix-fold");

export const OLD_LINE = `function normalizeAddress(value) { return String(value ?? "").toLowerCase().replace(/\\b(apartment|apt|unit|suite|ste)\\b/g, "").replace(/\\b(street|st|road|rd|avenue|ave|drive|dr|court|ct|boulevard|blvd|lane|ln|circle|cir|place|pl|terrace|ter)\\b/g, "").replace(/[^a-z0-9]/g, ""); }`;

export const NEW_LINE = `// ${MARKER}: fold long suffix spellings to short ("105 Kitridge Point" == "105 Kitridge Pt"). Same pairs as src/lib/doorloop/address-matcher.mjs SUFFIXES. Folded, never stripped.
const SUFFIX_FOLD = { point: "pt", parkway: "pkwy", trail: "trl", cove: "cv", landing: "lndg" };
function normalizeAddress(value) { return String(value ?? "").toLowerCase().replace(/\\b(point|parkway|trail|cove|landing)\\b/g, (m) => SUFFIX_FOLD[m]).replace(/\\b(apartment|apt|unit|suite|ste)\\b/g, "").replace(/\\b(street|st|road|rd|avenue|ave|drive|dr|court|ct|boulevard|blvd|lane|ln|circle|cir|place|pl|terrace|ter)\\b/g, "").replace(/[^a-z0-9]/g, ""); }`;

/** Pure transform on jsCode; exported for the verifier. */
export function patchCode(code, revert = false) {
  if (revert) {
    if (!code.includes(MARKER)) return code;
    if (!code.includes(NEW_LINE)) throw new Error("marker present but block differs from this script's — refusing to guess");
    return code.replace(NEW_LINE, OLD_LINE);
  }
  if (code.includes(MARKER)) return code;
  const n = code.split(OLD_LINE).length - 1;
  if (n !== 1) throw new Error(`expected exactly 1 copy of the old normalizeAddress line, found ${n}`);
  return code.replace(OLD_LINE, NEW_LINE);
}

const BASE = "https://automation.rentingfreedom.com/api/v1";
const api = (p, init = {}) => fetch(BASE + p, {
  ...init, headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY, "Content-Type": "application/json", ...(init.headers ?? {}) },
});
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({
  name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))),
  staticData: w.staticData ?? null,
});
const die = (m) => { console.error("✗ " + m); process.exit(1); };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const APPLY = process.argv.includes("--apply");
  const REVERT = process.argv.includes("--revert");
  console.log("═".repeat(72));
  console.log(`ADDRESS SUFFIX FOLD${REVERT ? "  (REVERT)" : ""}${APPLY ? "" : "  (dry run)"}`);
  console.log("═".repeat(72));

  // Fetch and pre-check BOTH before writing either, so a refusal leaves no half-applied state.
  const plans = [];
  for (const t of TARGETS) {
    const wf = await (await api(`/workflows/${t.wf}`)).json();
    if (!wf.nodes) die(`could not fetch ${t.wf}`);
    const node = wf.nodes.find((n) => n.name === t.node);
    if (!node) die(`"${t.node}" not found in ${t.wf}`);
    const before = String(node.parameters.jsCode ?? "");
    let after;
    try { after = patchCode(before, REVERT); } catch (e) { die(`${t.wf} "${t.node}": ${e.message}`); }
    console.log(`\n${wf.name}  active=${wf.active}  errorWorkflow=${wf.settings?.errorWorkflow}`);
    console.log(`  "${t.node}": ${before === after ? (REVERT ? "already reverted" : "already applied") : "will change"}`);
    plans.push({ ...t, wf_json: wf, node, before, after });
  }
  const todo = plans.filter((p) => p.before !== p.after);
  if (!todo.length) { console.log("\n✓ nothing to do."); process.exit(0); }
  if (!APPLY) { console.log("\nDry run — nothing written. Run the verifier, then re-run with --apply."); process.exit(0); }

  mkdirSync(BACKUP_DIR, { recursive: true });
  for (const p of todo) {
    const bp = `${BACKUP_DIR}/${p.wf}.json`;
    if (!REVERT && !existsSync(bp)) { writeFileSync(bp, JSON.stringify(p.wf_json, null, 2)); console.log(`✓ backup n8n/BEFORE-address-suffix-fold/${p.wf}.json`); }
    p.node.parameters.jsCode = p.after;
    const res = await api(`/workflows/${p.wf}`, { method: "PUT", body: JSON.stringify(putBody(p.wf_json)) });
    if (!res.ok) { console.error(`✗ PUT ${p.wf} failed ${res.status}: ${await res.text()}`); die("gotcha 22: a failed PUT may STILL have saved. Re-fetch before concluding otherwise."); }
    const a = await (await api(`/workflows/${p.wf}`)).json();
    const code = String(a.nodes.find((n) => n.name === p.node.name).parameters.jsCode);
    console.log(`✓ PUT ${p.wf}  re-fetched: marker=${code.includes(MARKER)}  active=${a.active}  errorWorkflow=${a.settings?.errorWorkflow}`);
    if (code !== p.after) console.error("⚠ re-fetched code differs from what was sent");
    if (a.active !== p.wf_json.active) console.error(`⚠ active changed: ${p.wf_json.active} -> ${a.active}`);
    if (a.settings?.errorWorkflow !== p.wf_json.settings?.errorWorkflow) console.error("⚠ errorWorkflow changed!");
  }
}
