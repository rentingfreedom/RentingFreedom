const d = $('Check Nudge Guards').first().json;

// ── NUDGE_CAL_LINK_METADATA_MARKER ──────────────────────────────────────
// The nudge used to render the RAW Inquiries `cal_link`, with no metadata.
// A lead who booked through it arrived with `metadata: {}`, so
// Parse Created Booking got no fub_person_id and no phone, Build Showing Row
// wrote an empty person_phone, and Access Code Dispatch could not text the
// door code (Twilio 21604). Nardiaa Rivers, 2026-09-20, 109 Larkspur Drive.
//
// The showing event types have NO phone booking field, so this metadata is
// the only carrier of identity. Built from values already in hand — the
// Inquiries row`s person_id and the LIVE FUB phone read by Check Nudge
// Guards — so it costs no extra lookup. Mirrors Check & Build Message in the
// sweep (UbO0l29GtILMm1sP) so both senders emit an identical link.
const baseOf = (l) => String(l || "").split("?")[0].replace(/^(?!https?:\/\/)/, "https://");
const nudgeDigits = String(d.phone || "").replace(/\D/g, "");
const nudgeNumber = nudgeDigits.length === 10 ? "+1" + nudgeDigits : (nudgeDigits ? "+" + nudgeDigits : "");
const nudgePersonId = String(d.person_id || "").trim();

// Each param rides only if its value exists. An email-only lead still gets
// fub_person_id, so the booking JOINS even though no code can be texted.
const nudgeParams = [];
if (nudgePersonId) nudgeParams.push("metadata%5Bfub_person_id%5D=" + encodeURIComponent(nudgePersonId));
if (nudgeNumber) nudgeParams.push("metadata%5Bphone%5D=" + encodeURIComponent(nudgeNumber));

// baseOf strips any existing query, so an already-enriched column value
// cannot produce a link with two `?`.
const calLink = (d.cal_link && nudgeParams.length)
  ? baseOf(d.cal_link) + "?" + nudgeParams.join("&")
  : String(d.cal_link || "");

if (!nudgeParams.length) {
  // Loud, not silent: this link cannot carry the lead back to their identity,
  // so a booking made through it will have no phone for the door code.
  console.log("[cal-booking-reminders] " + d.event_id + " WARNING bare cal link — no person_id and no phone to embed");
}

const render = (tpl, fallback) => String(tpl || fallback)
  .replace(/\{\{first_name\}\}/g, d.first_name || "there")
  .replace(/\{\{property_address\}\}/g, d.property_address || "")
  .replace(/\{\{cal_link\}\}/g, calLink);

const message = render(d.sms_template,
  "Hi {{first_name}}, just a reminder from Renting Freedom - your self-guided showing for {{property_address}} isn't booked yet. Pick a time that works for you: {{cal_link}}");
const subject = render(d.email_subject_template,
  "Your showing for {{property_address}} isn't booked yet");
const body = render(d.email_body_template,
  "Hi {{first_name}},\n\nYou asked about {{property_address}} and we sent over a link to book a self-guided showing, but we don't have a time on the calendar yet.\n\nPick whatever works for you here: {{cal_link}}\n\n- Renting Freedom");

console.log("[cal-booking-reminders] " + d.event_id + " nudge #" + d.reminder_number +
            " day " + d.days_since_anchor + " sms=" + d.has_phone + " email=" + d.has_email);

return [{ json: Object.assign({}, d, {
  message: message,
  subject: subject,
  body: body,
  sent_at: new Date().toISOString(),
}) }];