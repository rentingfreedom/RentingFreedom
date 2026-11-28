#!/usr/bin/env node
/**
 * READ-ONLY context gatherer for one `[RF-ALERT]` email — used by the scheduled
 * alert-triage task (docs/n8n-workflows.md, "Alert emails + Claude triage").
 *
 *   node scripts/alert-triage-context.mjs <file>
 *
 * <file> holds the email body (or just its JSON block). The script extracts the
 * `---RF-ALERT-JSON---` block, then prints what the system looks like NOW for
 * that alert: the failed execution and the workflow's recent runs, the current
 * Cal Bookings / Showings / Properties / Identity_Verifications rows, and FUB
 * text-message TIMING (bodies are not exposed by FUB) around the booking.
 *
 * It only ever issues GETs: n8n executions/workflows, FUB people/textMessages,
 * and a Sheets readonly-scoped read. It writes nothing anywhere, sends nothing.
 * Output is JSON on stdout so the triage task can reason over it.
 */
import { createRequire } from "module";
import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim(); const i = t.indexOf("=");
    if (!t || t.startsWith("#") || i === -1) continue;
    process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}

const file = process.argv[2];
if (!file || !existsSync(file)) { console.error("usage: node scripts/alert-triage-context.mjs <file-with-email-body>"); process.exit(2); }
const raw = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const m = raw.match(/---RF-ALERT-JSON---\s*([\s\S]*?)\s*---END-RF-ALERT-JSON---/);
let alert;
try { alert = JSON.parse(m ? m[1] : raw); } catch (e) { console.error(`✗ could not parse the RF-ALERT JSON block: ${e.message}`); process.exit(1); }

const N8N = "https://automation.rentingfreedom.com/api/v1";
const n8n = async (p) => {
  const r = await fetch(N8N + p, { headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY } });
  if (!r.ok) return { _error: `GET ${p} -> ${r.status}` };
  return r.json();
};
const FUB_H = {
  Authorization: "Basic " + Buffer.from((process.env.FUB_API_KEY ?? "") + ":").toString("base64"),
  "X-System": "RentingFreedom", "X-System-Key": "55e05a4d42e692a05db7be23f2178e04",
};
const fub = async (p) => {
  const r = await fetch("https://api.followupboss.com/v1" + p, { headers: FUB_H });
  if (!r.ok) return { _error: `GET ${p} -> ${r.status}` };
  return r.json();
};

