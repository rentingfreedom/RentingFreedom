const person = $items("FUB - Get Person")[0]?.json?.people?.[0] || {};
const settingsRows = $items("Read Settings").map(i => i.json || {});
const identityRows = $items("Read Identity Verifications").map(i => i.json || {});
const originalBody = $("Webhook").first().json.body || {};

// ── READ_ISOLATION_MARKER ────────────────────────────────────────────────────────────
// Read Settings / Read Identity Verifications now carry onError:
// continueRegularOutput so a Sheets quota blip can't abort the WHOLE
// execution -- that used to also silently kill the unrelated, already-
// scheduled "New Inquiry Lead?" branch, which needs nothing from either
// read. On failure they hand back a row shaped { error: <message> }.
// Reading garbage settings (empty allowed_stages, missing from_number) or a
// garbage identityRows (silently "no pending session found") is not an
// acceptable substitute for a real read -- same "blocking is the safer
// direction" reasoning as the pending-verification guard's unparseable
// sent_at case.
const sheetsUnavailable =
  settingsRows.some((r) => r && r.error) || identityRows.some((r) => r && r.error);
if (sheetsUnavailable) return fail("sheets_unavailable");

const settings = {};
for (const row of settingsRows) {
  if (row.key && row.value !== undefined) settings[row.key] = row.value;
}

const stage = (person.stage || "").trim();
const phone = person.phones?.[0]?.value;

function fail(reason) {
  return [{ json: {
    proceed: false, reason,
    person_id: person.id ? String(person.id) : "",
    person_name: person.name || "",
  } }];
}

// Same safeguard as the existing SMS workflow: only proceed for synthetic
// test leads until this is validated end-to-end on real applicants.
const isTestMode = (person.firstName || "") === "Test";
// TEST GATE LIFTED: the "not_test_mode" early return was removed here.
// isTestMode is deliberately still COMPUTED — the "already_sent" check
// below reads !isTestMode as a dedup bypass for the reusable test
// contact. Forcing isTestMode = true would make that bypass permanent
// for everyone and let real leads get repeat verification SMS.

if (!phone) return fail("no_phone");

// ── VERIFICATION_TOGGLE_MARKER ────────────────────────────────────────────────
// Belt and braces. The inquiry flow already declines to route here while
// the switch is off, but this gate is also entered by the Result Handler
// replay and by the SHEETS_RETRY_MARKER self-POST — paths the inquiry flow
// does not control. Without this, a verify SMS could still escape after
// the switch was thrown.
//
// Same inverted default as the other two sites: absent means REQUIRED.
if (!(String(settings.identity_verification_enabled ?? "true").trim().toLowerCase() !== "false")) return fail("verification_disabled");

// ── TRASH_TAG_GATE_MARKER: tag-based trash gate (replaces the old stage=="trash" check) ──
// See docs/n8n-workflows.md "FUB Trash-tag gate".
// Reroute PATCH + marker note happen downstream of "Should Proceed?" (false
// branch) -> "Needs Reapply Reroute?", not here — this node only decides.
const tagsLower = (person.tags || []).map((t) => String(t).trim().toLowerCase());
const rawTrashDateMs = new Date(person.customTrashDate || "").getTime();
// ── DATELESS_TRASH_TAG_MARKER ────────────────────────────────────────────────────────────
// A trash tag with NO customTrashDate used to compute Infinity days, which
// never satisfies <=, so the tag read as EXPIRED and let the lead straight
// through. The client tags FIRST and moves the stage SECOND, so every newly
// tagged lead sat in that hole. Confirmed live 2026-08-26: seven people in one
// burst, saved only by a Sheets quota error.
// A tag we are seeing with no date means "trashed NOW", not "trashed long ago".
// Synthesising now() makes both windows block with no special-casing.
const TRASH_TAG_NAMES = ["permanent trash", "no response trash", "denied credit"];
const hasAnyTrashTag = tagsLower.some((t) => TRASH_TAG_NAMES.includes(t));
const trashDateMs = Number.isFinite(rawTrashDateMs)
  ? rawTrashDateMs
  : (hasAnyTrashTag ? Date.now() : NaN);
const daysSinceTrash = Number.isFinite(trashDateMs) ? (Date.now() - trashDateMs) / 86400000 : Infinity;
const effectiveTrashDateIso = Number.isFinite(trashDateMs)
  ? new Date(trashDateMs).toISOString()
  : (person.customTrashDate || "");
