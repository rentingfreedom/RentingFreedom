#!/usr/bin/env node
/**
 * CONSULT_FOLLOWUP_COPY_MARKER (Justin, 2026-12-10): reword the consult
 * "Ready to Decide?" follow-ups. Replaces the "schedule a property walk
 * through [link]" step with Emily's contact details and Justin's contact info.
 *
 * Four messages, consult category ONLY (showing branches untouched):
 *   followup_3day_email, followup_7day_email   - middle paragraph replaced
 *   followup_3day_sms (consult branch)         - walkthrough-link sentence replaced
 *   followup_7day_sms                          - new text appended
 *
 * One node: `Build Message` in 3hGnl6mPnu2AMbZ1 (Cal Reminder - Cron Poll).
 * The day-0 `followup` email is deliberately NOT changed.
 *
 *   node scripts/n8n-consult-followup-copy.mjs            # dry run
 *   node scripts/n8n-consult-followup-copy.mjs --apply
 *   node scripts/n8n-consult-followup-copy.mjs --revert --apply
 *
 * Idempotent (marker). Backup in n8n/BEFORE-consult-followup-copy/.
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
if (!KEY) { console.error("✗ N8N_API_KEY missing"); process.exit(1); }

const APPLY = process.argv.includes("--apply");
const REVERT = process.argv.includes("--revert");
const BASE = "https://automation.rentingfreedom.com/api/v1";
const WF_ID = "3hGnl6mPnu2AMbZ1";
const MARKER = "CONSULT_FOLLOWUP_COPY_MARKER";
const ALLOWED_SETTINGS = new Set(["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"]);

async function n8n(path, opts = {}) {
  const r = await fetch(BASE + path, { ...opts, headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json" } , ...(opts.body ? { body: opts.body } : {}), method: opts.method || "GET" });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
}

const cacheDir = resolve(__dirname, "../n8n/BEFORE-consult-followup-copy");
mkdirSync(cacheDir, { recursive: true });

const got = await n8n(`/workflows/${WF_ID}`);
if (got.status !== 200) { console.error(`✗ fetch failed ${got.status}`); process.exit(1); }
const wf = got.body;
const node = wf.nodes.find((n) => n.name === "Build Message");
if (!node) { console.error('✗ node "Build Message" not found'); process.exit(1); }
const code = node.parameters.jsCode;
const applied = code.includes(MARKER);
if (!applied) writeFileSync(`${cacheDir}/${WF_ID}.json`, JSON.stringify(wf, null, 2)); // never clobber the pre-change backup

// ── new copy (Justin, verbatim) ───────────────────────────────────────────
const NEW_PARA =
  "The next step would be to schedule a property walkthrough. You can contact Emily to schedule at Phone: (854) 246-0756 or Email: Emilye@rentingfreedom.com. If you have any questions feel free to reach out to me at contact@rentingfreedom.com or 843-806-3854.";

// Email body (3-day non-showing and 7-day are byte-identical today).
const OLD_EMAIL_MID =
  "The next step would be to schedule a property walk through using the following link <a href=\"${walkthroughUrl}\">Schedule Property Walkthrough</a>. If you have any additional questions please respond to this email.";
const NEW_EMAIL_MID = NEW_PARA;

// SMS 3-day consult branch
const OLD_SMS3 =
  "message = `Hi ${d.invitee_first_name}, If you want to move forward with us managing your home here is a link to schedule your property walk through ${walkthroughUrl}`;";
const NEW_SMS3 =
  "message = `Hi ${d.invitee_first_name}, If you want to move forward with us managing your home: " + NEW_PARA + "`; // " + MARKER;

// SMS 7-day
const OLD_SMS7 =
  "message = `Hi ${d.invitee_first_name}, I am following up to see if you had any more questions or would like to move forward with us managing your home. Disregard this if you already reached back out, thanks!`;";
const NEW_SMS7 =
  "message = `Hi ${d.invitee_first_name}, I am following up to see if you had any more questions or would like to move forward with us managing your home. Disregard this if you already reached back out, thanks! " + NEW_PARA + "`; // " + MARKER;

const count = (s, sub) => s.split(sub).length - 1;
let next;
if (REVERT) {
  if (!applied) { console.log("✓ already reverted"); process.exit(0); }
  next = code.split(NEW_EMAIL_MID).join(OLD_EMAIL_MID).replace(NEW_SMS3, OLD_SMS3).replace(NEW_SMS7, OLD_SMS7);
  if (next.includes(MARKER)) { console.error("✗ revert incomplete — refusing"); process.exit(1); }
} else {
  if (applied) { console.log("✓ already patched"); process.exit(0); }
  const problems = [];
  if (count(code, OLD_EMAIL_MID) !== 2) problems.push(`email middle paragraph: expected 2 occurrences (3-day consult, 7-day), found ${count(code, OLD_EMAIL_MID)}`);
  if (count(code, OLD_SMS3) !== 1) problems.push(`3-day SMS consult line: found ${count(code, OLD_SMS3)}`);
  if (count(code, OLD_SMS7) !== 1) problems.push(`7-day SMS line: found ${count(code, OLD_SMS7)}`);
  if (problems.length) { console.error("✗ expected code not found, refusing to guess:\n  " + problems.join("\n  ")); process.exit(1); }
  next = code.split(OLD_EMAIL_MID).join(NEW_EMAIL_MID).replace(OLD_SMS3, NEW_SMS3).replace(OLD_SMS7, NEW_SMS7);
  next += "\n// " + MARKER + "\n";
  // syntax check the whole node
  try { new Function("$json", "$", `return (async()=>{${next}})`); } catch (e) { console.error("✗ patched code does not parse: " + e.message); process.exit(1); }
  console.log("· patched: 2 emails (middle paragraph), 3-day SMS (consult), 7-day SMS");
}
node.parameters.jsCode = next;

if (!APPLY) { console.log("(dry run — not pushed)"); process.exit(0); }
const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
const put = await n8n(`/workflows/${WF_ID}`, {
  method: "PUT",
  body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
});
if (put.status >= 300) { console.error(`✗ PUT failed ${put.status}: ${JSON.stringify(put.body).slice(0, 500)} — re-fetch before assuming unchanged (gotcha 22)`); process.exit(1); }
console.log(`✓ pushed (active=${put.body.active})`);
