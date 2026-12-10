#!/usr/bin/env node
/**
 * Access Code Dispatch: a showing with no usable phone must not block the queue.
 *
 *   node scripts/n8n-dispatch-skip-phoneless.mjs                  # dry run
 *   node scripts/n8n-dispatch-skip-phoneless.mjs --emit-js <dir>  # write patched jsCode, push nothing
 *   node scripts/n8n-dispatch-skip-phoneless.mjs --apply
 *   node scripts/n8n-dispatch-skip-phoneless.mjs --revert --apply
 *
 * ── Why ──────────────────────────────────────────────────────────────────
 * 2026-11-02. Garrett Kaplan booked 1171 Dingle Rd (11:30 AM ET) from a bare
 * cal link, so `Showings.person_phone` was empty (the Jeff Ramsden shape,
 * NO_PHONE_ALERT_MARKER). DISPATCH_ONE_PER_TICK_MARKER hands the loop only
 * the SOONEST ready row, and a failed send leaves the row ready by design
 * (it goes straight to Loop Back, no stamp) — so his row was picked on every
 * tick from 14:30Z to 16:25Z: a Populife code minted, Twilio 400, repeat.
 *
 * Aneisa Langston (3044) was second in line for 107 Woodvine Way at 12:00 PM
 * ET. Her T-2h (15:00Z) and T-1h (16:00Z) sends were both starved; she got her
 * code at 16:30Z, 30 minutes before the showing (executions 80550-80645).
 *
 * ── The fix ──────────────────────────────────────────────────────────────
 * `Find Ready Showings` excludes a row whose `person_phone` has fewer than 10
 * digits. Such a row can never be texted (`Build SMS (Cron)` sends to
 * `row.person_phone`), so excluding it changes nothing for that lead and
 * stops it blocking the leads behind it. It also stops a Populife code being
 * minted for it every five minutes.
 *
 * The predicate is byte-for-byte the sweep's `hasUsablePhone`
 * (NO_PHONE_ALERT_MARKER in `Find Missed Codes`), so every row skipped here
 * is one the Missed Access Code Sweep texts staff about ("NO PHONE ... send
 * it by hand") in its UPCOMING window, and again as `no_code_sent` once the
 * showing passes. Skipping is not silent. If someone adds the phone to the
 * Showings row by hand, the row becomes ready on the next tick.
 *
 * Residual, NOT fixed here: a row WITH ten digits whose send still fails
 * (e.g. a number Twilio rejects, or a Populife outage) blocks the queue the
 * same way. That needs a decision about failure stamping on the
 * highest-consequence send path.
 *
 * Marker DISPATCH_SKIP_PHONELESS_MARKER, backup n8n/BEFORE-dispatch-skip-phoneless/.
 */

import { readFileSync, mkdirSync, writeFileSync } from "fs";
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
const EMIT_DIR = (() => { const i = process.argv.indexOf("--emit-js"); return i === -1 ? null : process.argv[i + 1]; })();
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const WF_ID = "ztUEx7Htu620SLbj";
const MARKER = "DISPATCH_SKIP_PHONELESS_MARKER";
const PREREQ = "DISPATCH_ONE_PER_TICK_MARKER";
const BACKUP_DIR = resolve(__dirname, "../n8n/BEFORE-dispatch-skip-phoneless");
const FIND = "Find Ready Showings";
const SMS = "Build SMS (Cron)";

const done = (code = 0) => { process.exitCode = code; return { halt: true }; };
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
const J = (...lines) => lines.join("\n");

// Two anchors: the filter's opening line, and the early return right after it.
const FROM_FILTER = J(
  "const ready = rows.filter(r => {",
  "  if (!['scheduled', 'code_sent'].includes(String(r.status ?? '').trim())) return false;",
);
const TO_FILTER = J(
  "// " + MARKER + " (2026-11-02): a row with no usable phone can never be texted",
  "// (Build SMS (Cron) sends to row.person_phone), and because a failed send",
  "// leaves the row ready, the one-per-tick queue picked it forever and starved",
  "// every showing behind it. Same predicate as the sweep's no_phone finding,",
  "// so each skipped row is one staff are already alerted to.",
  "const hasUsablePhone = (s) => String(s?.person_phone ?? '').replace(/\\D/g, '').length >= 10;",
  "const skippedNoPhone = [];",
  "const ready = rows.filter(r => {",
  "  if (!['scheduled', 'code_sent'].includes(String(r.status ?? '').trim())) return false;",
);
const FROM_TAIL = J(
  "  return need2h || need1h;",
  "});",
  "",
  "if (ready.length === 0) return [{ json: { hasReady: false } }];",
);
const TO_TAIL = J(
  "  if (!(need2h || need1h)) return false;",
  "  if (!hasUsablePhone(r)) { skippedNoPhone.push(r); return false; }",
  "  return true;",
  "});",
  "",
  "if (skippedNoPhone.length) {",
  "  console.log('[dispatch-skip-phoneless] ' + skippedNoPhone.length + ' due row(s) skipped, no usable person_phone: ' +",
  "    skippedNoPhone.map(r => r.booking_uid + ' (' + r.showing_time + ', ' + (r.property_key || r.property_address || '?') + ')').join(', '));",
  "}",
  "if (ready.length === 0) return [{ json: { hasReady: false } }];",
);