let sheetsApi = null;
const readTab = async (tab) => {
  if (!sheetsApi) {
    const { google } = require("googleapis");
    const { GoogleAuth } = require("google-auth-library");
    const auth = new GoogleAuth({
      credentials: { client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
                     private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n") },
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    sheetsApi = google.sheets({ version: "v4", auth });
  }
  const r = await sheetsApi.spreadsheets.values.get({ spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID, range: `${tab}!A1:ZZ` });
  const rows = r.data.values ?? [];
  const h = (rows[0] ?? []).map((x) => String(x).trim());
  return rows.slice(1).map((row, i) => ({ _row: i + 2, ...Object.fromEntries(h.map((k, j) => [k, row[j] ?? ""])) }));
};
const scrub = (row) => {
  if (!row) return row;
  const o = { ...row };
  for (const k of ["access_code", "reconfirm_token"]) if (k in o) { o[k + "_present"] = String(o[k]).trim() !== ""; delete o[k]; }
  return o;
};
const last10 = (p) => String(p ?? "").replace(/\D/g, "").slice(-10);

// ── n8n helpers ───────────────────────────────────────────────────────────
async function executionSummary(id) {
  if (!id) return null;
  const e = await n8n(`/executions/${id}?includeData=true`);
  if (e._error) return e;
  const rd = e.data?.resultData ?? {};
  const nodes = Object.entries(rd.runData ?? {}).map(([name, runs]) => ({
    node: name, runs: runs.length,
    items_out: runs.reduce((s, r) => s + (r.data?.main?.[0]?.length ?? 0), 0),
    error: runs.find((r) => r.error)?.error?.message ?? null,
  }));
  return { id: e.id, status: e.status, mode: e.mode, startedAt: e.startedAt, stoppedAt: e.stoppedAt,
           lastNodeExecuted: rd.lastNodeExecuted ?? null, error: rd.error ? { message: rd.error.message, node: rd.error.node?.name ?? null, description: rd.error.description ?? null } : null,
           nodes };
}
async function recentRuns(workflowId, limit = 12) {
  if (!workflowId) return null;
  const r = await n8n(`/executions?workflowId=${workflowId}&limit=${limit}`);
  if (r._error) return r;
  return (r.data ?? []).map((e) => ({ id: e.id, status: e.status, mode: e.mode, startedAt: e.startedAt }));
}

// ── FUB helpers (narrowing is ASSERTED: gotchas 17 and 23) ────────────────
async function fubPerson(id) {
  if (!/^\d+$/.test(String(id ?? ""))) return null;
  const p = await fub(`/people/${id}?fields=allFields`);
  if (p._error) return p;
  if (String(p.id) !== String(id)) return { _error: `FUB returned person ${p.id} for ${id} (list fallback?) — ignored` };
  return { id: p.id, name: p.name, stage: p.stage, tags: p.tags, phones: (p.phones ?? []).map((x) => x.value),
           emails: (p.emails ?? []).map((x) => x.value), assignedTo: p.assignedTo, created: p.created };
}
async function fubFind({ email, phone }) {
  const out = [];
  if (email) {
    const r = await fub(`/people?email=${encodeURIComponent(email)}&limit=5`);
    for (const p of r.people ?? []) if ((p.emails ?? []).some((e) => String(e.value).toLowerCase() === String(email).toLowerCase())) out.push({ id: p.id, name: p.name, by: "email" });
  }
  if (last10(phone).length === 10) {
    const r = await fub(`/people?phone=${last10(phone)}&limit=5`);
    for (const p of r.people ?? []) if ((p.phones ?? []).some((x) => last10(x.value) === last10(phone))) out.push({ id: p.id, name: p.name, by: "phone" });
  }
  return out;
}
async function fubTexts(personId) {
  if (!/^\d+$/.test(String(personId ?? ""))) return null;
  const r = await fub(`/textMessages?personId=${personId}&limit=50&sort=-created`);
  if (r._error) return r;
  const rows = r.textmessages ?? r.textMessages ?? [];
  const mine = rows.filter((t) => String(t.personId) === String(personId));
  return {
    narrowed: mine.length === rows.length,   // false => FUB ignored the filter; do not trust
    texts: mine.map((t) => ({ id: t.id, created: t.created, isIncoming: t.isIncoming ?? null,
                              userId: t.userId ?? null, userName: t.userName ?? t.user ?? null,
                              status: t.status ?? null, toNumber: t.toNumber ?? null, fromNumber: t.fromNumber ?? null })),
  };
}

// ── per-type context ──────────────────────────────────────────────────────
const d = alert.data ?? {};
const ctx = { alert: { type: alert.type, key: alert.key, sent_at: alert.sent_at }, now: new Date().toISOString() };

try {
  switch (alert.type) {
    case "execution_failure":
      ctx.failed_execution = await executionSummary(d.failed_execution_id);
      ctx.recent_runs = await recentRuns(d.workflow_id);
      break;
    case "trigger_failure":
      ctx.recent_runs = await recentRuns(d.workflow_id, 20);
      break;
    case "all_clear":
      break;
    case "missed_code":
    case "no_lockbox": {
      const uid = alert.type === "missed_code" ? d.finding?.uid : d.showing?.booking_uid;
      const [cal, show, props] = await Promise.all([readTab("Cal Bookings"), readTab("Showings"), readTab("Properties")]);
      const b = cal.find((r) => r.booking_uid === uid) ?? null;
      const s = show.find((r) => r.booking_uid === uid) ?? null;
      const pk = s?.property_key || d.showing?.property_key || null;
      const prop = props.find((r) => pk && r.property_key === pk) ?? null;
      ctx.cal_booking_now = scrub(b);
      ctx.showing_now = scrub(s);
      ctx.property_now = prop ? { property_key: prop.property_key, street_address: prop.street_address, status: prop.status,
                                  populife_lock_id: prop.populife_lock_id, cal_event_type_id: prop.cal_event_type_id } : null;
      const pid = b?.fub_person_id || s?.person_id || "";
      ctx.fub_person = pid ? await fubPerson(pid)
        : { note: "no fub_person_id on the booking (plain link)", candidates: await fubFind({ email: b?.invitee_email, phone: b?.invitee_phone || s?.person_phone }) };
      const ids = pid ? [pid] : (ctx.fub_person.candidates ?? []).map((c) => c.id);
      ctx.fub_texts = {};
      for (const id of [...new Set(ids)].slice(0, 3)) ctx.fub_texts[id] = await fubTexts(id);
      ctx.booking_created_at = b?.created_at ?? null;
      ctx.showing_start = b?.start_time ?? s?.showing_time ?? null;
      // the Booking Handler run(s) around booking creation, for a no_showings_row crash
      if (alert.type === "missed_code" && d.finding?.kind === "no_showings_row") ctx.booking_handler_recent = await recentRuns("gR6FWXMcc08ps8LT", 25);
      break;
    }
    case "sheets_unavailable": {
      const iv = await readTab("Identity_Verifications");
      const person = await fubPerson(d.person_id);
      const phones = (person?.phones ?? []).map(last10);
      ctx.fub_person = person;
      ctx.identity_rows_now = iv.filter((r) => String(r.lead_id) === String(d.person_id) || (phones.length && phones.includes(last10(r.phone))))
                                .map((r) => ({ _row: r._row, status: r.status, sent_at: r.sent_at, source: r.source, reminder_number: r.reminder_number }));
      ctx.identity_gate_recent = await recentRuns("L13GUyrWbjSJwn8p", 15);
      break;
    }
    case "cal_send_failure": {
      const cal = await readTab("Cal Bookings");
      ctx.cal_booking_now = scrub(cal.find((r) => r.booking_uid === d.booking_uid) ?? null);
      if (ctx.cal_booking_now?.fub_person_id) ctx.fub_person = await fubPerson(ctx.cal_booking_now.fub_person_id);
      break;
    }
    default:
      ctx.note = `unknown alert type "${alert.type}" — treat as needing a human`;
  }
} catch (e) {
  ctx.context_error = e.message;
}

console.log(JSON.stringify(ctx, null, 2));
