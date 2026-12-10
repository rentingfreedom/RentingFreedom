#!/usr/bin/env node
/**
 * Teach the two Cal.com workflows the self-hosted Cal.diy event-type ids, alongside the hosted ones.
 *
 *   node scripts/n8n-add-caldiy-event-type-ids.mjs                    # dry run
 *   CALDIY_API_KEY=... node scripts/n8n-add-caldiy-event-type-ids.mjs --apply
 *   node scripts/n8n-add-caldiy-event-type-ids.mjs --revert --apply
 *   node scripts/n8n-add-caldiy-event-type-ids.mjs --emit-js <dir>    # patched jsCode, for verifiers
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 * RF is moving from hosted Cal.com to a self-hosted Cal.diy at booking.rentingfreedom.com
 * (handoff: ~/caldiy-rf-test/HANDOFF.md). During the overlap BOTH systems send booking
 * webhooks to the same n8n endpoints. Eight Code nodes classify a booking by HOSTED
 * eventTypeId (6483828 = consult, 6483829 = walkthrough, anything else = showing). On
 * Cal.diy those two event types are 35 and 6, so without this a Cal.diy consult would be
 * classified as a self-guided SHOWING: the Booking Handler would look its slug up in
 * Properties and throw, and Immediate Sends would send showing copy.
 *
 * Each `classify()` copy gets `|| id === <cal.diy id>` on its two lines. All eight stay
 * byte-identical (non-showing-skip-verify section E asserts two of them agree).
 *
 * Second change, `Parse Booking` only: Cal.diy's webhook payload has no `eventTypeTitle`
 * (verified 2026-12-05 against a real captured payload). The node then fell back to
 * `title`, which on Cal.diy is "<event> between Justin Artis and <lead>" unless the event
 * type sets a custom name. Showings set one (customName = title), the consult and
 * walk-through do not. Both systems send `eventTitle` (the event type's title), so it is
 * inserted as the second fallback. Hosted payloads carry eventTypeTitle, so hosted
 * behaviour is unchanged.
 *
 * ── Why the extra ids cannot cost a real showing its door code ──────────────
 * The dangerous direction is a real showing classified as consult/walkthrough: no
 * Showings row, no code, no alert. --apply refuses unless:
 *   - no Properties row's cal_event_type_id is 6, 35, 6483828 or 6483829, and
 *   - on Cal.diy, id 35 is slug 45-minute-initial-consult and id 6 is property-walk-through
 *     (so the numbers are the right event types, read live, not copied from a note).
 * Hosted ids are 7 digits, so hosted can never send 6 or 35.
 *
 * Marker CALDIY_EVENT_TYPE_IDS_MARKER, backup n8n/BEFORE-caldiy-event-type-ids/.
 * Verifiers updated in the same change: non-showing-skip-verify.mjs (+ mutations),
 * cal-booking-notify-verify.mjs.
 */

import { readFileSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import { createRequire } from "module";

const __dirname = dirname(fileURLToPath(import.meta.url));
for (const line of readFileSync(resolve(__dirname, "../.env.local"), "utf8").split("\n")) {
  const t = line.trim(); if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("="); if (i === -1) continue;
  const k = t.slice(0, i).trim();
  if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
}

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const EMIT_JS = (() => { const i = process.argv.indexOf("--emit-js"); return i === -1 ? null : process.argv[i + 1]; })();

const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const MARKER = "CALDIY_EVENT_TYPE_IDS_MARKER";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-caldiy-event-type-ids");

export const HOSTED_CONSULT = 6483828, HOSTED_WALK = 6483829;
export const SELF_CONSULT = 35, SELF_WALK = 6;

const TARGETS = {
  gR6FWXMcc08ps8LT: ["Parse Created Booking"],
  "5LwTZS4dw5qmInL2": [
    "Parse Booking", "Classify & Build Row", "Build Confirmation Email", "Build Cancellation Email",
    "Parse Reschedule", "Build Staff Cancellation", "Classify Lead Cancellation",
  ],
};

const EDITS = [
  {
    nodes: "all",
    from: `if (id === ${HOSTED_WALK}) return 'walkthrough';`,
    to: `if (id === ${HOSTED_WALK} || id === ${SELF_WALK}) return 'walkthrough'; // ${MARKER}: hosted Cal.com || booking.rentingfreedom.com`,
  },
  {
    nodes: "all",
    from: `if (id === ${HOSTED_CONSULT}) return 'consult';`,
    to: `if (id === ${HOSTED_CONSULT} || id === ${SELF_CONSULT}) return 'consult';`,
  },
  {
    nodes: ["Parse Booking"],
    from: "const eventTypeTitle = booking.eventTypeTitle ?? booking.title ?? '';",
    to: `const eventTypeTitle = booking.eventTypeTitle ?? booking.eventTitle ?? booking.title ?? ''; // ${MARKER}: Cal.diy sends eventTitle, not eventTypeTitle`,
  },
];

const done = (code = 0) => { process.exitCode = code; };
const api = async (path, init) => {
  const r = await fetch(BASE + path, { ...init, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${r.status} ${await r.text()}`);
  return r.json();
};
const SETTINGS_KEYS = ["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"];
const putBody = (w) => ({
  name: w.name, nodes: w.nodes, connections: w.connections,
  settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => SETTINGS_KEYS.includes(k))),
  staticData: w.staticData ?? null,
});
const count = (s, sub) => s.split(sub).length - 1;
const hash = (o) => createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 12);
const fileName = (node) => node.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + ".js";

function patch(code, nodeName) {
  let out = code;
  const log = [];
  for (const e of EDITS) {
    if (e.nodes !== "all" && !e.nodes.includes(nodeName)) continue;
    const [a, b] = REVERT ? [e.to, e.from] : [e.from, e.to];
    const nA = count(out, a), nB = count(out, b);
    if (nA === 0 && nB === 1) { log.push(`already ${REVERT ? "reverted" : "applied"}: ${b.slice(0, 60)}…`); continue; }
    if (nA !== 1) throw new Error(`${nodeName}: expected exactly one "${a.slice(0, 70)}…", found ${nA}. Refusing.`);
    out = out.replace(a, b);
    log.push(`${REVERT ? "revert" : "edit"}: ${a.slice(0, 60)}… -> ${b.slice(0, 80)}…`);
  }
  return { out, log };
}

// ── safety: ids must be the right event types and must not collide with any property ──
async function collisionCheck() {
  const problems = [];
  let google;
  try { ({ google } = createRequire(import.meta.url)(resolve(__dirname, "../node_modules/googleapis"))); } catch { /* reported below */ }
  if (!google) { problems.push("googleapis not loadable (needed for the Properties collision check)"); return problems; }
  const sheets = google.sheets({ version: "v4", auth: new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  }) });
  const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: "1wo_G5EVfT80lUd-2FFi_TVrCQuiXTPrpdVIG1Tr_iuw", range: "Properties!A:ZZ" })).data.values ?? [];
  const idCol = rows[0].map((h) => String(h).trim()).indexOf("cal_event_type_id");
  const bad = rows.slice(1).map((r) => String(r[idCol] ?? "").trim()).filter((v) => [SELF_WALK, SELF_CONSULT, HOSTED_WALK, HOSTED_CONSULT].map(String).includes(v));
  console.log(`collision: ${rows.length - 1} Properties rows, ${bad.length} using a consult/walkthrough id`);
  if (bad.length) problems.push(`Properties rows use reserved ids: ${bad.join(", ")}`);

  const ck = process.env.CALDIY_API_KEY;
  if (!ck) { problems.push("CALDIY_API_KEY not set: cannot confirm ids 35/6 on Cal.diy"); return problems; }
  for (const [id, slug] of [[SELF_CONSULT, "45-minute-initial-consult"], [SELF_WALK, "property-walk-through"]]) {
    const r = await fetch(`https://booking.rentingfreedom.com/api/v2/event-types/${id}`, { headers: { Authorization: `Bearer ${ck}`, "cal-api-version": "2024-06-14" } });
    const got = (await r.json().catch(() => null))?.data?.slug;
    console.log(`cal.diy: event type ${id} slug=${got}`);
    if (got !== slug) problems.push(`Cal.diy event type ${id} is "${got}", expected "${slug}"`);
  }
  return problems;
}

// ─────────────────────────────────────────────────────────────────────────────
console.log(`${REVERT ? "REVERT" : "APPLY"} ${MARKER} — ${APPLY ? "LIVE" : "dry run"}\n`);
const plan = [];
for (const [wfId, nodes] of Object.entries(TARGETS)) {
  const wf = await api(`/workflows/${wfId}`);
  const changes = [];
  for (const name of nodes) {
    const node = wf.nodes.find((n) => n.name === name);
    if (!node?.parameters?.jsCode) throw new Error(`${wf.name}: node "${name}" not found or has no jsCode`);
    const { out, log } = patch(node.parameters.jsCode, name);
    console.log(`${wfId} :: ${name}\n   ${log.join("\n   ")}`);
    if (EMIT_JS) { mkdirSync(EMIT_JS, { recursive: true }); writeFileSync(resolve(EMIT_JS, fileName(name)), out); }
    if (out !== node.parameters.jsCode) changes.push({ name, out });
  }
  plan.push({ wfId, wf, changes });
}
if (EMIT_JS) {
  // non-showing-skip-verify expects this exact name for the Booking Handler node.
  const pcb = resolve(EMIT_JS, fileName("Parse Created Booking"));
  if (existsSync(pcb)) writeFileSync(resolve(EMIT_JS, "Parse-Created-Booking.js"), readFileSync(pcb, "utf8"));
  console.log(`\npatched jsCode written to ${EMIT_JS}`);
}

const total = plan.reduce((n, p) => n + p.changes.length, 0);
console.log(`\n${total} node(s) would change.`);
if (!APPLY || total === 0) { console.log(APPLY ? "Nothing to do." : "Dry run: nothing written."); done(0); }
else {
  if (!REVERT) {
    const problems = await collisionCheck();
    if (problems.length) { console.log(`\nREFUSING:\n - ${problems.join("\n - ")}`); done(1); }
  }
  if (process.exitCode !== 1) {
    mkdirSync(BACKUP_DIR, { recursive: true });
    for (const { wfId, wf, changes } of plan) {
      if (!changes.length) continue;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      writeFileSync(resolve(BACKUP_DIR, `${wfId}.${REVERT ? "pre-revert" : "pre-apply"}.${stamp}.json`), JSON.stringify(wf, null, 2));
      const before = Object.fromEntries(wf.nodes.map((n) => [n.name, hash(n)]));
      const changed = new Set(changes.map((c) => c.name));
      const next = structuredClone(wf);
      for (const c of changes) next.nodes.find((n) => n.name === c.name).parameters.jsCode = c.out;
      await api(`/workflows/${wfId}`, { method: "PUT", body: JSON.stringify(putBody(next)) });
      const after = await api(`/workflows/${wfId}`);
      const drift = after.nodes.filter((n) => !changed.has(n.name) && before[n.name] !== hash(n)).map((n) => n.name);
      const ok = changes.every((c) => after.nodes.find((n) => n.name === c.name).parameters.jsCode === c.out);
      console.log(`${wfId}: PUT done. patched nodes match=${ok}, other nodes changed=${drift.length ? drift.join(",") : "none"}, active=${after.active}, errorWorkflow=${after.settings?.errorWorkflow ?? "-"}, connections unchanged=${hash(after.connections) === hash(wf.connections)}`);
      if (!ok || drift.length || after.active !== wf.active || after.settings?.errorWorkflow !== wf.settings?.errorWorkflow) {
        console.log(`  !! post-PUT check FAILED for ${wfId}. Backup: ${BACKUP_DIR}`);
        done(1);
      }
    }
  }
}
