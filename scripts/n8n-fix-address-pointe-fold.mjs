#!/usr/bin/env node
/**
 * Address matcher — also fold "pointe" to "pt".
 * ADDRESS_POINTE_FOLD_MARKER  (stacks on ADDRESS_SUFFIX_FOLD_MARKER)
 *
 *   node scripts/n8n-fix-address-pointe-fold.mjs              # dry run + offline self-test + live impact
 *   node scripts/n8n-fix-address-pointe-fold.mjs --apply
 *   node scripts/n8n-fix-address-pointe-fold.mjs --revert --apply
 *   node scripts/address-suffix-fold-verify.mjs               # still passes after this
 *
 * THE BUG: Zillow lists Properties' "801 Recess Point Drive" as
 * "801 Recess Pointe Dr". ADDRESS_SUFFIX_FOLD_MARKER folds point->pt, but
 * "pointe" is a different word, so every inquiry and application for that house
 * since 2026-11-17 was recorded `unmatched`: 4 Inquiries rows (3163, 3166, 3214,
 * 3298) and 6 Rental Applications (3141, 3182, 3252, 3251, 3300, 3301). No
 * Inquiries row with a cal_link means a lead who verifies receives nothing for
 * that house. Found 2026-12-15 from Jakoshia Middleton (3301).
 *
 * THE FIX: add pointe->pt to the same fold, in the same two nodes. Folded, never
 * stripped, so only addresses that differ by exactly this spelling newly match.
 * The comment line carries BOTH markers so address-suffix-fold-verify.mjs's
 * block extraction still finds the whole block.
 *
 *   X1lih7X05rpnTPmb  Zillow Rental Application  ->  Parse & Resolve Application
 *   JDsKrVRHf9TEVj7j  FUB Inquiry -> Record+Send ->  Resolve Inquiry
 *
 * NOT backfilled here. Existing unmatched rows stay unmatched; repairing them is
 * a separate, per-lead decision (some are weeks old).
 */

import { createRequire } from "module";
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { NEW_LINE as BASE_LINE, MARKER as BASE_MARKER, OLD_LINE } from "./n8n-fix-address-suffix-fold.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim(); if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

export const MARKER = "ADDRESS_POINTE_FOLD_MARKER";
export const TARGETS = [
  { wf: "X1lih7X05rpnTPmb", node: "Parse & Resolve Application" },
  { wf: "JDsKrVRHf9TEVj7j", node: "Resolve Inquiry" },
];
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-address-pointe-fold");

export const NEW_LINE = `// ${BASE_MARKER} + ${MARKER}: fold long suffix spellings to short ("105 Kitridge Point" == "105 Kitridge Pt", "801 Recess Pointe Dr" == "801 Recess Point Drive"). Folded, never stripped.
const SUFFIX_FOLD = { point: "pt", pointe: "pt", parkway: "pkwy", trail: "trl", cove: "cv", landing: "lndg" };
function normalizeAddress(value) { return String(value ?? "").toLowerCase().replace(/\\b(pointe|point|parkway|trail|cove|landing)\\b/g, (m) => SUFFIX_FOLD[m]).replace(/\\b(apartment|apt|unit|suite|ste)\\b/g, "").replace(/\\b(street|st|road|rd|avenue|ave|drive|dr|court|ct|boulevard|blvd|lane|ln|circle|cir|place|pl|terrace|ter)\\b/g, "").replace(/[^a-z0-9]/g, ""); }`;

/** Pure transform on jsCode. Requires the base fold to be live (it is, since 2026-11-08). */
export function patchCode(code, revert = false) {
  if (revert) {
    if (!code.includes(MARKER)) return code;
    if (!code.includes(NEW_LINE)) throw new Error("marker present but block differs from this script's — refusing to guess");
    return code.replace(NEW_LINE, BASE_LINE);
  }
  if (code.includes(MARKER)) return code;
  const n = code.split(BASE_LINE).length - 1;
  if (n !== 1) throw new Error(`expected exactly 1 copy of the ADDRESS_SUFFIX_FOLD block, found ${n}`);
  return code.replace(BASE_LINE, NEW_LINE);
}

const fnOf = (block) => new Function(`${block}\nreturn normalizeAddress;`)();

/** Offline self-test: behaviour + that the transform round-trips. Throws on failure. */
export function selfTest() {
  const norm = fnOf(NEW_LINE), base = fnOf(BASE_LINE);
  const eq = (a, b) => norm(a) === norm(b);
  const cases = [
    [eq("801 Recess Pointe Dr", "801 Recess Point Drive"), "the incident: Pointe Dr == Point Drive"],
    [eq("801 Recess Pointe Dr", "801-recess-point-drive"), "matches the property_key form"],
    [base("801 Recess Pointe Dr") !== base("801 Recess Point Drive"), "non-vacuity: the live function fails the incident"],
    [eq("105 Kitridge Point", "105 Kitridge Pt"), "Kitridge Point still folds"],
    [eq("12 Oak Parkway", "12 Oak Pkwy") && eq("3 Bay Cove", "3 Bay Cv"), "other folds unchanged"],
    [norm("100 Pointer Ln") === base("100 Pointer Ln"), "word boundary: 'Pointer' untouched"],
    [!eq("801 Recess Pointe Dr", "803 Recess Pointe Dr"), "house numbers still differ"],
    [norm("") === "" && norm(null) === "", "empty/null safe"],
  ];
  // The transform must behave on a synthetic node body, both ways.
  const body = `const x = 1;\n${BASE_LINE}\nreturn [];`;
  const patched = patchCode(body);
  cases.push([patched.includes(MARKER) && patchCode(patched) === patched, "apply is idempotent"]);
  cases.push([patchCode(patched, true) === body, "revert restores the base block exactly"]);
  cases.push([(() => { try { patchCode(`${OLD_LINE}`); return false; } catch { return true; } })(), "refuses when the base fold is not live"]);
  let bad = 0;
  for (const [c, l] of cases) { console.log(`  ${c ? "✓" : "✗"} ${l}`); if (!c) bad++; }
  if (bad) throw new Error(`${bad} self-test case(s) failed`);
}

