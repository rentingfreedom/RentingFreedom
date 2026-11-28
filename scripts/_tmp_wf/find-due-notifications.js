
const CB_COLS = ["booking_uid","cal_event_type_id","event_category","property_address","invitee_name","invitee_first_name","invitee_email","invitee_phone","host_name","host_email","start_time","end_time","status","is_test","created_at","updated_at","confirmation_sent","confirmation_sent_at","cancellation_sent","cancellation_sent_at","nicole_immediate_sent","nicole_immediate_sent_at","nicole_2h_sent","nicole_2h_sent_at","reminder_24h_email_sent","reminder_24h_email_sent_at","reminder_24h_sms_sent","reminder_24h_sms_sent_at","reminder_2h_email_sent","reminder_2h_email_sent_at","reminder_2h_sms_sent","reminder_2h_sms_sent_at","reconfirm_token","reconfirm_email_sent","reconfirm_email_sent_at","reconfirm_sms_sent","reconfirm_sms_sent_at","confirmed","confirmed_at","host_sms_1h_sent","host_sms_1h_sent_at","followup_sent","followup_sent_at","followup_1day_email_sent","followup_1day_email_sent_at","followup_1day_sms_sent","followup_1day_sms_sent_at","followup_2day_email_sent","followup_2day_email_sent_at","followup_2day_sms_sent","followup_2day_sms_sent_at","followup_3day_email_sent","followup_3day_email_sent_at","followup_3day_sms_sent","followup_3day_sms_sent_at","followup_7day_email_sent","followup_7day_email_sent_at","followup_7day_sms_sent","followup_7day_sms_sent_at","location","description","notes"];
function colLetter(idx) {
  idx += 1; let s = '';
  while (idx > 0) { const r = (idx - 1) % 26; s = String.fromCharCode(65 + r) + s; idx = Math.floor((idx - 1) / 26); }
  return s;
}
function colFor(name) {
  const idx = CB_COLS.indexOf(name);
  if (idx === -1) throw new Error('Unknown Cal Bookings column: ' + name);
  return colLetter(idx);
}
function fmtDate(iso) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function fmtTime(iso) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function eventNameFor(category, propertyAddress) {
  if (category === 'walkthrough') return 'Property Walk Through';
  if (category === 'consult') return '45 Minute Initial Consult';
  return (propertyAddress || 'Property') + ' Walk-Through';
}

const settings = {};
$('Read Settings (Cron)').all().forEach(i => { if (i.json.key) settings[i.json.key] = i.json.value; });
const globalEnabled = String(settings.cal_reminders_enabled ?? 'true').trim().toLowerCase() === 'true';

