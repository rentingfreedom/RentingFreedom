// Copy Renting Freedom's hosted Cal.com schedules and event types to the self-hosted
// Cal.diy at booking.rentingfreedom.com.
//
//   CALDIY_API_KEY=$(ssh rf-vps 'cat /opt/caldiy/api-key.txt') node scripts/caldiy-migrate-event-types.mjs            # dry run
//   CALDIY_API_KEY=... node scripts/caldiy-migrate-event-types.mjs --apply    # create what is missing
//   CALDIY_API_KEY=... node scripts/caldiy-migrate-event-types.mjs --verify   # compare hosted vs self-hosted, field by field
//
// Reads hosted with CAL_COM_CLAUDE_API (.env.local). Never writes to hosted Cal.com.
// Idempotent: schedules are matched by name and event types by slug; existing ones are skipped,
// never updated or deleted. The old-id -> new-id map is written to --out (default
// ../caldiy-rf-test/migration/id-map.json) for repointing Sheets and n8n later.
//
// Not migrated, by decision (2026-12-04): the default 30min / 15min event types.
// Not settable through the v2 API: per-event-type conflict calendars (consult -> contact@,
// walk-through -> emilye@). Set those in the web UI after --apply.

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

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const VERIFY = args.includes("--verify");
const outIdx = args.indexOf("--out");
const OUT = outIdx >= 0 ? args[outIdx + 1] : resolve(__dirname, "../../../caldiy-rf-test/migration/id-map.json");

const HOSTED = "https://api.cal.com/v2";
const SELF = process.env.CALDIY_API_URL || "https://booking.rentingfreedom.com/api/v2";
const HOSTED_KEY = process.env.CAL_COM_CLAUDE_API;
const SELF_KEY = process.env.CALDIY_API_KEY;
if (!HOSTED_KEY) throw new Error("CAL_COM_CLAUDE_API missing (.env.local)");
if (!SELF_KEY) throw new Error("CALDIY_API_KEY missing (pass it from /opt/caldiy/api-key.txt on the RF VPS)");

const SKIP_SLUGS = new Set(["30min", "15min"]);
// Deliberate slug differences on Cal.diy (hosted slug -> Cal.diy slug). 121 Marinella Dr: the sheet's
// address (and so property_key and cal_link) says "marinella" but the hosted event type was
// "121-marinelle-dr", so the sheet link 404'd and bookings could not match the property. Renamed on
// Cal.diy 2026-12-06 to the property key. Both lookups and --verify honour this map.
const RENAMES = { "121-marinelle-dr": "121-marinella-dr" };
const selfSlugOf = (hostedSlug) => RENAMES[hostedSlug] ?? hostedSlug;
const V_ET = "2024-06-14";
const V_SCHED = "2024-06-11";

async function call(base, key, method, path, version, body) {
  const r = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(version ? { "cal-api-version": version } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await r.json(); } catch { /* non-JSON */ }
  return { status: r.status, j };
}
const hosted = (m, p, v, b) => call(HOSTED, HOSTED_KEY, m, p, v, b);
const self = (m, p, v, b) => call(SELF, SELF_KEY, m, p, v, b);

function listOf(resp, what) {
  if (resp.status !== 200) throw new Error(`${what}: HTTP ${resp.status} ${JSON.stringify(resp.j).slice(0, 300)}`);
  return resp.j?.data ?? [];
}