/** Live impact over Properties / Inquiries / Rental Applications (read-only). */
async function impact() {
  const require = createRequire(import.meta.url);
  const { google } = require("googleapis");
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  const tab = async (name) => {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID, range: `'${name}'!A:ZZ` });
    const [h, ...rows] = r.data.values ?? [[]];
    return rows.map((row) => Object.fromEntries(h.map((k, i) => [String(k).trim(), row[i] ?? ""])));
  };
  const norm = fnOf(NEW_LINE), base = fnOf(BASE_LINE);
  const props = (await tab("Properties")).filter((p) => String(p.street_address).trim());
  const coll = (fn) => { const m = new Map(), out = []; for (const p of props) { const k = fn(p.street_address); if (m.has(k)) out.push(`${m.get(k)} <-> ${p.street_address}`); else m.set(k, p.street_address); } return out; };
  const added = coll(norm).filter((c) => !coll(base).includes(c));
  console.log(`  ${added.length ? "✗" : "✓"} no Properties rows newly collide (${props.length} rows)`);
  for (const c of added) console.log(`      NEW COLLISION ${c}`);
  const key = (fn, a) => { const n = fn(a); if (!n) return ""; const hit = props.filter((p) => fn(p.street_address) === n || fn(p.property_key) === n); return hit.length === 1 ? hit[0].property_key : hit.length ? `AMBIGUOUS(${hit.length})` : ""; };
  for (const t of ["Inquiries", "Rental Applications"]) {
    const seen = new Set();
    for (const r of await tab(t)) {
      const a = String(r.property_address ?? "").trim(); if (!a || seen.has(a)) continue; seen.add(a);
      const o = key(base, a), n = key(norm, a);
      if (o !== n) console.log(`  · ${t}: "${a}"  ${o || "(none)"} -> ${n || "(none)"}`);
    }
  }
  return added.length === 0;
}

const BASE = "https://automation.rentingfreedom.com/api/v1";
const api = (p, init = {}) => fetch(BASE + p, { ...init, headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY, "Content-Type": "application/json", ...(init.headers ?? {}) } });
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({ name: w.name, nodes: w.nodes, connections: w.connections, settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))), staticData: w.staticData ?? null });
const die = (m) => { console.error("✗ " + m); process.exit(1); };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const APPLY = process.argv.includes("--apply");
  const REVERT = process.argv.includes("--revert");
  console.log("═".repeat(72));
  console.log(`ADDRESS POINTE FOLD${REVERT ? "  (REVERT)" : ""}${APPLY ? "" : "  (dry run)"}`);
  console.log("═".repeat(72));
  console.log("\nSelf-test");
  try { selfTest(); } catch (e) { die(e.message); }
  if (!REVERT) { console.log("\nLive impact (read-only)"); if (!(await impact())) die("new Properties collision — refusing"); }
  if (!process.env.N8N_API_KEY) die("N8N_API_KEY missing from .env.local — cannot read or patch n8n");

  const plans = [];
  for (const t of TARGETS) {
    const wf = await (await api(`/workflows/${t.wf}`)).json();
    if (!wf.nodes) die(`could not fetch ${t.wf}`);
    const node = wf.nodes.find((n) => n.name === t.node);
    if (!node) die(`"${t.node}" not found in ${t.wf}`);
    const before = String(node.parameters.jsCode ?? "");
    let after; try { after = patchCode(before, REVERT); } catch (e) { die(`${t.wf} "${t.node}": ${e.message}`); }
    console.log(`\n${wf.name}  active=${wf.active}  errorWorkflow=${wf.settings?.errorWorkflow}`);
    console.log(`  "${t.node}": ${before === after ? (REVERT ? "already reverted" : "already applied") : "will change"}`);
    plans.push({ ...t, wf_json: wf, node, before, after });
  }
  const todo = plans.filter((p) => p.before !== p.after);
  if (!todo.length) { console.log("\n✓ nothing to do."); process.exit(0); }
  if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply."); process.exit(0); }

  mkdirSync(BACKUP_DIR, { recursive: true });
  for (const p of todo) {
    const bp = `${BACKUP_DIR}/${p.wf}.json`;
    if (!REVERT && !existsSync(bp)) { writeFileSync(bp, JSON.stringify(p.wf_json, null, 2)); console.log(`✓ backup n8n/BEFORE-address-pointe-fold/${p.wf}.json`); }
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