let trashBlock = null;
if (tagsLower.includes("permanent trash")) trashBlock = { reason: "trash_permanent", rerouteStage: "Cold Rental Lead 1 month Hold" }; // TRASH_TAG_RENAME_MARKER: Permanent Trash stage retired, reroute to the single Cold stage
else if (tagsLower.includes("denied credit")) { if (daysSinceTrash <= 365) trashBlock = { reason: "trash_denied_credit", rerouteStage: "Cold Rental Lead 1 month Hold" }; }
else if (tagsLower.includes("no response trash")) { if (daysSinceTrash <= 90) trashBlock = { reason: "trash_temporary", rerouteStage: "Cold Rental Lead 1 month Hold" }; } // TRASH_TAG_RENAME_MARKER: real tag is "No Response Trash"; Trash stage retired from this process
// ── TRASH_FALLTHROUGH_MARKER: the stage fallback must run whenever no TAG produced a
// block -- as an "else if" it was skipped by any matching tag, so a
// dateless/expired tag left someone LESS protected than an untagged
// person. See scripts/n8n-add-trash-fallthrough.mjs.
if (!trashBlock && ["trash", "permanent trash", "cold rental lead 1 month hold"].includes(stage.toLowerCase())) trashBlock = { reason: "trash_untagged_fallback", rerouteStage: null };
// ── TAG_EXPIRY_CLEANUP_MARKER: strip a trash tag whose window has provably expired ──────
// All three tags share ONE customTrashDate (the most recent transition), so
// a stale tag riding alongside a fresh one silently wins the precedence rule
// -- Denied Credit would give 365 days and reroute to Cold Hold when the real
// event was a 90-day Trash. Precedence logic can't tell them apart; removing
// the expired tag while it IS still expired is the only point where we can.
// Permanent Trash has no window and is never removed. A tag with no real
// date is left alone: Infinity days reads as "expired", but the absence of
// OUR field is not evidence about the CLIENT's tag.
const TAG_WINDOW_DAYS = { "no response trash": 90, "denied credit": 365 }; // TRASH_TAG_RENAME_MARKER
const hasRealTrashDate = Number.isFinite(rawTrashDateMs); // DATELESS_TRASH_TAG_MARKER: RAW on purpose — cleanup must never fire on a synthesised date
const expiredTags = hasRealTrashDate
  ? (person.tags || []).filter((t) => {
      const w = TAG_WINDOW_DAYS[String(t).trim().toLowerCase()];
      return w !== undefined && daysSinceTrash > w;
    })
  : [];
const cleanedTags = (person.tags || []).filter((t) => !expiredTags.includes(t));
const needsTagCleanup = expiredTags.length > 0;

if (trashBlock) {
  const needsReapplyReroute = !!trashBlock.rerouteStage && stage.toLowerCase() !== trashBlock.rerouteStage.toLowerCase();
  return [{ json: {
    proceed: false, reason: trashBlock.reason,
    person_id: person.id ? String(person.id) : "",
    person_name: person.name || "",
    needs_reapply_reroute: needsReapplyReroute,
    reapply_reroute_stage: trashBlock.rerouteStage || "",
    reapply_preserved_trash_date: effectiveTrashDateIso, // DATELESS_TRASH_TAG_MARKER
    needs_tag_cleanup: needsTagCleanup,
    expired_tags: expiredTags,
    cleaned_tags: cleanedTags,
    trash_date: person.customTrashDate || "",
  } }];
}

// REJECTED_GUARD_RETIRED (2026-09-01): a `rejected_stage` guard lived here,
// comparing the stage against the `rejected_stage_label` Setting. No FUB
// stage was ever named "Rejected", so it never matched anything. Rejection
// is handled by the `Denied Credit` trash tag (365d) and `allowed_stages`,
// both of which re-check at send time. Do not reinstate without a real stage.

