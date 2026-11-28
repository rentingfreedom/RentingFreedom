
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

const d = $json;
const settings = {};
$('Read Settings (Cron)').all().forEach(i => { if (i.json.key) settings[i.json.key] = i.json.value; });

const fromNumber = settings.from_number ?? '';
const justinPhone = settings.cal_justin_phone ?? '';
const reviewLink = settings.cal_review_link ?? '';
const doorloopLink = settings.cal_doorloop_apply_link ?? '';
const welcomeLetter = settings.cal_welcome_letter_link ?? '';
const walkthroughUrl = settings.cal_property_walkthrough_url ?? '';
const reconfirmBase = settings.cal_reconfirm_base_url ?? '';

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

const eventName = eventNameFor(d.category, d.property_address);
const dateStr = fmtDate(d.start_time);
const timeStr = fmtTime(d.start_time);
const answer1 = d.property_address;
const reconfirmLink = reconfirmBase + '?token=' + encodeURIComponent(d.reconfirm_token || '');
const bookingManageLink = 'https://cal.com/booking/' + d.booking_uid;

let subject = '', message = '', to = '';

if (d.channel === 'email') {
  to = d.invitee_email;
  const qa = [d.description, d.notes].filter(Boolean).join('<br>');
  const locLine = d.location ? `Location: ${d.location}<br>` : '';

  switch (d.step_key) {
    case 'reminder_24h_email':
    case 'reminder_2h_email':
      subject = `Reminder: ${eventName} with ${d.host_name} at ${timeStr} on ${dateStr}`;
      if (d.category === 'consult') {
        message = `Hi ${d.invitee_name}, This is a friendly reminder that your ${eventName} with ${d.host_name} is at ${timeStr} on ${dateStr}. Review the Welcome Letter before your meeting. Click link below to access it. <a href="${welcomeLetter}">Property Owner Welcome Letter</a>`;
      } else {
        message = `Hi ${d.invitee_name}, This is a friendly reminder that your ${eventName} with ${d.host_name} is at ${timeStr} on ${dateStr}. ${locLine}${qa}`;
      }
      break;
    case 'nicole_2h':
      subject = `Reminder: ${eventName} with ${d.invitee_name} at ${timeStr} on ${dateStr}`;
      message = `Hi ${d.host_name}, This is a friendly reminder that your ${eventName} with ${d.invitee_name} is at ${timeStr} on ${dateStr}. Remember to Bring Lockbox to property! ${locLine}${qa}`;
      to = settings.cal_nicole_email ?? '';
      break;
    case 'reconfirm_email':
      subject = `Confirm that you'll be attending ${eventName} with ${d.host_name}`;
      message = `Hi ${d.invitee_first_name}, Please confirm that you will be attending ${eventName} on ${dateStr} at ${timeStr}.<br><br>`
        + `<a href="${reconfirmLink}">Confirm my attendance</a><br><br>`
        + `Need to cancel or reschedule instead? <a href="${bookingManageLink}">Manage your booking</a>.<br><br>`
        + `Warmly, ${d.host_name}`;
      break;
    case 'followup':
      if (d.category === 'showing') {
        subject = `${d.invitee_name} Thank you for your Time! Please leave your Feedback!`;
        message = `Hi ${d.invitee_name}, Thank you for attending ${eventName} at ${timeStr} on ${dateStr}. Here is a link to apply for the property <a href="${doorloopLink}">Apply Here</a>. You can also leave feedback on the property here. <a href="${reviewLink}">Leave Feedback Here</a>`;
      } else {
        subject = 'Thank you for your time!';
        if (d.category === 'consult') {
          message = `Hi ${d.invitee_name}, Thank you for attending ${eventName} at ${timeStr} on ${dateStr}. I hope I was able to answer all of your questions. Like I mentioned the next step would be to schedule a property walk through using the following link <a href="${walkthroughUrl}">Schedule Property Walkthrough</a>. If you have any additional questions please respond to this email. Here is a link to our review page. Please take a moment to rate how your experience was during our consultation today! <a href="${reviewLink}">Please Leave a Review</a>`;
        } else {
          message = `Hi ${d.invitee_name}, Thank you for attending ${eventName} at ${timeStr} on ${dateStr}.<br><br>Here is a link to our review page. <a href="${reviewLink}">Leave a Review</a> Please take a moment to rate how well we were able to help guide you through the decision making process of renting or selling your home.`;
        }
      }
      break;
    case 'followup_1day_email':
    case 'followup_2day_email':
      subject = `${d.invitee_first_name} are you still Interested in ${answer1}?`;
      message = `Hi ${d.invitee_name}, Thank you for attending ${eventName} at ${timeStr} on ${dateStr}. Here is a link to apply to ${answer1} <a href="${doorloopLink}">Apply Here</a>. You can also leave feedback on the property here. <a href="${reviewLink}">Leave Feedback Here</a>`;
      break;
    case 'followup_3day_email':
      if (d.category === 'showing') {
        subject = `${d.invitee_first_name} are you still Interested in ${answer1}?`;
        message = `Hi ${d.invitee_name}, Thank you for attending ${eventName} at ${timeStr} on ${dateStr}. Here is a link to apply to ${answer1} <a href="${doorloopLink}">Apply Here</a>. You can also leave feedback on the property here. <a href="${reviewLink}">Leave Feedback Here</a>`;
      } else {
        subject = 'Ready to Decide?';
        message = `Hi ${d.invitee_first_name}, I am following up to see if you had any more questions or would like to move forward with us managing your home. Disregard this if you already reached back out, thanks!<br><br>The next step would be to schedule a property walk through using the following link <a href="${walkthroughUrl}">Schedule Property Walkthrough</a>. If you have any additional questions please respond to this email.<br><br>Here is a link to our review page. Please take a moment to rate how your experience was during our consultation today! <a href="${reviewLink}">Please Leave a Review</a><br><br>Best,<br>${d.host_name}`;
      }
      break;
    case 'followup_7day_email':
      subject = 'Ready to Decide?';
      message = `Hi ${d.invitee_first_name}, I am following up to see if you had any more questions or would like to move forward with us managing your home. Disregard this if you already reached back out, thanks!<br><br>The next step would be to schedule a property walk through using the following link <a href="${walkthroughUrl}">Schedule Property Walkthrough</a>. If you have any additional questions please respond to this email.<br><br>Here is a link to our review page. Please take a moment to rate how your experience was during our consultation today! <a href="${reviewLink}">Please Leave a Review</a><br><br>Best,<br>${d.host_name}`;
      break;
    default:
      throw new Error('No email copy defined for step_key ' + d.step_key);
  }
} else {
  // sms
  switch (d.step_key) {
    case 'reminder_24h_sms':
    case 'reminder_2h_sms':
      to = d.invitee_phone;
      message = `Reminder: ${eventName} with ${d.host_name} at ${timeStr} on ${dateStr}`;
      break;
    case 'reconfirm_sms':
      to = d.invitee_phone;
      message = `Hi ${d.invitee_first_name}, Please confirm that you will be attending ${eventName} on ${dateStr} at ${timeStr} To Confirm: ${reconfirmLink}`;
      break;
    case 'host_sms_1h':
      to = justinPhone;
      message = `Hi ${d.host_name}, Just a reminder that your meeting with ${d.invitee_name} for ${eventName} is ${dateStr} at ${timeStr}. - Renting Freedom`;
      break;
    case 'followup_1day_sms':
    case 'followup_2day_sms':
    case 'followup_3day_sms':
      if (d.category === 'showing') {
        to = d.invitee_phone;
        message = `Hi ${d.invitee_first_name}, Are you still interested in ${answer1}? If so head over to www.rentingfreedom.com to apply. Thanks!`;
      } else {
        to = d.invitee_phone;
        message = `Hi ${d.invitee_first_name}, If you want to move forward with us managing your home here is a link to schedule your property walk through ${walkthroughUrl}`;
      }
      break;
    case 'followup_7day_sms':
      to = d.invitee_phone;
      message = `Hi ${d.invitee_first_name}, I am following up to see if you had any more questions or would like to move forward with us managing your home. Disregard this if you already reached back out, thanks!`;
      break;
    default:
      throw new Error('No SMS copy defined for step_key ' + d.step_key);
  }
}

const range = "'Cal Bookings'!" + d.sentColLetter + d.row_number + ":" + d.atColLetter + d.row_number;

// SMS_FOOTER_MARKER: INVITEE SMS ONLY, and the condition is two clauses for a
// reason. `host_sms_1h` goes to Justin and `nicole_2h` to Nicole — staff,
// who do monitor their phones — so keying on `channel` alone would text the
// host a do-not-reply notice about his own number. EMAIL is never footered:
// it has no number to reply to. `recipient` defaults to 'invitee' on every
// rule (NO_PHONE_SKIP_MARKER), so a new rule inherits the safe classification.
const footeredMessage = (d.channel === 'sms' && String(d.recipient ?? 'invitee') === 'invitee')
  ? withFooter(message)
  : message;

return [{ json: { ...d, subject, message: footeredMessage, to, from_number: fromNumber, range } }];

