// ── NEW_INQUIRY_LEAD_ALERT_MARKER: build the staff SMS ───────────
// Named-node reference, never $json: the immediate input here is the Settings
// read's rows, not the watcher's output. Gotcha 12 / 19.
const lead = $("Trash Transition Watcher").first().json;

// The Settings read is onError-tolerant, so it can hand back an { error }
// item instead of rows. Fail loudly in the execution log rather than sending
// a text with an empty "to" (which is what Twilio error 21604 looks like).
const rows = $items("Read Settings (New Lead Alert)").map((i) => i.json || {});
const settings = {};
for (const row of rows) {
  if (row.key && row.value !== undefined) settings[row.key] = row.value;
}

// Reuses the Zillow flow's recipient by client decision — same "someone must
// go find this lead's phone number" job, same person doing it today.
const alertPhone = String(settings.rental_application_alert_phone ?? "").trim();
const fromNumber = String(settings.from_number ?? "").trim();
if (!alertPhone || !fromNumber) {
  console.log(
    "NEW-LEAD ALERT NOT SENT — missing Settings values. " +
      `person_id=${lead.new_lead_person_id} name="${lead.new_lead_name}" ` +
      `rental_application_alert_phone="${alertPhone}" from_number="${fromNumber}"`
  );
  return [];
}

const name = lead.new_lead_name || `FUB person #${lead.new_lead_person_id}`;
const source = lead.new_lead_source ? ` Source: ${lead.new_lead_source}.` : "";
const message =
  `RF: New tenant inquiry lead ${name} entered "${lead.new_lead_stage}" in FUB ` +
  `with no phone number. FUB person #${lead.new_lead_person_id}.${source} ` +
  `Add their phone number in FUB to kick off the usual verification flow.`;

console.log(
  `NEW-LEAD ALERT person_id=${lead.new_lead_person_id} name="${name}" ` +
    `from_cache="${lead.new_lead_from_cache}" created=${lead.new_lead_created}`
);

return [{ json: {
  message,
  alert_phone: alertPhone,
  from_number: fromNumber,
  person_id: lead.new_lead_person_id,
  person_name: name,
  sent_at: new Date().toISOString(),
} }];