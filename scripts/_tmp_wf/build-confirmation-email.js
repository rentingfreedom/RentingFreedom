
function fmtDate(iso) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function fmtTime(iso) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso)); }
  catch (e) { return iso; }
}
function classify(eventTypeId) {
  const id = Number(eventTypeId);
  if (id === 6483829) return 'walkthrough';
  if (id === 6483828) return 'consult';
  return 'showing';
}
function propertyAddressFromTitle(title) {
  return String(title ?? '').replace(/\s+Walk-Through$/i, '').trim();
}
function genToken() {
  const rand = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
  return rand + Date.now().toString(36);
}
function isTestBooking(personId, attendeeEmail) {
  return String(personId ?? '') === '2545' || String(attendeeEmail ?? '').toLowerCase() === 'merritt.andrewt@gmail.com';
}

const b = $('Classify & Build Row').first().json;
const settings = {};
$('Read Settings (Immediate)').all().forEach(i => { if (i.json.key) settings[i.json.key] = i.json.value; });

const enabled = String(settings.cal_reminders_enabled ?? 'true').trim().toLowerCase() === 'true';
const catEnabled = String(settings['cal_' + b.category + '_enabled'] ?? 'true').trim().toLowerCase() === 'true';
// isTest gate: only Test Test9 / Andrew's own bookings actually send while the
// system is being brought up — see file header. Once ready for real leads,
// this is the one line to change (same convention as the rest of the system).
const testGateOpen = true; // TEST GATE LIFTED (was: b.isTest)
const finalSend = enabled && catEnabled && testGateOpen;

const eventName = b.eventTypeTitle;
const dateStr = fmtDate(b.startTime);
const timeStr = fmtTime(b.startTime);
const welcomeLetter = settings.cal_welcome_letter_link ?? '';

let subject, message;
if (b.category === 'walkthrough') {
  subject = `Confirmed: ${eventName} with ${b.hostName} on ${dateStr}`;
  message = `Hi ${b.attendeeName},<br><br>Your ${eventName} with ${b.hostName} at ${timeStr} on ${dateStr} is scheduled.`
    + (b.description ? `<br><br>${b.description}` : '')
    + (b.location ? `<br><br>Location: ${b.location}` : '')
    + (b.notes ? `<br><br>${b.notes}` : '');
} else if (b.category === 'consult') {
  subject = `Confirmed: ${eventName} with ${b.hostName} on ${dateStr}`;
  message = `${b.attendeeName},<br><br>Your ${eventName} with ${b.hostName} at ${timeStr} on ${dateStr} is scheduled.<br><br>`
    + `The link below is a document that discusses the major factors you should consider when deciding to rent or sell your home. Take a look at the file and prepare as many questions as you can so we can make the most of our time together.<br><br>`
    + `I look forward to meeting with you.<br><br>`
    + `<a href="${welcomeLetter}">Property Owner Welcome Letter</a>`;
} else {
  // showing — Calendly's "calendar invitation" workaround replaced with a
  // normal confirmation email; Cal.com already syncs the real calendar
  // invite on booking. See file header / build summary.
  subject = `${b.attendeeName} and ${b.hostName}`;
  message = `Event Name: ${eventName}<br>`
    + (b.description ? `${b.description}<br>` : '')
    + `<br>HOW TO APPLY: If you want to move forward after the showing you will get a follow up email with a link to apply.<br><br>`
    + `Thanks for this opportunity to work with you.`;
}

return [{ json: { ...b, shouldSend: finalSend, to: b.attendeeEmail, subject, message } }];

