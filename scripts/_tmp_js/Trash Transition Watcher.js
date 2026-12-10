// ── TRASH_TAG_GATE_MARKER: stage-transition watcher, stamps customTrashDate ──
// FUB's peopleUpdated webhook carries no previous-stage data (confirmed live,
// 2026-08-06/07 against real executions) -- customTrashGateLastStage is our
// own cache of "what stage did we last see this person in", written by this
// node. A transition is "entering a trash-family stage the cache didn't
// already show them in". See docs/n8n-workflows.md "FUB Trash-tag gate".
const personPayload = $items("FUB - Get Person")[0]?.json || {};
const person = personPayload.people?.[0] || personPayload;
// ── WATCHER_ISOLATION_MARKER: the notes fetch is allowed to fail without aborting this
// workflow (onError: continueRegularOutput), so it can hand us an { error }
// item instead of notes. We cannot check for the reapply self-collision
// marker in that case -- so do NOT stamp customTrashDate on an unverified
// basis. Refreshing the cache field is still safe and keeps future
// comparisons accurate. See docs/n8n-workflows.md "Watcher isolation".
const notesPayload = $items("FUB - Get Recent Notes")[0]?.json || {};
const notesUnavailable = !!notesPayload.error || !Array.isArray(notesPayload.notes);
const recentNotes = Array.isArray(notesPayload.notes) ? notesPayload.notes : [];

const TRASH_STAGES = ["trash", "permanent trash", "cold rental lead 1 month hold"];
const currentStage = String(person.stage ?? "").trim();
const currentStageLower = currentStage.toLowerCase();
const cachedStage = String(person.customTrashGateLastStage ?? "").trim();
const cachedStageLower = cachedStage.toLowerCase();

const cacheStale = cachedStageLower !== currentStageLower;

// ── NEW_INQUIRY_LEAD_ALERT_MARKER: alert a human when a lead lands in the ─────
// initial-inquiry stage with no phone number, so someone can go find one.
// FUB's peopleUpdated payload carries no previous stage, so entry is detected
// against customTrashGateLastStage — the cache this node already maintains.
// See scripts/n8n-add-new-inquiry-lead-alert.mjs for the full rationale.
const NEW_LEAD_ALERT_STAGE = "tenant inquiry lead (do not contact)";
// An empty cache means "first time this system has ever seen this person",
// which is ambiguous: a brand-new lead and a pre-existing record that simply
// predates the watcher look identical. 14 of the 16 people in this stage
// today have an empty cache, so treating empty as "new" would text about all
// of them. Their creation timestamp is what separates the two.
const NEW_LEAD_CREATED_WINDOW_MS = 60 * 60 * 1000;
const personCreatedMs = new Date(person.created ?? "").getTime();
const recentlyCreated =
  Number.isFinite(personCreatedMs) && Date.now() - personCreatedMs < NEW_LEAD_CREATED_WINDOW_MS;
// FUB returns phones: [] (not a missing key) for a lead with none — e.g. a
// Zillow inquiry, which carries only an anonymized @convo.zillow.com email.
const hasPhone =
  Array.isArray(person.phones) &&
  person.phones.some((p) => String(p?.value ?? "").trim() !== "");
const enteringInquiryStage =
  currentStageLower === NEW_LEAD_ALERT_STAGE &&
  cacheStale &&
  (cachedStageLower !== "" || recentlyCreated);
const notifyNewInquiryLead = enteringInquiryStage && !hasPhone;
const newLeadAlert = {
  notify_new_inquiry_lead: notifyNewInquiryLead,
  new_lead_person_id: person.id ?? "",
  new_lead_name: String(person.name ?? "").trim(),
  new_lead_stage: currentStage,
  new_lead_source: String(person.source ?? "").trim(),
  new_lead_email: person.emails?.[0]?.value ?? "",
  new_lead_created: person.created ?? "",
  new_lead_from_cache: cachedStage,
};

// ── WATCHER_SCOPE_MARKER: only act on the two gated tenant stages ──────────────
// The client's FUB account is not only a rental CRM (owners, lenders,
// developers, general contacts also live in it). Client decision 2026-08-07:
// this watcher must not write to those people at all. Hardcoded rather than
// read from Settings' allowed_stages because this node runs BEFORE
// Read Settings -- see scripts/n8n-add-watcher-scope.mjs for the full
// rationale. Keep in sync with the production allowed_stages value.
const WATCH_SCOPE_STAGES = [
  "tenant inquiry lead (do not contact)",
  "tenant still looking for rental",
];
const inScope = WATCH_SCOPE_STAGES.includes(currentStageLower);
const cachedInScope = WATCH_SCOPE_STAGES.includes(cachedStageLower);
const inTrashFamily = TRASH_STAGES.includes(currentStageLower);
// A first-ever-seen person already sitting in trash (empty cache) is still
// stamped: a trash tag with NO customTrashDate computes as Infinity days,
// which the tag policy treats as EXPIRED and lets through. Stamping errs
// toward blocking, which is the safe direction.
const watcherApplies = inScope || (inTrashFamily && (cachedInScope || cachedStageLower === ""));
if (!watcherApplies) {
  return [{ json: { needs_write: false, reason: "out_of_scope", stage: currentStage, ...newLeadAlert, notify_new_inquiry_lead: false } }];
}
const enteringTrashFamily = inTrashFamily && cacheStale && (cachedInScope || cachedStageLower === "");

// Self-collision: the reapply-reroute nodes further down this same workflow
// already set customTrashDate correctly in the SAME PUT call that moved the
// stage back -- and that PUT itself re-fires this webhook. Detect that by
// looking for the marker note it leaves, posted in the last 5 minutes, so
// this node doesn't clobber the preserved date with "now".
const REAPPLY_NOTE_MARKER = "Automation: reapply blocked";
const recentReapplyNote = recentNotes.find((n) => {
  if (!String(n.body ?? "").includes(REAPPLY_NOTE_MARKER)) return false;
  const noteMs = new Date(n.created).getTime();
  return Number.isFinite(noteMs) && Date.now() - noteMs < 5 * 60 * 1000;
});

const shouldStamp = enteringTrashFamily && !recentReapplyNote && !notesUnavailable;

if (!shouldStamp && !cacheStale) {
  return [{ json: { needs_write: false, reason: "no_change", ...newLeadAlert } }];
}

const updateBody = {};
if (shouldStamp) updateBody.customTrashDate = new Date().toISOString();
if (cacheStale) updateBody.customTrashGateLastStage = currentStage;

return [{ json: {
  needs_write: true,
  person_id: person.id,
  update_body: updateBody,
  stamped: shouldStamp,
  suppressed_by_reapply_note: !!recentReapplyNote,
  ...newLeadAlert,
} }];