// anchor 'start': fires offsetHours BEFORE start_time, skipped once the event
// has already started (a late "reminder" for something already underway is
// worse than a missed one). anchor 'end': fires offsetHours AFTER end_time,
// no upper bound — a missed cron cycle still catches up later rather than
// silently dropping the send (matches the spec's "fires unconditionally on
// schedule" for the delayed follow-ups).
const RULES = [
  { key: 'reminder_24h_email', channel: 'email', categories: ['walkthrough', 'consult', 'showing'], anchor: 'start', offsetSetting: 'cal_reminder_24h_offset_hours', sentCol: 'reminder_24h_email_sent', atCol: 'reminder_24h_email_sent_at' },
  { key: 'reminder_24h_sms', channel: 'sms', categories: ['consult', 'showing'], anchor: 'start', offsetSetting: 'cal_reminder_24h_offset_hours', sentCol: 'reminder_24h_sms_sent', atCol: 'reminder_24h_sms_sent_at' },
  { key: 'reminder_2h_email', channel: 'email', categories: ['walkthrough', 'consult', 'showing'], anchor: 'start', offsetSetting: 'cal_reminder_2h_offset_hours', sentCol: 'reminder_2h_email_sent', atCol: 'reminder_2h_email_sent_at' },
  { key: 'reminder_2h_sms', channel: 'sms', categories: ['consult', 'showing'], anchor: 'start', offsetSetting: 'cal_reminder_2h_offset_hours', sentCol: 'reminder_2h_sms_sent', atCol: 'reminder_2h_sms_sent_at' },
  { key: 'nicole_2h', channel: 'email', categories: ['walkthrough'], anchor: 'start', offsetSetting: 'cal_reminder_2h_offset_hours', sentCol: 'nicole_2h_sent', atCol: 'nicole_2h_sent_at', recipient: 'nicole' },
  { key: 'reconfirm_email', channel: 'email', categories: ['walkthrough', 'consult'], anchor: 'start', offsetSetting: 'cal_reconfirm_offset_hours', sentCol: 'reconfirm_email_sent', atCol: 'reconfirm_email_sent_at' },
  { key: 'reconfirm_sms', channel: 'sms', categories: ['consult'], anchor: 'start', offsetSetting: 'cal_reconfirm_offset_hours', sentCol: 'reconfirm_sms_sent', atCol: 'reconfirm_sms_sent_at' },
  { key: 'reconfirm_sms', channel: 'sms', categories: ['showing'], anchor: 'start', offsetSetting: 'cal_showing_reconfirm_offset_hours', sentCol: 'reconfirm_sms_sent', atCol: 'reconfirm_sms_sent_at' },
  { key: 'host_sms_1h', channel: 'sms', categories: ['consult'], anchor: 'start', offsetSetting: 'cal_host_sms_offset_hours', sentCol: 'host_sms_1h_sent', atCol: 'host_sms_1h_sent_at', recipient: 'host' },
  { key: 'followup', channel: 'email', categories: ['walkthrough', 'consult', 'showing'], anchor: 'end', offsetHours: 0, sentCol: 'followup_sent', atCol: 'followup_sent_at' },
  { key: 'followup_1day_email', channel: 'email', categories: ['showing'], anchor: 'end', offsetHours: 24, sentCol: 'followup_1day_email_sent', atCol: 'followup_1day_email_sent_at' },
  { key: 'followup_1day_sms', channel: 'sms', categories: ['showing'], anchor: 'end', offsetHours: 24, sentCol: 'followup_1day_sms_sent', atCol: 'followup_1day_sms_sent_at' },
  { key: 'followup_2day_email', channel: 'email', categories: ['showing'], anchor: 'end', offsetHours: 48, sentCol: 'followup_2day_email_sent', atCol: 'followup_2day_email_sent_at' },
  { key: 'followup_2day_sms', channel: 'sms', categories: ['showing'], anchor: 'end', offsetHours: 48, sentCol: 'followup_2day_sms_sent', atCol: 'followup_2day_sms_sent_at' },
  { key: 'followup_3day_email', channel: 'email', categories: ['showing', 'consult'], anchor: 'end', offsetHours: 72, sentCol: 'followup_3day_email_sent', atCol: 'followup_3day_email_sent_at' },
  { key: 'followup_3day_sms', channel: 'sms', categories: ['showing', 'consult'], anchor: 'end', offsetHours: 72, sentCol: 'followup_3day_sms_sent', atCol: 'followup_3day_sms_sent_at' },
  { key: 'followup_7day_email', channel: 'email', categories: ['consult'], anchor: 'end', offsetHours: 168, sentCol: 'followup_7day_email_sent', atCol: 'followup_7day_email_sent_at' },
  { key: 'followup_7day_sms', channel: 'sms', categories: ['consult'], anchor: 'end', offsetHours: 168, sentCol: 'followup_7day_sms_sent', atCol: 'followup_7day_sms_sent_at' },
];

