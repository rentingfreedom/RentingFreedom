#!/usr/bin/env node
/**
 * Verifier for ADDRESS_SUFFIX_FOLD_MARKER (scripts/n8n-fix-address-suffix-fold.mjs).
 *
 *   node scripts/address-suffix-fold-verify.mjs
 *
 * Read-only. Pulls the LIVE jsCode of both matcher nodes. If not yet patched, it
 * applies the builder's transform IN MEMORY, so this runs before and after
 * --apply. Then:
 *   A  both nodes carry a byte-identical normalizeAddress block
 *   B  behaviour cases, incl. the Kitridge incident
 *   C  non-vacuity: the ORIGINAL function must fail the Kitridge case
 *   D  live impact: no two Properties rows newly collide, and every historical
 *      Inquiries / Rental Applications address whose match changes is listed
 */

import { createRequire } from "module";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { TARGETS, MARKER, OLD_LINE, patchCode } from "./n8n-fix-address-suffix-fold.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) pass++; else fail++; console.log(`  ${cond ? "✓" : "✗"} ${label}`); };

const BASE = "https://automation.rentingfreedom.com/api/v1";
const H = { "X-N8N-API-KEY": process.env.N8N_API_KEY };

// The normalizeAddress block = from the marker comment (if any) through the function line.
function extractBlock(code) {
  const lines = code.split("\n");
  const fi = lines.findIndex((l) => l.startsWith("function normalizeAddress("));
  if (fi === -1) throw new Error("normalizeAddress not found");
  let start = fi;
  while (start > 0 && (lines[start - 1].startsWith("const SUFFIX_FOLD") || lines[start - 1].includes(MARKER))) start--;
  return lines.slice(start, fi + 1).join("\n");
}
const compile = (block) => new Function(`${block}\nreturn normalizeAddress;`)();

console.log("═".repeat(72));
console.log("ADDRESS SUFFIX FOLD — VERIFY");
console.log("═".repeat(72));

// ── A ───────────────────────────────────────────────────────────────────────
console.log("\nA. live nodes");
const blocks = [];
for (const t of TARGETS) {
  const wf = await (await fetch(`${BASE}/workflows/${t.wf}`, { headers: H })).json();
  const code = String(wf.nodes.find((n) => n.name === t.node).parameters.jsCode);
  const live = code.includes(MARKER);
  console.log(`  · ${t.wf} "${t.node}": ${live ? "PATCHED (live)" : "unpatched — testing in-memory transform"}`);
  blocks.push(extractBlock(live ? code : patchCode(code)));
}
ok(blocks.every((b) => b === blocks[0]), "A1 both nodes' normalizeAddress blocks are byte-identical");
ok(blocks[0].includes(MARKER), "A2 block carries the marker");

const norm = compile(blocks[0]);
const oldNorm = compile(OLD_LINE);
const eq = (a, b) => norm(a) === norm(b);

// ── B ───────────────────────────────────────────────────────────────────────
console.log("\nB. behaviour");
ok(eq("105 Kitridge Point", "105 Kitridge Pt"), "B1 Kitridge Point == Kitridge Pt (the incident)");
ok(eq("105 Kitridge Point", "105-kitridge-pt"), "B2 Kitridge Point == property_key 105-kitridge-pt");
ok(eq("130 Sandtrap Road", "130 Sandtrap Rd"), "B3 existing suffix strip unchanged (Road/Rd)");
ok(eq("296 Blue Haw Drive", "296 Blue Haw Dr"), "B4 existing suffix strip unchanged (Drive/Dr)");
ok(eq("104 Hawthorne Landing Dr", "104 Hawthorne Lndg Dr"), "B5 Landing == Lndg");
ok(eq("12 Oak Parkway", "12 Oak Pkwy") && eq("9 Elm Trail", "9 Elm Trl") && eq("3 Bay Cove", "3 Bay Cv"), "B6 Parkway/Trail/Cove fold");
ok(!eq("105 Kitridge Pt", "107 Kitridge Pt"), "B7 different house numbers still differ");
ok(!eq("105 Kitridge Pt", "105 Kitridge Ct"), "B8 Pt vs Ct differ (Ct is stripped, Pt is kept)");
ok(!eq("12 Sandy Point Dr", "12 Sandy Dr"), "B9 a name word 'Point' is folded, not deleted");
ok(norm("105 KITRIDGE POINT, Apt 2") === "105kitridgept2", "B10 case, punctuation and unit designators as before");
ok(norm("") === "" && norm(null) === "" && norm(undefined) === "", "B11 empty/null safe");
ok(norm("100 Pointer Ln") === oldNorm("100 Pointer Ln"), "B12 word boundary: 'Pointer' is untouched");

// ── C ───────────────────────────────────────────────────────────────────────
console.log("\nC. non-vacuity");
ok(oldNorm("105 Kitridge Point") !== oldNorm("105 Kitridge Pt"), "C1 the ORIGINAL function fails B1 (the bug reproduces)");

// ── D ───────────────────────────────────────────────────────────────────────
console.log("\nD. live impact");
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim(); if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}
const { google } = require("googleapis");
const { GoogleAuth } = require("google-auth-library");
const auth = new GoogleAuth({
  credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n") },
  scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
});
const sheets = google.sheets({ version: "v4", auth });
async function tab(name) {
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID, range: `${name}!A:ZZ` });
  const rows = r.data.values ?? []; const h = rows[0].map((x) => String(x).trim());
  return rows.slice(1).map((row) => Object.fromEntries(h.map((k, i) => [k, row[i] ?? ""])));
}
const props = (await tab("Properties")).filter((p) => String(p.street_address).trim());

function collisions(fn) {
  const seen = new Map(), out = [];
  for (const p of props) { const k = fn(p.street_address); if (seen.has(k)) out.push(`${seen.get(k)} <-> ${p.street_address}`); else seen.set(k, p.street_address); }
  return out;
}
const oldC = collisions(oldNorm), newC = collisions(norm);
const added = newC.filter((c) => !oldC.includes(c));
ok(added.length === 0, `D1 no Properties rows newly collide (${props.length} rows; pre-existing collisions: ${oldC.length})`);
for (const c of added) console.log(`      NEW COLLISION ${c}`);

const matchKey = (fn, addr) => {
  const n = fn(addr); if (!n) return "";
  const hit = props.filter((p) => fn(p.street_address) === n || fn(p.property_key) === n);
  return hit.length === 1 ? hit[0].property_key : hit.length ? `AMBIGUOUS(${hit.length})` : "";
};
const changes = [];
for (const [tabName, col] of [["Inquiries", "property_address"], ["Rental Applications", "property_address"]]) {
  const seen = new Set();
  for (const r of await tab(tabName)) {
    const a = String(r[col] ?? "").trim(); if (!a || seen.has(a)) continue; seen.add(a);
    const o = matchKey(oldNorm, a), n = matchKey(norm, a);
    if (o !== n) changes.push(`${tabName}: "${a}"  ${o || "(none)"} -> ${n || "(none)"}`);
  }
}
console.log(`  · historical addresses whose match changes: ${changes.length}`);
for (const c of changes) console.log(`      ${c}`);
ok(changes.every((c) => c.includes("  (none) -> ") && /-> [a-z0-9-]+$/.test(c)),"D2 every change is unmatched -> a single property (nothing lost or made ambiguous)");
ok(changes.some((c) => c.includes("105 Kitridge Point") && c.endsWith("105-kitridge-pt")), "D3 the Kitridge applications would now match 105-kitridge-pt");

console.log(`\n${"─".repeat(72)}\n${fail ? "✗" : "✓"} ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
