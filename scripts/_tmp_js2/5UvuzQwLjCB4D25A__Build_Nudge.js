const d = $('Check Nudge Guards').first().json;

const render = (tpl, fallback) => String(tpl || fallback)
  .replace(/\{\{first_name\}\}/g, d.first_name || "there")
  .replace(/\{\{property_address\}\}/g, d.property_address || "")
  .replace(/\{\{cal_link\}\}/g, d.cal_link || "");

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