const patch = (code) => code.replace(FROM_FILTER, TO_FILTER).replace(FROM_TAIL, TO_TAIL);
const unpatch = (code) => code.replace(TO_FILTER, FROM_FILTER).replace(TO_TAIL, FROM_TAIL);
const count = (s, sub) => s.split(sub).length - 1;

async function main() {
  console.log("═".repeat(72));
  console.log(`DISPATCH SKIP PHONELESS — ${REVERT ? "REVERT" : "ADD"}${APPLY ? "" : EMIT_DIR ? "  (emit-js)" : "  (dry run)"}`);
  console.log("═".repeat(72));

  const w = await api(`/workflows/${WF_ID}`);
  console.log(`\nWorkflow: ${w.name} (active=${w.active}, nodes=${w.nodes.length})`);
  const node = w.nodes.find((n) => n.name === FIND);
  if (!node) { console.error(`✗ node "${FIND}" is missing — refusing.`); return done(1); }
  const code = node.parameters.jsCode;
  const present = code.includes(MARKER);
  console.log(`  already present: ${present}`);

  let next;
  if (REVERT) {
    if (!present) { console.log("\n✓ Nothing to revert (idempotent)."); return done(0); }
    if (count(code, TO_FILTER) !== 1 || count(code, TO_TAIL) !== 1) {
      console.error("✗ patched blocks not found verbatim — restore from n8n/BEFORE-dispatch-skip-phoneless/."); return done(1);
    }
    next = unpatch(code);
    if (next.includes(MARKER)) { console.error("✗ marker survived the revert — refusing."); return done(1); }
    console.log("\nPlanned: phoneless rows become dispatchable again.");
  } else {
    if (present) { console.log("\n✓ Already applied (idempotent)."); return done(0); }
    const nf = count(code, FROM_FILTER), nt = count(code, FROM_TAIL);
    if (nf !== 1 || nt !== 1) {
      console.error(`✗ expected exactly 1 match for each anchor, found filter=${nf} tail=${nt} — refusing to patch text I can't pin down.`); return done(1);
    }
    // The starvation only exists because of one-per-tick; if that is gone this
    // patch is reasoning about a node that has changed shape.
    if (!code.includes(PREREQ)) { console.error(`✗ ${PREREQ} is not in "${FIND}" — the node has moved; re-check before applying.`); return done(1); }
    // The whole argument is "Build SMS sends to row.person_phone". If it ever
    // sends somewhere else, skipping on person_phone would drop sendable rows.
    const sms = w.nodes.find((n) => n.name === SMS)?.parameters?.jsCode ?? "";
    if (!/phone:\s*row\.person_phone\b/.test(sms)) {
      console.error(`✗ "${SMS}" no longer sends to row.person_phone — the skip would key on the wrong field. Refusing.`); return done(1);
    }
    next = patch(code);
    if (count(next, MARKER) !== 1) { console.error("✗ patch did not land exactly once — refusing."); return done(1); }
    console.log("\nPlanned: Find Ready Showings excludes due rows whose person_phone has < 10 digits, and logs them.");
  }

  if (EMIT_DIR) {
    mkdirSync(EMIT_DIR, { recursive: true });
    const p = `${EMIT_DIR}/${FIND.replace(/\s+/g, "-")}.js`;
    writeFileSync(p, next);
    // The two-window verifier's --js mode also needs these two, unchanged.
    const bh = await api(`/workflows/gR6FWXMcc08ps8LT`);
    writeFileSync(`${EMIT_DIR}/Build-Showing-Row.js`, bh.nodes.find((n) => n.name === "Build Showing Row").parameters.jsCode);
    writeFileSync(`${EMIT_DIR}/Build-SMS-(Cron).js`, w.nodes.find((n) => n.name === SMS).parameters.jsCode);
    console.log(`\nEmitted ${p} (+ Build-Showing-Row.js, Build-SMS-(Cron).js unchanged). Nothing pushed.`);
    return done(0);
  }

  if (!APPLY) { console.log("\nDry run — nothing pushed. Re-run with --apply."); return done(0); }

  mkdirSync(BACKUP_DIR, { recursive: true });
  writeFileSync(`${BACKUP_DIR}/${WF_ID}.json`, JSON.stringify(w, null, 2)); // fetched above, not yet mutated
  const beforeOthers = JSON.stringify({ c: w.connections, n: w.nodes.filter((n) => n.name !== FIND) });
  node.parameters.jsCode = next;
  await api(`/workflows/${WF_ID}`, { method: "PUT", body: JSON.stringify(putBody(w)) });

  // Re-fetch: a failed publish can still save (gotcha 22), and only FIND may have moved.
  const after = await api(`/workflows/${WF_ID}`);
  const landed = after.nodes.find((x) => x.name === FIND).parameters.jsCode.includes(MARKER) === !REVERT;
  const othersSame = JSON.stringify({ c: after.connections, n: after.nodes.filter((n) => n.name !== FIND) }) === beforeOthers;
  const ok = landed && othersSame && after.active === w.active;
  console.log(`\n${ok ? "✓" : "✗"} pushed (active=${after.active}, nodes=${after.nodes.length}, errorWorkflow=${after.settings?.errorWorkflow ?? "-"})`);
  if (!othersSame) console.log("  ✗ another node or the connections changed — inspect against the backup.");
  console.log(`  Backup: n8n/BEFORE-dispatch-skip-phoneless/${WF_ID}.json`);
  return done(ok ? 0 : 1);
}

await main();