// ---- booking fields: hosted output shape -> 2024-06-14 input shape ----
const DEFAULT_SLUG_ONLY = new Set(["location", "notes", "guests", "rescheduleReason", "title"]);
function translateBookingFields(fields) {
  const out = [];
  const notes = [];
  for (const f of fields || []) {
    if (f.type === "unknown" && f.bookingField) {
      // Hosted returns system fields it can't map (e.g. attendeePhoneNumber) as a JSON string.
      const inner = JSON.parse(f.bookingField);
      if (inner.name === "attendeePhoneNumber") {
        out.push({ type: "phone", slug: "attendeePhoneNumber", label: inner.label || "Phone number", required: !!inner.required, hidden: !!inner.hidden });
        notes.push("phone field translated from hosted 'unknown' attendeePhoneNumber");
      } else {
        notes.push(`UNHANDLED hosted unknown field ${inner.name}`);
      }
      continue;
    }
    if (f.isDefault) {
      // Defaults are added by Cal.diy itself. Only pass them when hosted changed something.
      if (f.type === "name" || f.type === "email") continue;
      if (DEFAULT_SLUG_ONLY.has(f.slug)) {
        if (f.hidden === true || f.required === true) out.push({ slug: f.slug, required: !!f.required, hidden: !!f.hidden });
        continue;
      }
    }
    const c = { type: f.type, slug: f.slug, label: f.label ?? f.slug, required: !!f.required, hidden: !!f.hidden };
    if (f.placeholder) c.placeholder = f.placeholder;
    if (Array.isArray(f.options)) c.options = f.options;
    if (f.disableOnPrefill) c.disableOnPrefill = true;
    out.push(c);
  }
  return { fields: out, notes };
}

// ---- event type body ----
const COPY = [
  "lengthInMinutes", "title", "slug", "description", "locations", "disableGuests", "minimumBookingNotice",
  "beforeEventBuffer", "afterEventBuffer", "onlyShowFirstAvailableSlot", "offsetStart", "bookingWindow",
  "confirmationPolicy", "requiresBookerEmailVerification", "hideCalendarNotes", "lockTimeZoneToggleOnBookingPage",
  "seats", "customName", "destinationCalendar", "useDestinationCalendarEmail", "hideCalendarEventDetails",
  "hideOrganizerEmail", "calVideoSettings", "hidden", "bookingRequiresAuthentication", "bookerActiveBookingsLimit",
  "disableCancelling", "disableRescheduling", "allowReschedulingPastBookings", "allowReschedulingCancelledBookings",
  "showOptimizedSlots",
];
const COPY_IF_SET = ["slotInterval", "bookingLimitsCount", "bookerLayouts", "successRedirectUrl", "recurrence", "interfaceLanguage"];

function buildBody(et, scheduleMap) {
  const body = {};
  for (const k of COPY) if (et[k] !== undefined) body[k] = et[k];
  for (const k of COPY_IF_SET) if (et[k] !== undefined && et[k] !== null) body[k] = et[k];
  if (et.scheduleId != null) {
    const mapped = scheduleMap.get(et.scheduleId);
    if (mapped === undefined) throw new Error(`${et.slug}: hosted schedule ${et.scheduleId} has no self-hosted match`);
    body.scheduleId = mapped; // null in dry run before schedules exist
  }
  const bf = translateBookingFields(et.bookingFields);
  if (bf.fields.length) body.bookingFields = bf.fields;
  return { body, notes: bf.notes };
}

