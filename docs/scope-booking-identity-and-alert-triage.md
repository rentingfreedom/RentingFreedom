# Scope — booking identity and alert triage (2026-11-04)

Three pieces, prompted by the Erica LaMarche alerts on 2026-11-04 (two showings,
"NO PHONE", then "MISSED"). **Nothing here is built.** Investigation was all
read-only.

| Part | What | Where it changes |
|---|---|---|
| 1 | Require a phone number on every self-guided showing booking form | cal.com event types (script) + provisioning workflow `TGGhSkTSZGYPrZo9` |
| 2 | A proper "send booking link" path for Nicole | dashboard (mostly already built — see findings) |
| 3 | Staff alerts also go to email, and Claude checks that inbox and pings Andrew only for real system faults | n8n alert nodes + a scheduled Claude task |

---

## Background — why bookings arrive with no identity

A booking only carries the lead's FUB id and phone if they came through the
**enriched** link (`?metadata[fub_person_id]=…&metadata[phone]=…`), which only
the system sends. The per-property booking form has **no phone field**, so a
plain `cal.com/rentingfreedom/<slug>` link produces a Showings row with no
`person_id` and no `person_phone`. The dispatcher then skips the row
(`DISPATCH_SKIP_PHONELESS_MARKER`) and the sweep alerts `no_phone`, later
`no_code_sent`.

**Measured 2026-11-04:** 65 real showing bookings since 2026-09-01; **10 had no
`fub_person_id`.**

| Source | Leads | Evidence |
|---|---|---|
| Nicole sent the plain link by hand (likely) | Justin Sample, Hannah Rosier, Nicola Boyd, Erica LaMarche ×2 | Nicole sent an outbound FUB text 1–31 min before each booking (bodies are hidden, so this is inferred) |
| Nicole by hand (recorded 10/09) | Jeff Ramsden | `docs/n8n-workflows.md`, `NO_PHONE_ALERT_MARKER` |
| Old nudge-link bug (fixed 2026-09-20, `NUDGE_CAL_LINK_METADATA_MARKER`) | Nardiaa Rivers, Kylief Dixon | Their nudges carried the bare link; Kylief booked from an old one on 10/07 |
| Unknown | Simeon Hallman, Garrett Kaplan | No staff text in the 6h before. Garrett booked at 13:33Z, **before** the system sent his enriched link at 14:52Z |

The common thread for the hand-sent ones: the system had not sent them a link
yet, mostly because they had not verified ID (Erica, Hannah, Nicola) or had no
`Inquiries` row at all (Jeff). Nicole's only fast tool was pasting the bare link.

---

## Part 1 — required phone on the booking form

### What already works (verified by reading the deployed code)

- **Booking Handler** (`gR6FWXMcc08ps8LT`, `Parse Created Booking`) already reads
  `booking.responses.attendeePhoneNumber.value` (then `responses.phone.value`)
  when there is no `metadata.phone`. `Build Showing Row` puts it in
  `person_phone`, and Access Dispatch texts `person_phone`. **So the door code
  works with no n8n code change**, as long as the field's slug is
  `attendeePhoneNumber`.
- Metadata still wins over the form: an enriched-link booking keeps the
  verified phone even if the lead types a different one.

### What has to change

1. **Every per-property showing event type gets a required phone field.** ~79
   event types (one per Properties row with a `cal_event_type_id`; the two
   generic ids `6483828` consult and `6483829` walkthrough are out of scope).
   Script: `scripts/cal-require-phone-field.mjs [--apply] [--revert --apply] [--only <id>]`,
   backup `n8n/BEFORE-cal-require-phone/` (each event type's full
   `bookingFields` before the change).
   - **`bookingFields` is replaced wholesale on PATCH** (same shape as FUB's tag
     array). The script must read each event type, append the phone field, and
     PATCH the merged list — never send a phone-only list.
   - Idempotent: skip an event type that already has a required
     `attendeePhoneNumber`.
   - Paced, like every bulk write here.
2. **The provisioning workflow must be patched in the same change.**
   `Build Cal.com Body` in `TGGhSkTSZGYPrZo9` hardcodes
   `bookingFields: [{ type: 'name', … }]` and **PATCHes existing event types**
   with it. Without this fix, any re-provision silently wipes the phone
   requirement, and every new property is created without one.
3. **Prefill for enriched links (nice-to-have).** Adding the phone as a
   prefill query param to the enriched link would save verified leads retyping
   it. Two senders build that link (`Check & Build Message` and `Build Nudge`);
   they must stay byte-identical (existing rule). Optional, can follow later.

### What happens when the typed phone matches nobody in FUB

