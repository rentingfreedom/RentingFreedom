
// Resolve one FUB inquiry event into an Inquiries row.
//
// Address matching is copied verbatim from the two production workflows that
// already match FUB property addresses to the Properties tab (FUB New Lead →
// Cal Link, FUB Address → Cal Link). Reused rather than rewritten so all three
// paths agree on what "matches" means — a divergence here would show up as a
// lead getting a link from one path and an unmatched alert from another.
function normalize(value) { return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function normalizeAddress(value) { return String(value ?? "").toLowerCase().replace(/\b(apartment|apt|unit|suite|ste)\b/g, "").replace(/\b(street|st|road|rd|avenue|ave|drive|dr|court|ct|boulevard|blvd|lane|ln|circle|cir|place|pl|terrace|ter)\b/g, "").replace(/[^a-z0-9]/g, ""); }
function dedupe(values) { return [...new Set(values.map(v => String(v || "").trim()).filter(Boolean))]; }

const eventPayload = $items("FUB - Get Event")[0]?.json || {};
const ev = eventPayload.events?.[0] ?? eventPayload;

const personPayload = $items("FUB - Get Person")[0]?.json || {};
// WRONG_PERSON_GUARD: this endpoint (single-person lookup by numeric id)
// should NEVER return a list. If it does, the id resolved to something
// invalid upstream and FUB silently fell back to the people list endpoint —
// confirmed live (2026-08-05): an unrelated, more-recently-active person got
// silently attached to this inquiry instead of the actual inquirer. Fail
// loudly rather than guess who this inquiry belongs to.
if (personPayload.people) {
  throw new Error("FUB - Get Person returned a people LIST instead of a single person for event " + String(ev.id ?? "") + " (personId=" + String(ev.personId ?? "") + ") — the person lookup is not correctly scoped. Refusing to guess who this inquiry belongs to.");
}
const person = personPayload;
if (String(person.id ?? "") !== String(ev.personId ?? "")) {
  throw new Error("FUB - Get Person resolved to person " + String(person.id ?? "") + " but event " + String(ev.id ?? "") + " belongs to person " + String(ev.personId ?? "") + " — refusing to attach a mismatched person to this inquiry.");
}

const sheetRows    = $items("Read Properties").map(i => i.json || {});
const inquiryRows  = $items("Read Inquiries").map(i => i.json || {});
const settingsRows = $items("Read Settings").map(i => i.json || {});
const identityRows = $items("Read Identity Verifications").map(i => i.json || {});

const settings = {};
for (const row of settingsRows) {
  if (row.key) settings[row.key] = row.value;
}

const skip = (reason, extra) => [{ json: { skip: true, reason, event_id: String(ev.id ?? ""), person_id: String(ev.personId ?? ""), ...(extra || {}) } }];

// FUB auto-converts a generic "Inquiry" to "Property Inquiry" once a property
// section is present, so accept both.
if (ev.type !== "Property Inquiry" && ev.type !== "Inquiry") {
  return skip("not_an_inquiry", { type: ev.type });
}

// FUB emits a second, property-less Property Inquiry event alongside the real
// one (observed on persons 2586 and 2589). Recording it would append a blank row.
const prop = ev.property || {};
if (!prop.street) {
  return skip("no_property_on_event");
}

// Events older than the cutoff are ignored, so switching this on never texts
// the leads already sitting in the CRM.
const startAt = settings.inquiry_flow_start_at;
if (startAt && ev.created && new Date(ev.created) < new Date(startAt)) {
  return skip("before_flow_start", { created: ev.created, start_at: startAt });
}

// Idempotency: FUB retries webhook deliveries, and a retry must not re-append
// or re-send. event_id is the natural key.
const eventIdStr = String(ev.id ?? "");
if (inquiryRows.some(r => String(r.event_id ?? "") === eventIdStr && eventIdStr !== "")) {
  return skip("duplicate_event", { event_id: eventIdStr });
}

// ── match the event's own address (never the person's summary address) ──
const addressCandidates = dedupe([
  prop.street,
  [prop.street, prop.city, prop.state, prop.code].filter(Boolean).join(", ")
]);
const normalizedCandidates = dedupe(addressCandidates.map(v => normalize(v)));
const normalizedAddressCandidates = dedupe(addressCandidates.map(v => normalizeAddress(v)));

const matches = [];
for (const row of sheetRows) {
  const fields = [
    { key: "street_address", value: row.street_address || "" },
    { key: "property_key",   value: row.property_key   || "" },
  ];
  let score = 0;
  for (const field of fields) {
    const nf  = normalize(field.value);
    const naf = normalizeAddress(field.value);
    if (naf && normalizedAddressCandidates.includes(naf)) score += field.key === "street_address" ? 120 : 90;
    else if (nf && normalizedCandidates.includes(nf)) score += 70;
    else { for (const c of addressCandidates) { const nc = normalize(c); if (nc && nf && (nf.includes(nc) || nc.includes(nf))) { score += 20; break; } } }
  }
  if (score > 0) matches.push({ ...row, score });
}
matches.sort((a, b) => b.score - a.score);
const best = matches[0] || null;
const matched = !!best && best.score >= 80;

const phoneRaw = person.phones?.[0]?.value || "";
const digits = phoneRaw.replace(/\D/g, "");
const toNumber = digits ? (digits.length === 10 ? "+1" + digits : "+" + digits) : "";
const email = person.emails?.[0]?.value || "";

const isTestLead = (person.firstName || "") === "Test";

let match_status = "matched";
if (!matched) match_status = "unmatched";
else if (!best.cal_link) match_status = "no_cal_link";

const calLinkRaw = matched ? (best.cal_link || "") : "";

// Alert once per unmatched address, not once per inquiry — 522 Temple Rd alone
// produced five inquiries in a week.
const alreadyAlerted = inquiryRows.some(r =>
  normalizeAddress(r.property_address) === normalizeAddress(prop.street) &&
  String(r.alert_sent ?? "").toUpperCase() === "TRUE"
);
const needsAlert = match_status !== "matched" && !alreadyAlerted;

// No lead gets a cal link without passing Stripe Identity first. A repeat
// inquirer who already has a phone would otherwise skip the whole gate.
// lead_id in Identity_Verifications holds test-reset artifacts rather than FUB
// person ids, so match on person id OR phone.
// Compare the last 10 digits: FUB stores "8038047847", the sheet stores
// "18038047847", and Twilio uses "+18038047847".
const last10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const personLast10 = last10(phoneRaw);
const isVerified = identityRows.some(r => {
  const sameLead = String(r.lead_id ?? "") !== "" && String(r.lead_id) === String(person.id ?? "");
  const samePhone = personLast10 !== "" && last10(r.phone) === personLast10;
  return (sameLead || samePhone) && String(r.status ?? "").trim().toLowerCase() === "verified";
});

// The single place the test gate is applied. Removing the gate before launch
// means making this true for everyone, which switches BOTH the immediate send
// and the identity hand-off on for real leads.

// ── STAGE_GATE_MARKER: FUB stage gate ────────────────────────────────────────────
// Inquiries from other stages are still RECORDED (so nothing is lost and the Properties data gap is still visible), but no link is sent and no identity hand-off happens.
// Empty / missing allowed_stages == allow everything, so losing the Settings
// row degrades to the pre-gate behaviour rather than muting the whole system.
const allowedStages = String(settings.allowed_stages ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
// Sheets coerces on write and the stage names contain punctuation and mixed
// case ("Tenant Inquiry Lead (Do Not Contact)"), so compare normalized.
const personStage = String(person.stage ?? "").trim().toLowerCase();
// ── TRASH_TAG_GATE_MARKER: tag-based trash gate (replaces the old stage=="trash" check) ──
// See docs/n8n-workflows.md "FUB Trash-tag gate".
const tagsLower = (person.tags || []).map((t) => String(t).trim().toLowerCase());
// ── DATELESS_TRASH_TAG_MARKER ────────────────────────────────────────────────────────────
// A trash tag with no customTrashDate means we are seeing the tag for the first
// time -- "trashed NOW", not "trashed long ago". Infinity read as EXPIRED and
// let the lead through. See the Identity Gate's copy for the full story.
const rawTrashDateMs = new Date(person.customTrashDate || "").getTime();
const hasAnyTrashTag = ["permanent trash", "no response trash", "denied credit"].some((t) => tagsLower.includes(t));
const trashDateMs = Number.isFinite(rawTrashDateMs) ? rawTrashDateMs : (hasAnyTrashTag ? Date.now() : NaN);
const daysSinceTrash = Number.isFinite(trashDateMs) ? (Date.now() - trashDateMs) / 86400000 : Infinity;
let trashBlock = null;
if (tagsLower.includes("permanent trash")) trashBlock = "trash_permanent";
else if (tagsLower.includes("denied credit")) { if (daysSinceTrash <= 365) trashBlock = "trash_denied_credit"; }
else if (tagsLower.includes("no response trash")) { if (daysSinceTrash <= 90) trashBlock = "trash_temporary"; } // TRASH_TAG_RENAME_MARKER: real tag is "No Response Trash"
// ── TRASH_FALLTHROUGH_MARKER: stage fallback must run whenever no TAG produced a block.
// As an "else if" it was skipped by any matching tag, so a dateless or
// expired tag left someone LESS protected than an untagged person.
if (!trashBlock && ["trash", "permanent trash", "cold rental lead 1 month hold"].includes(String(person.stage ?? "").trim().toLowerCase())) trashBlock = "trash_untagged_fallback";
const stageAllowed = !trashBlock && (allowedStages.length === 0 || allowedStages.includes(personStage));

const testGateOpen = true; // TEST GATE LIFTED (was: isTestLead)

const deliverable = match_status === "matched" && !!calLinkRaw && !!toNumber;
// ── VERIFICATION_TOGGLE_MARKER ────────────────────────────────────────────────
// The switch. NOTE the default: `?? "true"` and `!== "false"`, so a
// missing or blank key means verification IS required. Every other
// *_enabled key in this estate reads `=== "true"` (absent = off); copying
// that here would mean a lost Settings row silently stops verifying
// everyone, with nothing looking broken.
const verificationRequired = String(settings.identity_verification_enabled ?? "true").trim().toLowerCase() !== "false";
const treatAsVerified = isVerified || !verificationRequired;
if (!verificationRequired) {
  console.log('[VERIFICATION_TOGGLE_MARKER] verification disabled — sending link directly for person ' + String(person.id ?? ''));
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
const outreachSuppressed = isSuppressed("cal_link", { person_id: person.id, phone: toNumber, email: email });

// Verified, or verification not required -> send this inquiry's link now.
const send_now = testGateOpen && stageAllowed && deliverable && treatAsVerified && !outreachSuppressed && !supUnreadable;
// Not verified yet -> hand off to the Identity Gate. It sends the verify SMS,
// and on success the Result Handler replays the sweep, which picks this row up.
const needs_gate = testGateOpen && stageAllowed && deliverable && !treatAsVerified && !outreachSuppressed && !supUnreadable;
let link_sent_value = "false";
if (trashBlock) link_sent_value = "skipped_" + trashBlock;
else if (!stageAllowed) link_sent_value = "skipped_stage_gate";
else if (!testGateOpen) link_sent_value = "skipped_test_gate";
// OUTREACH_SUPPRESSION_MARKER: LOWEST precedence — a trash or stage stamp says more
// about why this lead is quiet, and suppression can be lifted later.
//
// Recorded, not dropped — but the sweep recovers only "false" and
// "skipped_stage_gate", so this row is INERT until the dashboard's
// restart flips it back. Deliberate: resuming a sequence is an explicit
// action with a preview, not a side effect of a date passing.
//
// An UNREADABLE tab deliberately leaves the value at "false" instead, so
// the sweep — which re-checks suppression itself — delivers it later.
else if (outreachSuppressed) link_sent_value = "skipped_outreach_suppressed";

const baseCalLink = calLinkRaw ? (calLinkRaw.split("?")[0]).replace(/^(?!https?:\/\/)/, "https://") : "";
const enrichedCalLink = baseCalLink
  ? baseCalLink + "?metadata%5Bfub_person_id%5D=" + person.id + "&metadata%5Bphone%5D=" + encodeURIComponent(toNumber)
  : "";

const propertyAddress = matched ? (best.street_address || prop.street) : prop.street;

// ── SMS_FOOTER_MARKER ────────────────────────────────
// The do-not-reply footer, from ONE `sms_footer` Settings key, appended at
// render time. Nobody reads replies to the Twilio number: inbound reply
// monitoring was declined on 2026-09-21 and the footer is the honest
// counterpart to that. If reply monitoring is ever built, this comes out.
//
// Deliberately NOT typed into the *_sms_template values: the next person to
// edit a template would not know to re-add it, and seven copies of one
// sentence drift. EMPTYING the key switches the footer off everywhere.
//
// Read from a Settings node that has already executed on this path, so it
// costs no extra Sheets request (gotcha 4).
const smsFooter = String(settings.sms_footer ?? "").trim();
// Never footer an EMPTY body — that would send the footer on its own, which
// on a failed render is the only thing the lead would receive. Never append
// twice, so a re-render cannot stack it.
const withFooter = (m) => {
  const b = String(m ?? "");
  if (!smsFooter || !b || b.includes(smsFooter)) return b;
  return b + "\n\n" + smsFooter;
};

const template = settings.sms_template || "";
const message = template
  .replace(/\{\{greeting\}\}/g, "Hello!")
  .replace(/\{\{first_name\}\}/g, person.firstName || person.name || "")
  .replace(/\{\{property_address\}\}/g, propertyAddress)
  .replace(/\{\{cal_link\}\}/g, enrichedCalLink)
  .replace(/\{\{apply_link\}\}/g, settings.apply_link || "");

return [{ json: {
  skip: false,
  send_now,
  needs_gate,
  is_verified: isVerified,
  needs_alert: needsAlert,
  // Inquiries row
  event_id: eventIdStr,
  person_id: String(ev.personId ?? person.id ?? ""),
  person_name: person.name || "",
  property_key: matched ? (best.property_key || "") : "",
  cal_link: calLinkRaw,
  inquired_at: ev.created || new Date().toISOString(),
  link_sent: link_sent_value,
  source: ev.source || "",
  property_address: prop.street,
  match_status,
  phone: toNumber,
  email,
  alert_sent: needsAlert ? "TRUE" : "",
  // ── VERIFICATION_STAMP_MARKER ──────────────────────────────────────────────
  // The POLICY in force for this row, not an outcome. Without it, a funnel
  // spanning a flip of identity_verification_enabled compares verification
  // rates across two different sets of rules and cannot tell that it has.
  // `verificationRequired` is the same value the routing decision above used,
  // so the stamp can never disagree with what actually happened to this lead.
  verification_required: verificationRequired ? "TRUE" : "FALSE",
  // send-time fields
  enriched_cal_link: enrichedCalLink,
  message: withFooter(message),
  from_number: settings.from_number || "",
  alert_cc_phones: settings.alert_cc_phones || "", // INQUIRY_ALERT_MARKER
  sent_at: new Date().toISOString(),
  alert_phone: settings.unmatched_inquiry_alert_phone || "",
  alert_message: "RF: inquiry for \"" + prop.street + "\" (" + (prop.city || "") + ") has no matching row in the Properties tab - no cal link was sent. Lead: " + (person.name || "unknown") + ".",
  is_test_lead: isTestLead,
  stage: person.stage || "",
  stage_allowed: stageAllowed,
  match_score: best?.score ?? 0
}}];