// ---- comparison for --verify ----
const COMPARE = [...COPY, ...COPY_IF_SET, "scheduleName"];
function norm(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(norm);
  if (typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
  return v;
}
function fieldSummary(fields) {
  return (fields || [])
    .map((f) => {
      if (f.type === "unknown" && f.bookingField) {
        const i = JSON.parse(f.bookingField);
        return `${i.name}:${i.type}:${i.required ? "req" : "opt"}`;
      }
      return `${f.slug}:${f.type}:${f.required ? "req" : "opt"}${f.hidden ? ":hidden" : ""}`;
    })
    .sort();
}

// ---------------------------------------------------------------------------
const hostedEts = listOf(await hosted("GET", "/event-types?username=rentingfreedom", V_ET), "hosted event types");
const hostedScheds = listOf(await hosted("GET", "/schedules", V_SCHED), "hosted schedules");
const me = (await self("GET", "/me")).j?.data;
if (!me?.username) throw new Error(`self-hosted /me failed: ${SELF}`);
const selfEts = listOf(await self("GET", `/event-types?username=${me.username}`, V_ET), "self-hosted event types");
let selfScheds = listOf(await self("GET", "/schedules", V_SCHED), "self-hosted schedules");

console.log(`hosted: ${hostedEts.length} event types, ${hostedScheds.length} schedules`);
console.log(`self-hosted (${SELF}, user ${me.username}): ${selfEts.length} event types, ${selfScheds.length} schedules\n`);

const toMigrate = hostedEts.filter((e) => !SKIP_SLUGS.has(e.slug));
const selfBySlug = new Map(selfEts.map((e) => [e.slug, e]));

if (VERIFY) {
  const hostedSchedName = new Map(hostedScheds.map((s) => [s.id, s.name]));
  const hostedDefault = hostedScheds.find((s) => s.isDefault)?.name;
  const selfSchedName = new Map(selfScheds.map((s) => [s.id, s.name]));
  const selfDefault = selfScheds.find((s) => s.isDefault)?.name;
  let ok = 0, bad = 0, missing = 0;
  for (const h of toMigrate) {
    const s = selfBySlug.get(selfSlugOf(h.slug));
    if (!s) { missing++; console.log(`MISSING  ${h.slug}`); continue; }
    const hv = { ...h, scheduleName: h.scheduleId ? hostedSchedName.get(h.scheduleId) : `${hostedDefault} (default)` };
    const sv = { ...s, scheduleName: s.scheduleId ? selfSchedName.get(s.scheduleId) : `${selfDefault} (default)` };
    // Explicit default schedule and "null = default" are the same thing.
    if (sv.scheduleId && selfSchedName.get(s.scheduleId) === selfDefault) sv.scheduleName = `${selfDefault} (default)`;
    if (hv.scheduleId && hostedSchedName.get(h.scheduleId) === hostedDefault) hv.scheduleName = `${hostedDefault} (default)`;
    const diffs = [];
    for (const k of COMPARE) {
      if (k === "scheduleId") continue;
      if (k === "slug" && RENAMES[h.slug] === s.slug) continue;
      const a = JSON.stringify(norm(hv[k])), b = JSON.stringify(norm(sv[k]));
      if (a !== b) diffs.push(`${k}: hosted=${a} self=${b}`);
    }
    const hf = JSON.stringify(fieldSummary(h.bookingFields)), sf = JSON.stringify(fieldSummary(s.bookingFields));
    if (hf !== sf) diffs.push(`bookingFields: hosted=${hf} self=${sf}`);
    if (diffs.length) { bad++; console.log(`DIFF     ${h.slug} (hosted ${h.id} -> self ${s.id})\n  ${diffs.join("\n  ")}`); }
    else ok++;
  }
  const extra = selfEts.filter((e) => !toMigrate.some((h) => selfSlugOf(h.slug) === e.slug));
  console.log(`\nverify: ${ok} identical, ${bad} with differences, ${missing} missing, ${extra.length} extra on self-hosted${extra.length ? " (" + extra.map((e) => e.slug).join(", ") + ")" : ""}`);
  process.exit(bad || missing ? 1 : 0);
}

// ---- schedules ----
const scheduleMap = new Map(); // hosted id -> self id (null in dry run if not yet created)
for (const hs of [...hostedScheds].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))) {
  const existing = selfScheds.find((s) => s.name === hs.name);
  if (existing) {
    scheduleMap.set(hs.id, existing.id);
    console.log(`schedule  exists   "${hs.name}" hosted ${hs.id} -> self ${existing.id}`);
    continue;
  }
  const body = { name: hs.name, timeZone: hs.timeZone, isDefault: !!hs.isDefault, availability: hs.availability };
  // Hosted date overrides in the past are dropped; future ones carried over.
  const today = new Date().toISOString().slice(0, 10);
  const future = (hs.overrides || []).filter((o) => o.date >= today);
  if (future.length) body.overrides = future;
  const dropped = (hs.overrides || []).length - future.length;
  if (!APPLY) {
    scheduleMap.set(hs.id, null);
    console.log(`schedule  CREATE   "${hs.name}" ${JSON.stringify({ ...body, name: undefined })}${dropped ? ` (dropping ${dropped} past override)` : ""}`);
    continue;
  }
  const r = await self("POST", "/schedules", V_SCHED, body);
  if (r.status !== 201) throw new Error(`create schedule "${hs.name}": HTTP ${r.status} ${JSON.stringify(r.j).slice(0, 400)}`);
  scheduleMap.set(hs.id, r.j.data.id);
  console.log(`schedule  created  "${hs.name}" hosted ${hs.id} -> self ${r.j.data.id}`);
}
// Hosted showings with scheduleId=null use the hosted default; on self-hosted, the same-named
// schedule is created as the default, so leaving scheduleId unset keeps the same meaning.