// ── STAGE_GATE_MARKER: FUB stage gate ────────────────────────────────────────────
// A lead outside the allowed stages never gets a verification SMS.
// Empty / missing allowed_stages == allow everything, so losing the Settings
// row degrades to the pre-gate behaviour rather than muting the whole system.
const allowedStages = String(settings.allowed_stages ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
// Sheets coerces on write and the stage names contain punctuation and mixed
// case ("Tenant Inquiry Lead (Do Not Contact)"), so compare normalized.
const personStage = String(person.stage ?? "").trim().toLowerCase();
const stageAllowed = allowedStages.length === 0 || allowedStages.includes(personStage);

if (!stageAllowed) return fail("stage_not_allowed:" + stage);


// Test-mode leads are reused indefinitely for end-to-end testing, so
// don't let a prior session block a fresh test run.
const alreadySent = identityRows.some(r => String(r.lead_id) === String(person.id));
if (!isTestMode && alreadySent) return fail("already_sent");

// ── PENDING_VERIFICATION_GUARD_MARKER ────────────────────────────────────────────────────────────
// A second inquiry from the same lead while their first verification session
// is still open must not fire a second Stripe session / second SMS — the
// Inquiry flow calls this gate on every inquiry from an unverified lead by
// design, so THIS is the place that has to be safe to call more than once.
// Applies to test leads too (this is exactly how the bug was found).
// Matched on person_id OR phone (last 10 digits — formats vary: FUB stores
// bare digits, the sheet/Twilio store "+1..."), same discipline as the
// Inquiry flow's identity lookup. A pending row older than the TTL is
// treated as abandoned, not "in flight", so a lead who never finished
// Stripe Identity isn't stuck forever.
const pendingTtlHours = Number(settings.identity_verification_pending_ttl_hours ?? 24) || 24;
const last10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const personLast10 = last10(phone);
const nowMs = Date.now();
const hasPendingSession = identityRows.some(r => {
  const sameLead = String(r.lead_id ?? "") !== "" && String(r.lead_id) === String(person.id ?? "");
  const samePhone = personLast10 !== "" && last10(r.phone) === personLast10;
  if (!(sameLead || samePhone)) return false;
  if (String(r.status ?? "").trim().toLowerCase() !== "pending") return false;
  const sentMs = new Date(r.sent_at).getTime();
  // Unparseable sent_at can't be judged stale — treat as still in flight
  // rather than risk letting a second SMS through.
  const ageHours = Number.isFinite(sentMs) ? (nowMs - sentMs) / 3600000 : 0;
  return ageHours < pendingTtlHours;
});
if (hasPendingSession) return fail("verification_already_pending");

// ── VERIFICATION_WAIVER_MARKER ──────────────────────────────────────────────────
// A lead who APPLIED while verification was off is never asked to verify,
// whatever the switch says now. Client decision 2026-09-19.
//
// LAST guard on purpose. Placed above the trash/stage checks it would bail
// before the trash-blocked return path, which is what carries the tag-expiry
// cleanup and reapply-reroute fields — silently losing that housekeeping for
// any waived lead who is later trash-tagged. Here it can only intercept a
// lead who would otherwise have been sent a verification SMS.
//
// Without this, flipping back ON would ask them: they have no
// Identity_Verifications row, so `alreadySent` is false, and any routine
// peopleUpdated from FUB then walks them through every guard to a verify SMS.
// Confirmed against this deployed node before the fix: proceed=true, reason=ok.
//
// The waiver is Inquiries.verification_required === FALSE on any row for this
// lead (VERIFICATION_STAMP_MARKER). BLANK is NOT a waiver — blank means the row
// predates the stamp, i.e. verification WAS required, which is the safe reading.
// Matched on person_id OR phone last-10, the same permissive identity join the
// inquiry flow uses, because a FUB merge changes person_id and losing the
// waiver would mean asking someone we promised never to ask.
const waiverRows = $items("Read Inquiries (Waiver)").map(i => i.json || {});
const waiverLast10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const waiverPhone = waiverLast10(phone);
const verificationWaived = waiverRows.some(r => {
  const sameLead = String(r.person_id ?? "") !== "" && String(r.person_id).trim() === String(person.id ?? "").trim();
  const samePhone = waiverPhone !== "" && waiverLast10(r.phone) === waiverPhone;
  if (!(sameLead || samePhone)) return false;
  // Gotcha 14: Sheets stores "FALSE" as a boolean, so normalise before compare.
  return String(r.verification_required ?? "").trim().toLowerCase() === "false";
});
if (verificationWaived) return fail("verification_waived");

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
// LAST guard, for the same reason the waiver is: bailing above the
// trash/stage checks would skip the trash-blocked return path, which is
// what carries the tag-expiry cleanup and reapply-reroute fields.
if (supUnreadable) return fail("outreach_suppression_unreadable");
if (isSuppressed("identity", { person_id: person.id, phone: phone, email: person.emails?.[0]?.value })) {
  return fail("outreach_suppressed");
}

const digits = phone.replace(/\D/g, "");
const toNumber = digits.length === 10 ? `+1${digits}` : `+${digits}`;

return [{ json: {
  proceed: true,
  reason: "ok",
  person_id: String(person.id),
  person_name: person.name || "",
  first_name: person.firstName || person.name || "",
  email: person.emails?.[0]?.value || undefined,
  stage,
  phone: toNumber,
  from_number: settings.from_number || "",
  identity_sms_template: settings.identity_verification_sms_template || "",
  original_webhook_body: JSON.stringify(originalBody),
  needs_tag_cleanup: needsTagCleanup,
  expired_tags: expiredTags,
  cleaned_tags: cleanedTags,
  trash_date: person.customTrashDate || "",
} }];