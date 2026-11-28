const norm = (s) => String(s ?? "").trim().toLowerCase();
const last10 = (s) => String(s ?? "").replace(/\D/g, "").slice(-10);

// cal_event_type_id -> property_key. Exact and unique: verified live that no
// two Properties rows share an event type id. This replaces address matching
// entirely (Inquiries says "130 Sandtrap Rd", Cal Bookings says "130 Sandtrap
// Road" — they never compare equal).
const etypeToKey = new Map();
for (const p of $items("Read Properties").map(i => i.json || {})) {
  const et = String(p.cal_event_type_id ?? "").trim();
  const key = norm(p.property_key);
  if (et && key) etypeToKey.set(et, key);
}

// property_key -> Set of identity tokens that have booked it.
const bookedBy = new Map();
for (const b of $items("Read Cal Bookings").map(i => i.json || {})) {
  if (norm(b.status) === "cancelled") continue;
  const key = etypeToKey.get(String(b.cal_event_type_id ?? "").trim());
  if (!key) continue;
  if (!bookedBy.has(key)) bookedBy.set(key, new Set());
  const set = bookedBy.get(key);
  const pid = String(b.fub_person_id ?? "").trim();
  if (pid) set.add("p:" + pid);
  const ph = last10(b.invitee_phone);
  if (ph.length === 10) set.add("t:" + ph);
  const em = norm(b.invitee_email);
  if (em) set.add("e:" + em);
}

// Permissive on purpose: a missed booking means nagging someone who already
// booked; a false positive only cancels an optional nudge.
const hasBooked = (row) => {
  const set = bookedBy.get(norm(row.property_key));
  if (!set) return false;
  const pid = String(row.person_id ?? "").trim();
  if (pid && set.has("p:" + pid)) return true;
  const ph = last10(row.phone);
  if (ph.length === 10 && set.has("t:" + ph)) return true;
  const em = norm(row.email);
  if (em && set.has("e:" + em)) return true;
  return false;
};

const settingsRows = $items("Read Settings").map(i => i.json || {});
const settings = {};
for (const row of settingsRows) { if (row.key) settings[row.key] = row.value; }

const MAX = Number(settings.cal_booking_reminder_max ?? 4) || 4;
const startAtMs = Date.parse(settings.cal_booking_reminder_start_at ?? "");

const now = new Date();
const DAY = 86400000;
const etDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(now);

// ── OUTREACH_SUPPRESSION_MARKER ─────────────────────────
// Outreach_Suppression is the dashboard's stop button. n8n only READS it.
// `scope = all` means all OUTREACH — never the door code, never a booking
// cancellation, never a staff alert.
//
// Identity is matched permissively (person_id OR phone last-10 OR email),
// because a FUB merge changes person_id and Cal Bookings rows created before
// CAL_BOOKINGS_PERSON_ID_MARKER carry no person id at all. Over-matching here
// costs a message nobody sends; under-matching messages someone we promised
// to leave alone, which is the whole point of the feature.
const supRows = $("Read Outreach Suppression").all().map((i) => i.json || {});
// The read carries onError: continueRegularOutput, so a failure arrives as a
// row shaped { error }. "Cannot prove they are NOT suppressed" must not
// resolve to "message them".
const supUnreadable = supRows.some((r) => r && r.error);
const supLast10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const SUP_SCOPES = ["all", "cal_link", "identity", "identity_reminders", "booking_nudges", "cal_reminders"];
// A typo must not silently mean "all" (muting a lead nobody meant to mute)
// and must not silently mean "nothing" either — hence the log.
for (const r of supRows) {
  if (!r || r.error) continue;
  const s = String(r.scope ?? "").trim().toLowerCase();
  if (s && !SUP_SCOPES.includes(s)) {
    console.log("[outreach-suppression] UNKNOWN scope " + JSON.stringify(r.scope) + " on person " + String(r.person_id ?? "?") + " — it suppresses NOTHING");
  }
}
// Blank expires_at = permanent. Past = expired. UNPARSEABLE = permanent:
// "we cannot tell when this ends" must never resolve to "resume messaging".
const supActive = (r) => {
  const exp = String(r.expires_at ?? "").trim();
  if (!exp) return true;
  const ms = Date.parse(exp);
  if (!Number.isFinite(ms)) return true;
  return ms > Date.now();
};
const isSuppressed = (scope, who) => {
  const pid = String(who.person_id ?? "").trim();
  const ph = supLast10(who.phone);
  const em = String(who.email ?? "").trim().toLowerCase();
  return supRows.some((r) => {
    if (!r || r.error) return false;
    const s = String(r.scope ?? "").trim().toLowerCase();
    if (s !== "all" && s !== scope) return false;
    const rid = String(r.person_id ?? "").trim();
    const hit = (rid !== "" && pid !== "" && rid === pid)
      || (ph !== "" && supLast10(r.phone) === ph)
      || (em !== "" && String(r.email ?? "").trim().toLowerCase() === em);
    if (!hit) return false;
    return supActive(r);
  });
};