// ---- event types ----
const idMap = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { eventTypes: {}, schedules: {} };
for (const [h, s] of scheduleMap) if (s) idMap.schedules[h] = s;
const counts = { create: 0, created: 0, exists: 0, failed: 0 };
const byKind = {};
for (const et of toMigrate) {
  const kind = et.id === 6483828 ? "consult" : et.id === 6483829 ? "walk-through" : "showing";
  const existing = selfBySlug.get(selfSlugOf(et.slug));
  if (existing) {
    counts.exists++;
    idMap.eventTypes[et.id] = { slug: existing.slug, selfId: existing.id, kind }; // Cal.diy slug (RENAMES)
    continue;
  }
  const { body, notes } = buildBody(et, scheduleMap);
  if (!APPLY) {
    counts.create++;
    const schedName = et.scheduleId == null ? "default (Working hours)" : hostedScheds.find((x) => x.id === et.scheduleId)?.name;
    (byKind[kind] ||= []).push({ slug: et.slug, body, notes, schedName });
    continue;
  }
  const r = await self("POST", "/event-types", V_ET, body);
  if (r.status !== 201) {
    counts.failed++;
    console.log(`event type FAILED  ${et.slug}: HTTP ${r.status} ${JSON.stringify(r.j).slice(0, 500)}`);
    continue;
  }
  counts.created++;
  idMap.eventTypes[et.id] = { slug: r.j.data.slug ?? et.slug, selfId: r.j.data.id, kind };
  console.log(`event type created ${kind.padEnd(12)} ${et.slug} hosted ${et.id} -> self ${r.j.data.id}`);
}

if (!APPLY) {
  for (const [kind, list] of Object.entries(byKind)) {
    console.log(`\n=== would CREATE ${list.length} ${kind} event type(s) ===`);
    const show = kind === "showing" ? list.slice(0, 1) : list;
    for (const x of show) console.log(`${x.slug} [hosted schedule: ${x.schedName}]:\n${JSON.stringify(x.body, null, 2)}${x.notes.length ? "\n  notes: " + x.notes.join("; ") : ""}`);
    if (kind === "showing") {
      const variants = new Map();
      for (const x of list) {
        const key = JSON.stringify({ len: x.body.lengthInMinutes, notice: x.body.minimumBookingNotice, sched: x.schedName, dest: x.body.destinationCalendar?.externalId, fields: (x.body.bookingFields || []).map((f) => f.slug) });
        (variants.get(key) || variants.set(key, []).get(key)).push(x.slug);
      }
      console.log("\nshowing variants:");
      for (const [k, slugs] of variants) console.log(`  ${slugs.length}x ${k}${slugs.length < 6 ? "  <- " + slugs.join(", ") : ""}`);
    }
  }
}

console.log(`\nevent types: ${APPLY ? `${counts.created} created, ${counts.failed} failed` : `${counts.create} to create`}, ${counts.exists} already exist, ${SKIP_SLUGS.size} skipped by decision (${[...SKIP_SLUGS].join(", ")})`);
if (APPLY) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(idMap, null, 2));
  console.log(`id map written: ${OUT}`);
  if (counts.failed) process.exit(1);
} else {
  console.log("DRY RUN: nothing written. Re-run with --apply to create.");
}