// ── SHOWING_CODE_GATE_MARKER ──────────────────────────────────────────────────
// A lead who never received a door code could not get in, so the
// post-visit follow-ups — including the review request — must not be
// sent. Rita Lewis got all of them on 2026-09-12 and left a 1-star
// review; Kameaka Garvin was two days behind her.
//
// Cal Bookings and Showings share booking_uid, so this join is exact.
// Only 'showing' bookings are gated, and only the end-anchored
// follow-ups — pre-event reminders fire before the code is minted.
const FOLLOWUP_KEYS = new Set([
  'followup',
  'followup_1day_email', 'followup_1day_sms',
  'followup_2day_email', 'followup_2day_sms',
  'followup_3day_email', 'followup_3day_sms',
]);
const showingRows = $('Read Showings').all().map(i => i.json);
// An errored Sheets read arrives as an item carrying `error`; an empty
// result is equally uninformative. Either way we must NOT conclude
// 'no code was delivered' — see the defer branch below.
const showingsReadable = showingRows.length > 0 && !showingRows.some(r => r && r.error);
const codeDelivered = new Map();
for (const s of showingRows) {
  const uid = String(s.booking_uid ?? '').trim();
  if (!uid) continue;
  const st = String(s.status ?? '').trim().toLowerCase();
  const delivered = st === 'code_sent' || st === 'completed' || String(s.code_sent_at ?? '').trim() !== '';
  // A booking_uid can appear more than once after a reschedule repair;
  // any delivered row wins.
  codeDelivered.set(uid, (codeDelivered.get(uid) === true) || delivered);
}
if (!showingsReadable) {
  console.log('[skipped_no_code] Showings tab unreadable or empty — deferring every showing follow-up this tick');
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

const now = Date.now();
const rows = $input.all().map(i => i.json);
const due = [];

for (const row of rows) {
  if (!row.booking_uid || !row.row_number) continue;
  if (String(row.status ?? '').trim().toLowerCase() === 'cancelled') continue;
  const category = String(row.event_category ?? '').trim();
  const catEnabled = String(settings['cal_' + category + '_enabled'] ?? 'true').trim().toLowerCase() === 'true';
  const isTest = String(row.is_test ?? '').trim().toLowerCase() === 'true';
  if (!globalEnabled || !catEnabled) continue; // TEST GATE LIFTED (was: || !isTest)

  const startMs = new Date(row.start_time).getTime();
  const endMs = new Date(row.end_time || row.start_time).getTime();
  if (!Number.isFinite(startMs)) continue;

  // ── LATE_REMINDER_MARKER ─────────────────────────────────────────────────────────
  // When this booking's time was last set. updated_at (not created_at) so a
  // reschedule re-anchors it; the cron's Mark Step Sent does not touch it.
  // If neither timestamp parses we leave bookedMs non-finite, which disables
  // the guard below and restores the pre-guard behaviour.
  const createdMs_ = new Date(row.created_at).getTime();
  const updatedMs_ = new Date(row.updated_at).getTime();
  const bookedMs = Math.max(
    Number.isFinite(createdMs_) ? createdMs_ : -Infinity,
    Number.isFinite(updatedMs_) ? updatedMs_ : -Infinity
  );

  for (const rule of RULES) {
    if (!rule.categories.includes(category)) continue;
    // ── CRON_SEND_ISOLATION_MARKER ──────────────────────────────────────────────────────────
    // 'failed' is written by Mark Step Failed when a send permanently fails
    // (e.g. malformed phone/email) — treated as resolved so the step stops
    // re-queuing every cron tick instead of crash-looping forever.
    const sentColValue = String(row[rule.sentCol] ?? '').trim().toLowerCase();
    // ── NO_PHONE_SKIP_MARKER ──────────────────────────────────────────────────────
    // This allowlist is EXPLICIT, not "anything that isn't false". Without
    // 'skipped_no_phone' here the sentinel is inert and the step re-queues
    // every 5 minutes forever — end-anchored follow-ups have no upper bound.
    // ── SHOWING_CODE_GATE_MARKER ────────────────────────────────────────────
    // Same trap as NO_PHONE_SKIP_MARKER: without 'skipped_no_code' here
    // the sentinel is inert and these end-anchored, unbounded follow-ups
    // re-queue every 5 minutes forever.
    // OUTREACH_SUPPRESSION_MARKER: this allowlist is EXPLICIT. A sentinel missing from
    // it is INERT, and these end-anchored follow-ups are unbounded, so the
    // step would re-queue every 5 minutes forever.
    const alreadySent = sentColValue === 'true' || sentColValue === 'failed' || sentColValue === 'skipped_no_phone' || sentColValue === 'skipped_no_code' || sentColValue === 'skipped_outreach_suppressed';
    if (alreadySent) continue;

    let due_ = false;
    if (rule.anchor === 'start') {
      const offsetHours = Number(settings[rule.offsetSetting] ?? 0);
      const targetMs = startMs - offsetHours * 3600000;
      // ── LATE_REMINDER_MARKER ───────────────────────────────────────────────────
      // The booking was made after this reminder was due, so it was never a
      // real advance reminder — the guest already got the confirmation. Skip
      // permanently (both operands are fixed) rather than firing it late.
      if (Number.isFinite(bookedMs) && bookedMs > targetMs) {
        console.log('[late-reminder-guard] skip ' + rule.key + ' for ' + row.booking_uid +
          ' — booked ' + new Date(bookedMs).toISOString() +
          ' after target ' + new Date(targetMs).toISOString());
        continue;
      }
      due_ = now >= targetMs && now < startMs;
    } else {
      const targetMs = endMs + (rule.offsetHours ?? 0) * 3600000;
      due_ = now >= targetMs;
    }
    if (!due_) continue;

    // ── SHOWING_CODE_GATE_MARKER ────────────────────────────────────────────
    let suppressNoCode = false;
    if (category === 'showing' && FOLLOWUP_KEYS.has(rule.key)) {
      if (!showingsReadable) {
        // Defer, do not decide. No sentinel is written, so the next tick
        // re-evaluates. Identical to suppression from the customer's
        // point of view, but it self-heals — and that is free here
        // because end-anchored rules have no upper bound.
        console.log('[skipped_no_code] defer ' + rule.key + ' for ' + row.booking_uid + ' — cannot read Showings');
        continue;
      }
      if (codeDelivered.get(String(row.booking_uid).trim()) !== true) {
        suppressNoCode = true;
        console.log('[skipped_no_code] suppress ' + rule.key + ' for ' + row.booking_uid +
          ' — no door code was delivered for this showing');
      }
    }

    // OUTREACH_SUPPRESSION_MARKER: INVITEE steps only. `nicole_2h` goes to Nicole and
    // `host_sms_1h` to Justin — staff still need to know the appointment
    // exists. `recipient` defaults to 'invitee' on every rule, so a future
    // rule inherits the suppressible classification rather than escaping it.
    let suppressOutreach = false;
    if ((rule.recipient ?? 'invitee') === 'invitee') {
      if (supUnreadable) {
        // Defer, do not decide — no sentinel, so the next tick re-evaluates.
        console.log('[outreach-suppression] defer ' + rule.key + ' for ' + row.booking_uid + ' — cannot read Outreach_Suppression');
        continue;
      }
      if (isSuppressed('cal_reminders', {
        person_id: row.fub_person_id, phone: row.invitee_phone, email: row.invitee_email,
      })) {
        suppressOutreach = true;
        console.log('[outreach-suppression] suppress ' + rule.key + ' for ' + row.booking_uid);
      }
    }

    due.push({
      suppress_outreach: suppressOutreach,
      suppress_no_code: suppressNoCode,
      row_number: row.row_number, booking_uid: row.booking_uid, category,
      step_key: rule.key, channel: rule.channel,
      // NO_PHONE_SKIP_MARKER: unmarked rules are invitee-directed.
      recipient: rule.recipient ?? 'invitee',
      sentColLetter: colFor(rule.sentCol), atColLetter: colFor(rule.atCol),
      invitee_name: row.invitee_name, invitee_first_name: row.invitee_first_name,
      invitee_email: row.invitee_email, invitee_phone: row.invitee_phone,
      host_name: row.host_name, host_email: row.host_email,
      property_address: row.property_address, start_time: row.start_time, end_time: row.end_time,
      location: row.location, description: row.description, notes: row.notes,
      reconfirm_token: row.reconfirm_token,
    });
  }
}

if (due.length === 0) return [{ json: { hasDue: false } }];
return due.map(d => ({ json: { ...d, hasDue: true } }));