const due = [];
const skipped = [];

for (const row of $items("Read Inquiries").map(i => i.json || {})) {
  const eventId = String(row.event_id ?? "").trim();
  const label = eventId || ("p" + row.person_id + "/" + row.property_key);

  // Only rows the sweep actually delivered. "skipped_*" values are recorded
  // non-sends and must never be nudged — there is no link in the lead's hands.
  if (norm(row.link_sent) !== "true") continue;
  if (!eventId) { skipped.push(label + ":no_event_id"); continue; }
  if (!String(row.cal_link ?? "").trim()) { skipped.push(label + ":no_cal_link"); continue; }
  if (!String(row.property_key ?? "").trim()) { skipped.push(label + ":no_property_key"); continue; }

  if (String(row.booked_at ?? "").trim()) { skipped.push(label + ":already_booked"); continue; }

  // OUTREACH_SUPPRESSION_MARKER: a nudge may only ever UNDER-send.
  if (supUnreadable) { skipped.push(label + ":suppression_unreadable"); continue; }
  if (isSuppressed("booking_nudges", {
    person_id: row.person_id, phone: row.phone, email: row.email,
  })) { skipped.push(label + ":outreach_suppressed"); continue; }
  if (hasBooked(row)) { skipped.push(label + ":booked"); continue; }

  const anchorMs = Date.parse(row.link_sent_at);
  // Unknown age must never become "fire it" — same direction as the trash-date
  // rule and the stage-gate recency guard.
  if (!Number.isFinite(anchorMs)) { skipped.push(label + ":unparseable_link_sent_at"); continue; }

  // Go-forward only. Without this, activating the workflow would nudge every
  // unbooked lead in the tab's history at once.
  if (!Number.isFinite(startAtMs)) { skipped.push(label + ":no_start_at_configured"); continue; }
  if (anchorMs < startAtMs) { skipped.push(label + ":before_start_at"); continue; }

  const sent = Number(row.booking_reminder_count ?? 0) || 0;
  if (sent >= MAX) { skipped.push(label + ":max_reached"); continue; }

  // ET calendar-day diff, not a rolling 24h count (day-calc fix 2026-08-30):
  // a link sent at ANY time on day 0 is due its first nudge at the next 10am.
  const anchorEtDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(anchorMs));
  const daysSince = Math.round((Date.parse(etDay + "T00:00:00Z") - Date.parse(anchorEtDay + "T00:00:00Z")) / DAY);

  if (daysSince < 1) { skipped.push(label + ":too_soon(" + daysSince + "d)"); continue; }
  if (daysSince > MAX) { skipped.push(label + ":window_over(" + daysSince + "d)"); continue; }
  if (sent >= daysSince) { skipped.push(label + ":day_" + daysSince + "_already_sent"); continue; }

  // Belt and braces against two runs inside one send hour.
  const lastMs = Date.parse(row.booking_reminder_last_at);
  if (Number.isFinite(lastMs) && now.getTime() - lastMs < 20 * 3600000) {
    skipped.push(label + ":nudged_within_20h"); continue;
  }

  due.push({ json: {
    due: true,
    event_id: eventId,
    person_id: String(row.person_id ?? "").trim(),
    property_key: row.property_key,
    property_address: row.property_address || row.property_key,
    cal_link: row.cal_link,
    row_phone: String(row.phone ?? ""),
    row_email: String(row.email ?? ""),
    reminder_number: sent + 1,
    days_since_anchor: daysSince,
    anchor_at: new Date(anchorMs).toISOString(),
    et_day: etDay,
    // BOOKING_JOIN_LIVE_IDENTITY_MARKER — the identity tokens that have booked THIS property, handed
    // to Check Nudge Guards so it can re-test them against the live FUB
    // record. The Inquiries snapshot can be empty or hold a Zillow relay.
    booked_tokens: Array.from(bookedBy.get(norm(row.property_key)) || []),
    from_number: settings.from_number || "",
    sms_template: settings.cal_booking_reminder_sms_template || "",
    email_subject_template: settings.cal_booking_reminder_email_subject || "",
    email_body_template: settings.cal_booking_reminder_email_body || "",
    allowed_stages: settings.allowed_stages || "",
  }});
}

console.log("[cal-booking-reminders] et_day=" + etDay + " due=" + due.length + " skipped=" + skipped.length);
if (skipped.length) console.log("[cal-booking-reminders] skipped: " + skipped.join(" | "));
if (!due.length) return [{ json: { due: false, reason: "none_due" } }];
return due;