| Thing | Behaviour |
|---|---|
| Door code | **Sent** to the typed number |
| Pre-visit reminders (Cron Poll) | Sent. Pre-visit stage gate sends when there is no person id (client decision 2026-10-27) |
| Post-visit follow-ups | Skipped (`no_person`) |
| FUB "code sent" note | Fails quietly; nothing to attach to (same as today) |
| Rejected-lead auto-cancel (A-2) | Does not cover the booking; needs `fub_person_id` |
| Typed number belongs to a **different** FUB person | Booking links to that person (notes, gating). Code still goes to the typed number |

**Proposed addition (decision needed):** when a showing books with a phone that
matches no FUB person, text staff once ("unknown booker — <name>, <phone>,
<property>"). Then a fraudster or a typo is visible, and Nicole can merge or
create the FUB record.

### Must verify before applying (unverified today)

- **Exact v2 `bookingFields` shape for a required phone.** Prove it on a
  throwaway event type first, house practice (the A-2 cancel test, the Wait-node
  test).
- **That the reminder workflow sees it.** Immediate Sends `Parse Booking` reads
  `attendee.phoneNumber`, not `responses.attendeePhoneNumber`. Book the
  throwaway event type and check whether cal.com fills `attendee.phoneNumber`.
  If not, `Parse Booking` needs the same fallback as the Booking Handler (an
  n8n patch with its own script and backup).
- **`FUB - Search by Phone` with a non-matching number.** The node takes
  `people[0]` without checking it. Confirm FUB returns an empty list, not the
  list-endpoint fallback (gotcha 17). Regardless, `Build Showing Row` should
  assert the returned person's phone matches before using its id.
- **Bookings made through `createBooking()`** (dashboard 6e) already pass
  `attendee.phoneNumber`. Confirm cal.com doesn't reject them once the field is
  required.

### Risk

Low: additive on the form, and the n8n side already reads the field. The real
risk is the provisioning wipe (item 2), so both ship together.

---

## Part 2 — "send booking link" for Nicole

### Finding: most of this already exists and is deployed

| Dashboard action | Route | Role | What it does |
|---|---|---|---|
| **Mark verified** | `/api/outreach/mark-verified` | admin **and user** | Waives verification on the lead's Inquiries rows and releases the held link; the sweep sends the **enriched** link SMS + email and logs to FUB |
| **Send link now** | `/api/outreach/send-link` | admin only | Forces delivery of an undelivered row; **refuses unverified leads** |
| **Add property inquiry** | `/api/outreach/manual-inquiry` | admin only | Creates a real Inquiries row for a lead and pushes it like a FUB inquiry |
| Restart ID verification | `/api/outreach/restart-verification` | admin and user | Nicole used this for Erica at 12:53Z on 11/04, so this round is live |

So for Erica, Hannah and Nicola, **Mark verified would have sent the proper
link.** Jeff and Simeon had no Inquiries row, which needs Add property inquiry,
and that is admin-only.

### Gaps

1. **Honest labelling.** Nicole sent Erica a link without her verifying ID.
   Using "Mark verified" for that records a false "verified by hand". Proposed:
   a sibling action, **"Send link without ID check"**, which uses the same
   mechanism (`verification_required = FALSE`) but writes a distinct audit
   reason (`manual_override`), so the funnel and the audit log can tell the two
   apart. Wording and who may press it: client decision.
2. **Role.** Add property inquiry and Send link now are admin-only. Nicole is
   the person sending links. Proposed: open both to `user`. Every trash, stage
   and suppression gate is still re-applied by n8n at send time.
3. **Finding the lead.** `/outreach` is built from leads already in a
   sequence. A lead with **no Inquiries row** (Jeff) may not appear there at
   all. Needs a "find lead by name / phone / FUB id" entry point that opens the
   Add property inquiry dialog. **Unverified — check on the live page.**
4. **Habit.** The tools only help if Nicole uses them instead of pasting the
   cal URL. Once Part 1 ships, a bare link stops being dangerous for the door
   code, but it still bypasses FUB linkage, reminders tied to the inquiry, and
   the ID policy.

### Conventions

Matches the repo: API route + `requireRole` + repository function (this repo
uses route handlers, not server actions). None of these routes may be added to
`SERVER_TO_SERVER_PATHS`. **Needs a client-triggered Vercel deploy**; no new env
vars.

---

## Part 3 — alerts to email, plus Claude triage

> **BUILT 2026-11-04** — all five sources email, triage task `rf-alert-triage` runs every
> 30 min (desktop, Sonnet). Decisions: all five alerts; local task; 30 min; log in
> gitignored `logs/alert-triage-log.md`; labels `RF/triaged`, `RF/system-fault` approved.
> See `docs/n8n-workflows.md`, "Alert emails + Claude triage". The proposal below is kept
> as written.

### 3a. Send staff alerts to `andrew@compoundconsulting.ai` too

Alert sources today (all SMS via Twilio):

| Alert | Workflow / node |
|---|---|
| Any failed execution (the alarm) | `zvwMJSOZBwqVM8Lo` `Build Failure Alert` |
| Missed / no-phone access code | `PKdaOsoHatbuRTfZ` `Find Missed Codes` |
| No lockbox on a booked property | `gR6FWXMcc08ps8LT` `Build Lockbox Alert` |
| Sheets unavailable after retries | `L13GUyrWbjSJwn8p` `Build Sheets-Unavailable Alert` |
| Cal reminder send failure | `3hGnl6mPnu2AMbZ1` `Send Failure Alert` |

Proposal: add a **parallel** Gmail node to each (never in front, gotcha 19),
`onError: continueRegularOutput`, using the existing n8n Gmail credential (the
account Cal.com emails already go out from; confirm which address that is).
The SMS stays exactly as-is.

> **The error workflow reads no Google Sheet, deliberately**, so the email
> address is hardcoded there, like its SMS recipients. Gmail is a different
> dependency from Sheets, so a Gmail outage can only cost the email, never the
> SMS.

**Subject line is the machine key.** e.g.
`[RF-ALERT] missed_code no_phone 9GLhkpTE5SdhbASQKXE3ih` /
`[RF-ALERT] execution_failure gR6FWXMcc08ps8LT exec 81234`, so the checker can
filter with one Gmail query and dedupe per finding.

**The body carries the detail the SMS can't.** Per alert type:

- **Execution failure:** workflow id and name, execution id and URL, failed
  node, error message, first stack lines, mode (trigger vs execution), and the
  throttle's suppressed count.
- **Missed code:** booking_uid, showing time (ET), property, invitee
  name/email/phone as booked, `fub_person_id` (or "none — booked via plain
  link"), Showings status, lock id, Cal Bookings `created_at`, and whether the
  booking came via the enriched link.
- **Lockbox / Sheets / send failure:** the identifiers already in the SMS,
  plus execution id.

A machine-readable JSON block at the bottom of each body makes triage reliable
rather than regex-on-prose.

### 3b. Claude checks the inbox and pings only for system faults

**Mailbox access is confirmed:** the Google Workspace connector in this setup
can read `andrew@compoundconsulting.ai`. (The other Gmail connector here is the
personal `merritt.andrewt@gmail.com` and is the wrong inbox.)

**Where it runs — decision needed:**

| Option | Diagnosis power | Availability |
|---|---|---|
| **A. Desktop scheduled task** (Claude app on this PC) | Full: repo, `.env.local`, n8n API, Sheets, FUB, the existing verifiers | Only while the app is open; a missed run fires on next launch |
| **B. Cloud routine** | Only what is in the email + connectors; no n8n/FUB secrets | Always on; push to phone |

Recommendation: **A**, because "is this our bug?" usually needs the execution
data and the sheet. The richer email (3a) is what would make B viable later.

**Triage rules (what counts as a system fault):**

| Class | Examples | Action |
|---|---|---|
| **System fault** | a crash Claude cannot explain as known, a new error message, a quota/fan-out regression, a verifier going red, a code sent to the wrong person | **Push notification** + short write-up |
| Data / operator | bare-link booking with no phone, missing lockbox, unmatched address, a known stage rename | Note it in the daily digest; no ping |
| External / transient | DNS/VPS outage, Populife or Twilio blip that later succeeded | Digest only, unless it is still failing |
| Already handled | e.g. Nicole texted the lead shortly before the showing, so the code was probably sent by hand | Digest only |

Mechanics: run every 30 min (decision), query
`subject:[RF-ALERT] -label:RF/triaged newer_than:2d`, investigate each with
**read-only** calls only (no PUTs, no restarts, no sends, per the VPS and
production rules), apply a Gmail label `RF/triaged` (plus `RF/system-fault`
where it applies), and write a one-line verdict per alert to a log file in the
repo (`docs/alert-triage-log.md`, or outside the repo; decision). Label writes
are the only mailbox change.

**The notification goes to Andrew only.** Nicole keeps her SMS; this adds no
customer-facing or staff-facing sends.

### What this does NOT do

- It never fixes anything automatically. It diagnoses and pings.
- It does not replace the SMS alarm. If the checker is off (app closed), the
  SMS is still the primary signal.

---

## Consolidated decisions needed

1. **Part 1:** alert staff when a booking's phone matches no FUB person? (yes/no)
2. **Part 2:** add "Send link without ID check" as a distinct action, and who
   may press it? Open Add property inquiry and Send link now to the `user` role?
3. **Part 3:** which alerts get emailed (all five, or a subset)? Desktop task or
   cloud routine? Check interval? Where the triage log lives?

## Build order

1. Part 1 throwaway-event-type test → event-type script + provisioning patch
   together (n8n + cal.com, no deploy needed).
2. Part 3a email nodes (n8n only).
3. Part 3b scheduled task (after 3a has produced a few real emails to tune on).
4. Part 2 dashboard changes (client deploy).
