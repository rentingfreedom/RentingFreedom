const settingsRows = $items("Read Settings").map(i => i.json || {});
const settings = {};
for (const row of settingsRows) { if (row.key) settings[row.key] = row.value; }

const enabled = String(settings.identity_reminder_enabled ?? "").trim().toLowerCase() === "true";
const MAX = Number(settings.identity_reminder_max ?? 4) || 4;
const HOUR = Number(settings.identity_reminder_hour_et ?? 10);

const now = new Date();
// No workflow-level timezone is configured on this instance, so derive the ET
// hour explicitly rather than trusting the cron's own clock. Handles DST.
const etHour = Number(new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", hour12: false,
}).format(now));
const etDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(now);

if (!enabled) {
  console.log("[identity-reminders] disabled via identity_reminder_enabled");
  return [{ json: { due: false, reason: "disabled" } }];
}
// ── VERIFICATION_GRANDFATHER_MARKER ──────────────────────────────────────────
// A VERIFICATION_TOGGLE_MARKER bail used to sit here, stopping ALL reminders
// while identity_verification_enabled was false. It is deliberately GONE.
//
// Leads are grandfathered onto the policy in force when they entered, and the
// selection below ALREADY implements that: it considers only `pending` rows,
// and a pending row can only exist for a lead who was asked to verify while
// the switch was ON — under OFF, Resolve Inquiry delivers the link directly
// and never routes anyone to the gate. So the mid-flight cohort is exactly
// what this workflow chases, and nobody else is touched.
//
// Do NOT re-add a global bail here. The dashboard release also skips leads
// with a pending row (that is the other half of grandfathering), so muting
// the reminders would leave that cohort neither chased nor released — they
// would receive nothing at all, which is the one outcome nobody chose.
if (etHour !== HOUR) {
  return [{ json: { due: false, reason: "outside_send_hour", et_hour: etHour, want_hour: HOUR } }];
}

const rows = $items("Read Identity Verifications").map(i => i.json || {});
const byLead = new Map();
for (const r of rows) {
  const id = String(r.lead_id ?? "").trim();
  if (!id) continue;
  if (!byLead.has(id)) byLead.set(id, []);
  byLead.get(id).push(r);
}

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

const DAY = 86400000;
const due = [];
const skipped = [];

for (const [leadId, group] of byLead) {
  const statuses = group.map(r => String(r.status ?? "").trim().toLowerCase()).filter(Boolean);

  // "pending only" — client decision 2026-08-25. verified needs nothing;
  // requires_input/failed already sends the failed-SMS and hands off to a human.
  const nonPending = statuses.filter(s => s !== "pending");
  if (nonPending.length) { skipped.push(leadId + ":status_" + nonPending.join("/")); continue; }

  // OUTREACH_SUPPRESSION_MARKER: a nudge may only ever UNDER-send, so an unreadable
  // tab skips this lead for this tick. The next tick re-evaluates.
  if (supUnreadable) { skipped.push(leadId + ":suppression_unreadable"); continue; }
  if (isSuppressed("identity_reminders", {
    person_id: leadId,
    phone: group.map(r => r.phone).find(Boolean),
    email: group.map(r => r.email).find(Boolean),
  })) { skipped.push(leadId + ":outreach_suppressed"); continue; }

  const times = group.map(r => Date.parse(r.sent_at)).filter(n => Number.isFinite(n));
  if (!times.length) { skipped.push(leadId + ":no_parseable_sent_at"); continue; }
  const anchorMs = Math.min.apply(null, times);

  const reminderRows = group.filter(r => Number(r.reminder_number ?? 0) >= 1);
  const remindersSent = reminderRows.length;
  if (remindersSent >= MAX) { skipped.push(leadId + ":max_reached"); continue; }

  // Calendar-day diff (ET), not a rolling 24h count — a day-0 anchor sent
  // at ANY time reaches daysSince=1 at the very next day's 10am tick, rather
  // than requiring a full 24h elapsed first (client request 2026-08-30).
  const anchorEtDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(anchorMs));
  const daysSince = Math.round((Date.parse(etDay + "T00:00:00Z") - Date.parse(anchorEtDay + "T00:00:00Z")) / DAY);
  if (daysSince < 1) { skipped.push(leadId + ":too_soon(" + daysSince + "d)"); continue; }
  if (daysSince > MAX) { skipped.push(leadId + ":window_over(" + daysSince + "d)"); continue; }
  // One per day: having sent N reminders, we owe one only once day N+1 arrives.
  if (remindersSent >= daysSince) { skipped.push(leadId + ":day_" + daysSince + "_already_sent"); continue; }

  // Belt and braces against two runs inside one send hour.
  const lastTimes = reminderRows.map(r => Date.parse(r.sent_at)).filter(n => Number.isFinite(n));
  if (lastTimes.length) {
    const last = Math.max.apply(null, lastTimes);
    if (now.getTime() - last < 20 * 3600000) { skipped.push(leadId + ":reminded_within_20h"); continue; }
  }

  const latest = group[group.length - 1];
  due.push({ json: {
    due: true,
    lead_id: leadId,
    lead_name: latest.lead_name || "",
    phone: String(latest.phone || ""),
    original_webhook_body: latest.original_webhook_body || "",
    reminder_number: remindersSent + 1,
    reminder_anchor_at: new Date(anchorMs).toISOString(),
    days_since_anchor: daysSince,
    et_day: etDay,
    from_number: settings.from_number || "",
    template: settings.identity_reminder_sms_template || "",
    allowed_stages: settings.allowed_stages || "",
  }});
}

console.log("[identity-reminders] et_day=" + etDay + " due=" + due.length + " skipped=" + skipped.length);
if (skipped.length) console.log("[identity-reminders] skipped: " + skipped.join(" | "));
if (!due.length) return [{ json: { due: false, reason: "none_due" } }];
return due;