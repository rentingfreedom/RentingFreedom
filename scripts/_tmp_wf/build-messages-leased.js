// PROPERTY_LEASED_NOTIFY_MARKER
// One item in (via 'Read Settings', which this node ignores as its own
// input), one item out. The webhook body is read by NAMED reference, not
// $json/$input -- this node's immediate input is Settings' ~60 rows, not the
// webhook payload (gotcha 19 / gotcha 12).
const body = ($('Webhook').first().json || {}).body || {};

const settingsRows = $('Read Settings').all().map((i) => i.json);
const settings = {};
for (const r of settingsRows) {
  const k = String(r.key ?? '').trim();
  if (k) settings[k] = String(r.value ?? '').trim();
}

const personId = String(body.personId || '').trim();
// PROPERTY_LEASED_FIRST_NAME_MARKER -- first whitespace-delimited token of the full name, same
// convention as the Booking Handler's access test gate. Blank renders
// "Hi ," -- accepted, matching the CAL_LINK_EMAIL_COPY_MARKER precedent
// for the identical gap elsewhere in this estate.
const firstName = String(body.name || '').trim().split(/\s+/)[0] || '';
const phone = String(body.phone || '').trim();
const email = String(body.email || '').trim();
const propertyAddress = String(body.propertyAddress || body.propertyKey || 'the property').trim();
const isBooked = String(body.messageState || '').trim().toLowerCase() === 'booked';

// SMS_FOOTER_MARKER -- identical helper to every other lead-facing build
// node in this estate, copied verbatim rather than re-derived.
const smsFooter = String(settings.sms_footer || '').trim();
const withFooter = (m) => {
  const b = String(m ?? '');
  if (!smsFooter || !b || b.includes(smsFooter)) return b;
  return b + '\n\n' + smsFooter;
};

// Spacing is added HERE, in code, rather than trusted to a leading/trailing
// space stored in the Settings cell -- live testing showed Google Sheets (or
// whatever in the read path) silently trims that whitespace, producing
// "cancelled.Thank you" with no space. .trim() first so it is immune to
// however the value actually arrives, then the exact space this template
// needs is added back explicitly.
const smsTemplate = settings.property_leased_sms_template || '';
const smsCancelNoteRaw = String(settings.property_leased_sms_cancel_note || '').trim();
const smsCancelPart = isBooked && smsCancelNoteRaw ? smsCancelNoteRaw + ' ' : '';
const smsRaw = smsTemplate
  .replace(/\{\{property_address\}\}/g, propertyAddress)
  .replace(/\{\{cancel_note\}\}/g, smsCancelPart)
  .replace(/\{\{first_name\}\}/g, firstName);
const smsMessage = withFooter(smsRaw);

const emailSubjectTemplate = settings.property_leased_email_subject || '';
const emailBodyTemplate = settings.property_leased_email_body || '';
const emailCancelNoteRaw = String(settings.property_leased_email_cancel_note || '').trim();
const emailCancelPart = isBooked && emailCancelNoteRaw ? ' ' + emailCancelNoteRaw : '';

const emailSubject = emailSubjectTemplate
  .replace(/\{\{property_address\}\}/g, propertyAddress)
  .replace(/\{\{first_name\}\}/g, firstName);
const emailBody = emailBodyTemplate
  .replace(/\{\{property_address\}\}/g, propertyAddress)
  .replace(/\{\{cancel_note\}\}/g, emailCancelPart)
  .replace(/\{\{first_name\}\}/g, firstName);

if (!smsTemplate) console.log('[property-leased-notify] property_leased_sms_template is empty -- SMS body will be blank');
if (!emailBodyTemplate) console.log('[property-leased-notify] property_leased_email_body is empty -- email body will be blank');

return [{ json: {
  personId,
  phone,
  email,
  from_number: settings.from_number || '',
  propertyAddress,
  messageState: body.messageState || '',
  message: smsMessage,
  subject: emailSubject,
  emailBody,
} }];
