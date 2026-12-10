
// Catch-up sweep: one SMS per unsent Inquiries row for this person.
//
// Replaces the old behaviour of reading person.customCalLink, which only ever
// held the MOST RECENT inquiry's link — so a lead who inquired about two
// properties only ever got the second one's link.
const person = $items("FUB - Get Person")[0]?.json?.people?.[0] || {};
const textLogRows  = $items("Read Text Log").map(i => i.json || {});
const settingsRows = $items("Read Settings").map(i => i.json || {});
const inquiryRows  = $items("Read Inquiries").map(i => i.json || {});

const settings = {};
for (const row of settingsRows) {
  if (row.key && row.value) settings[row.key] = row.value;
}

const isTestMode = (person.firstName || "") === "Test";
const phone = person.phones?.[0]?.value;
const email = person.emails?.[0]?.value || ""; // CAL_LINK_EMAIL_MARKER

const bail = (reason, extra) => [{ json: { skipped: true, reason, person_id: String(person.id ?? ""), person_name: person.name, ...(extra || {}) } }];

if (!phone) return bail("no_phone");

// ── STAGE_GATE_MARKER: FUB stage gate ────────────────────────────────────────────
// A lead who leaves the allowed stages stops being swept, even for rows already recorded as unsent.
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

if (!stageAllowed) return bail(trashBlock || "stage_not_allowed", { stage: person.stage || "" });


const digits = String(phone).replace(/\D/g, "");
const toNumber = digits.length === 10 ? "+1" + digits : "+" + digits;

// Rows this person is still owed. The lead-age guard that used to live here is
// gone: Inquiries rows only exist for events after inquiry_flow_start_at, so an
// old lead making a NEW inquiry is now served correctly instead of dropped.
// ── STAGE_GATE_RACE_MARKER ────────────────────────────────────────────────────────────
// A row stamped skipped_stage_gate may be a RACE victim, not a policy
// decision: FUB creates a Zillow lead in stage "Lead" and its own lead flow
// promotes them to a gated tenant stage ~600ms later, so an inquiry event can
// land on the wrong side of it (confirmed live, person 2752). The stamp was
// permanent, so the Identity Gate would go on to ask them to verify and they
// would verify into silence.
//
// This is safe HERE and nowhere else: everything above has already re-applied
// the full gate for THIS execution — allowed_stages, all three trash tags and
// the trash-family fallback — and bailed if it did not pass. Reaching this
// line means the lead is allowed right now, which is the only moment that
// matters. We are not bypassing the gate; we are deferring to a later run of it.
//
// Recency guard: the race window is sub-second, so a recent stamp is a victim
// and an old one was a correct decision whose link is now stale. 0 disables
// recovery entirely. An unparseable inquired_at is NOT recovered — unknown
// age must never become "fire it" (same direction as the trash-date rule).
const recheckDaysRaw = Number(settings.stage_gate_recheck_days ?? 7);
const recheckDays = Number.isFinite(recheckDaysRaw) ? recheckDaysRaw : 7;
const nowMsForRace = Date.now();
const isSendableRow = (r) => {
  const v = String(r.link_sent ?? "").trim().toLowerCase();
  if (v === "false") return true;
  // skipped_test_gate is NOT recovered: a permanent fact about the pre-launch
  // period, not a race.
  if (v !== "skipped_stage_gate") return false;
  if (!(recheckDays > 0)) return false;
  const stampedAt = new Date(r.inquired_at || "").getTime();
  if (!Number.isFinite(stampedAt)) return false;
  const ageMs = nowMsForRace - stampedAt;
  if (ageMs > recheckDays * 86400000) return false;
  console.log("[stage-gate-race] event_id=" + r.event_id + " was stamped skipped_stage_gate " +
    Math.round(ageMs / 3600000) + "h ago; the stage gate passes now, re-including it");
  return true;
};

const pending = inquiryRows.filter(r =>
  String(r.person_id ?? "") === String(person.id ?? "") &&
  isSendableRow(r) &&
  String(r.match_status ?? "").trim() === "matched" &&
  String(r.cal_link ?? "").trim() !== ""
);

if (!pending.length) return bail("no_pending_inquiries");

const baseOf = (l) => String(l || "").split("?")[0].replace(/^(?!https?:\/\/)/, "https://");

// Dedup is now per person AND per property. The old per-person check would have
// suppressed the second property's link outright.
const sentBases = new Set(
  textLogRows
    .filter(r => String(r.person_id ?? "") === String(person.id ?? "") && r.sent_at)
    .map(r => baseOf(r.cal_link))
);

const template  = settings.sms_template || "";
const applyLink = settings.apply_link || "";
const fromNumber = settings.from_number || "";
const nowIso = new Date().toISOString();

const out = [];
for (const row of pending) {
  const base = baseOf(row.cal_link);
  if (!isTestMode && sentBases.has(base)) continue;

  const enrichedCalLink = base + "?metadata%5Bfub_person_id%5D=" + person.id + "&metadata%5Bphone%5D=" + encodeURIComponent(toNumber);
  const propertyAddress = row.property_address || row.property_key || "the property";

  const message = template
    .replace(/\{\{greeting\}\}/g, "Hello!")
    .replace(/\{\{first_name\}\}/g, person.firstName || person.name || "")
    .replace(/\{\{property_address\}\}/g, propertyAddress)
    .replace(/\{\{cal_link\}\}/g, enrichedCalLink)
    .replace(/\{\{apply_link\}\}/g, applyLink);

  out.push({ json: {
    skipped: false,
    event_id: String(row.event_id ?? ""),
    person_id: String(person.id ?? ""),
    fub_person_id: String(person.id ?? ""),
    person_name: person.name,
    phone: toNumber,
    email, // CAL_LINK_EMAIL_MARKER
    from_number: fromNumber,
    cal_link: row.cal_link,
    property_address: propertyAddress,
    enrichedCalLink,
    message,
    sent_at: nowIso
  }});
}

if (!out.length) return bail("all_already_sent");
return out;
