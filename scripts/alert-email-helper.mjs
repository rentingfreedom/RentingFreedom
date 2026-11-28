/**
 * ALERT_EMAIL_MARKER — the shared core of every staff-alert EMAIL build node.
 *
 * Imported by scripts/n8n-create-error-workflow.mjs (the alarm) and
 * scripts/n8n-add-alert-emails.mjs (the other four alert sources). n8n Code
 * nodes cannot import, so this string is prepended VERBATIM to each email build
 * node, and alert-email-verify.mjs asserts every deployed copy is byte-identical
 * to it. Change it here and re-run both builders.
 *
 * What it guarantees for the triage task that reads these emails
 * (docs/n8n-workflows.md, "Alert emails"):
 *   · subject  `[RF-ALERT] <type> <key>[ - <summary>]` — type and key are the
 *     machine key, one email per alert, so a label can be applied per finding;
 *   · a plain-text body: human lines first, then the SMS text (if one was sent),
 *     then one JSON block between `---RF-ALERT-JSON---` and `---END-RF-ALERT-JSON---` (no spaces, so Gmail's wrap cannot split them), schema
 *     `rf-alert/1`, carrying the same facts as data rather than prose;
 *   · the alerting execution's own id and URL, so triage can open it.
 *
 * The address is HARDCODED. The alarm reads no Google Sheet by design (a
 * Settings read would fail it in exactly a quota outage), and one constant
 * everywhere beats four Settings reads plus one constant.
 */
export const ALERT_EMAIL_TO = "andrew@compoundconsulting.ai";

export const GMAIL_CRED = { gmailOAuth2: { id: "8F2JkQuOKIKFO18Z", name: "Gmail account" } };

export const ALERT_EMAIL_HELPER_JS = `
// ── ALERT_EMAIL_MARKER helper (rf-alert/1) — byte-identical in every alert-email node ──
const RF_ALERT_EMAIL_TO = '${ALERT_EMAIL_TO}';
const rfFmtET = (v) => {
  const d = new Date(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(d.getTime())) return String(v ?? '');
  return d.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short',
    day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
};
const rfClip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 3) + '...' : t; };
// Gmail HARD-WRAPS text/plain bodies at ~76 chars by turning a SPACE into CRLF
// (observed 2026-11-04 on the first sample). A wrap between JSON tokens is just
// whitespace; a wrap INSIDE a string value breaks JSON.parse. So every space
// inside a string literal is written as \\u0020 — valid JSON, decodes back to a
// space, and leaves the wrapper no break point inside any string.
const rfWrapSafeJson = (obj) => JSON.stringify(obj, null, 2)
  .replace(/"(?:[^"\\\\]|\\\\.)*"/g, (lit) => lit.replace(/ /g, '\\\\u0020'));
const rfAlertEmail = ({ type, key, summary, lines, smsText, smsRecipients, data }) => {
  const now = new Date();
  const wf = (typeof $workflow !== 'undefined' && $workflow) ? $workflow : {};
  const ex = (typeof $execution !== 'undefined' && $execution) ? $execution : {};
  const alertExecUrl = (wf.id && ex.id)
    ? 'https://automation.rentingfreedom.com/workflow/' + wf.id + '/executions/' + ex.id : '';
  const payload = {
    schema: 'rf-alert/1',
    type: String(type),
    key: String(key),
    sent_at: now.toISOString(),
    sent_at_et: rfFmtET(now),
    alert_workflow_id: String(wf.id ?? ''),
    alert_workflow_name: String(wf.name ?? ''),
    alert_execution_id: String(ex.id ?? ''),
    alert_execution_url: alertExecUrl,
    sms_text: smsText ? String(smsText) : null,
    sms_recipients: Array.isArray(smsRecipients) ? smsRecipients.map(String) : [],
    data: data ?? {},
  };
  const subject = rfClip(('[RF-ALERT] ' + type + ' ' + key + (summary ? ' - ' + summary : ''))
    .replace(/\\s+/g, ' ').trim(), 200);
  const body = [
    'RF ALERT: ' + type + '  (key: ' + key + ')',
    'Sent ' + payload.sent_at_et + '  |  alert execution: ' + (alertExecUrl || '(unknown)'),
    '',
    ...(Array.isArray(lines) ? lines.map((l) => String(l ?? '')) : []),
    '',
    smsText ? 'SMS sent to ' + payload.sms_recipients.length + ' recipient(s):\\n' + smsText
            : 'No SMS accompanies this email.',
    '',
    '---RF-ALERT-JSON---',
    rfWrapSafeJson(payload),
    '---END-RF-ALERT-JSON---',
  ].join('\\n');
  return { json: { to: RF_ALERT_EMAIL_TO, subject, message: body, alert_type: payload.type, alert_key: payload.key } };
};
// ── end ALERT_EMAIL_MARKER helper ──
`.trim();

/** The Gmail send node every alert-email branch ends in. Plain text, never HTML:
 *  the body carries a JSON block that HTML would collapse onto one line. */
export const gmailNode = ({ id, name, position }) => ({
  id,
  name,
  type: "n8n-nodes-base.gmail",
  typeVersion: 2.1,
  position,
  // A Gmail failure must never cost the SMS or abort the execution.
  onError: "continueRegularOutput",
  parameters: {
    resource: "message",
    operation: "send",
    sendTo: "={{ $json.to }}",
    subject: "={{ $json.subject }}",
    emailType: "text",
    message: "={{ $json.message }}",
    options: { appendAttribution: false },
  },
  credentials: GMAIL_CRED,
});

/** Wraps a node-specific body (which must `return [rfAlertEmail({...})]`) so a
 *  bug in the email path logs and sends nothing instead of throwing. */
export const wrapEmailBuild = (tag, bodyJs) => `
${ALERT_EMAIL_HELPER_JS}

try {
${bodyJs.trim()}
} catch (e) {
  console.log('[alert-email:${tag}] build failed, no email sent: ' + (e && e.message ? e.message : e));
  return [];
}
`.trim();
