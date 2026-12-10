// $json is FUB's response; the due-item is read by named node. .first() is
// safe ONLY because Process One at a Time has batchSize 1 (cf. gotcha 11).
const d = $('Process One at a Time').first().json;
const resp = $json || {};
const person = (resp.people && resp.people[0]) ? resp.people[0] : resp;

const norm = (s) => String(s ?? "").trim().toLowerCase();
const TRASH_TAGS = ["permanent trash", "no response trash", "denied credit"];
const TRASH_STAGES = ["trash", "permanent trash", "cold rental lead 1 month hold"];

const skip = (reason) => {
  console.log("[cal-booking-reminders] " + d.event_id + " SKIP " + reason);
  return [{ json: Object.assign({}, d, { send_ok: false, skip_reason: reason }) }];
};

// A Trash-stage person is invisible to FUB's ?id= lookup and comes back empty
// (gotcha 18), so this also fails safe for them.
if (!person || !person.id) return skip("person_not_found");

const stage = norm(person.stage);
const tags = (person.tags || []).map(norm);

const hitTags = tags.filter(t => TRASH_TAGS.indexOf(t) !== -1);
// No expiry-window arithmetic on purpose: for an optional nudge, ANY trash tag
// is reason enough to stay quiet. Under-sending is free here.
if (hitTags.length) return skip("trash_tag:" + hitTags.join("/"));
if (TRASH_STAGES.indexOf(stage) !== -1) return skip("trash_stage:" + stage);

const allowed = String(d.allowed_stages || "").split(",").map(norm).filter(Boolean);
// Empty allowed_stages means "allow everything", matching the stage gate.
if (allowed.length && allowed.indexOf(stage) === -1) return skip("stage_not_allowed:" + stage);

// Live values beat the Inquiries snapshot, which demonstrably goes stale.
const phone = (person.phones && person.phones[0] && person.phones[0].value) || d.row_phone || "";
const email = (person.emails && person.emails[0] && person.emails[0].value) || d.row_email || "";

// Nothing to send on either channel — not an error, just nobody to reach.
if (!phone && !email) return skip("no_phone_or_email");

// BOOKING_JOIN_LIVE_IDENTITY_MARKER — backstop the selector's booking join with the LIVE identity.
// The selector compares the Inquiries row's record-time phone/email, which
// for a Zillow lead is routinely empty and a relay address respectively,
// while they book with their real details (person 2738, 2026-08-30).
const bookedTokens = new Set(d.booked_tokens || []);
if (bookedTokens.size) {
  const livePhone = String(phone).replace(/\D/g, "").slice(-10);
  const liveEmail = String(email).trim().toLowerCase();
  if (livePhone.length === 10 && bookedTokens.has("t:" + livePhone)) return skip("already_booked_live:phone");
  if (liveEmail && bookedTokens.has("e:" + liveEmail)) return skip("already_booked_live:email");
}

return [{ json: Object.assign({}, d, {
  send_ok: true,
  phone: String(phone),
  email: String(email),
  has_phone: !!phone,
  has_email: !!email,
  person_name: person.name || "",
  first_name: person.firstName || "",
  stage: person.stage || "",
}) }];