# Scope — "Tenants Awaiting Showing" stage + "Application Received" tag

**Status: BUILT AND LIVE 2026-12-10** (see docs/n8n-workflows.md, "Tenants Awaiting Showing stage"). Tag renamed by the client to "Application Received". Original planning text below.

Everything marked *verified* was read live, read-only, on
2026-12-08 (FUB `GET /v1/stages`, `GET /v1/people?stage=…`, `GET /v1/identity`; n8n
`GET /workflows/<id>` for every active workflow; Settings via a read-only Sheets scope).

Client request (Justin, relayed by Andrew):

- **Part A.** New FUB stage `Tenants Awaiting Showing`. Booking a self-guided tour moves
  the lead into it; after the tour (by the booking's time) automation moves them to the
  "last stage".
- **Part B.** A full Zillow rental application gets a FUB tag (working name
  `Application Received`). Initial stage unchanged; they follow the same moves and keep the
  tag, and the tag stops the post-visit "please apply" messages.

---

## 1. Findings

### 1.1 The stages as they are today (verified)

| FUB stage (id) | People | Role here |
|---|---|---|
| `Tenant Inquiry Lead (Do Not Contact)` (34) | 33 | gated; the only stage in `postvisit_followup_stages` |
| `Potential Tenant with Applications` (43) | 10 | gated; **= `rental_application_stage`** |
| `Tenant Still Looking For Rental` | 0 | old name of 43, no longer exists in FUB; still listed in `allowed_stages` and the 4 hardcoded lists |
| `Potential Tenant Holding Stage` (77) | 4 | not gated; dashboard treats it as "progressed" (`src/lib/fub/client.ts:92`) |
| `Cold Rental Lead 1 month Hold` (45) | — | trash-family; Nicole's rejection destination |
| `Tenants Awaiting Showing` (78) | 1 | **created by the client 2026-12-08** (exact name, singular "Showing"). Not yet on any list, see 1.3 |

**The "last stage" is `Potential Tenant with Applications`** (verified: it is the
non-inquiry gated stage, the post-visit gate's comment says "once they apply, Nicole moves
them to `Potential Tenant with Applications`", and it is the only forward tenant stage in
`allowed_stages`). It is *not* `Potential Tenant Holding Stage`, which no automation
references — **confirm with Justin** (Q1) because of the naming problem in 1.3.

Live Settings (verified):

```
allowed_stages            = Tenant Inquiry Lead (Do Not Contact),Potential Tenant with Applications,Tenant Still Looking For Rental
postvisit_followup_stages = Tenant Inquiry Lead (Do Not Contact)
rental_application_stage  = Potential Tenant with Applications
```

**Correction to the request's premise:** Zillow applicants do **not** start in the
inquiry stage. `Parse & Resolve Application` (`X1lih7X05rpnTPmb`) uses
`settings.rental_application_stage`, which since 2026-10-27 is
`Potential Tenant with Applications`. So today an applicant starts in the *last* stage,
and under this design would go Applications → Awaiting Showings → Applications.

### 1.2 Every place a stage NAME matters (verified by scanning all active workflows)

**Read from Settings (a cell edit fixes them):**

| Key | Readers |
|---|---|
| `allowed_stages` | Identity Gate `Check Guards`; Inquiry flow `Resolve Inquiry`; Sweep `Check & Build Message`; Identity Reminders; Identity Restart; Cal Booking Reminders (nudges); No Response Follow-Up (4 Resolve nodes); Cal Cron Poll **pre-visit** gate (`Find Due Notifications`); Zillow `Build Person Payload` / `Build Review Task` (Nicole assignment + task); Immediate Sends routing nodes; dashboard `categorise()`, funnel, in-flight, manual-booking options, release-stranded |
| `postvisit_followup_stages` | Cal Cron Poll **post-visit** gate only |
| `rental_application_stage` | Zillow `Parse & Resolve Application` |

**Hardcoded (need a workflow patch — the rename lesson):** all in Identity Gate
`L13GUyrWbjSJwn8p`, the same four `STAGE_RENAME_APPLICATIONS_MARKER` touched:
`Trash Transition Watcher` (`WATCH_SCOPE_STAGES`), `In Gated Scope?`, `Retry Decision`,
`Build Sheets-Unavailable Alert` (`GATED_STAGES`). Other hardcoded names are only the
trash-family list (`cold rental lead 1 month hold`, unaffected) and comments.

**Dashboard src:** no tenant stage name is hardcoded except `TRASH_STAGES`,
`PROGRESSED_STAGES` (`src/lib/fub/client.ts:80,92`) and `COLD_STAGE`
(`stop-outreach-dialog.tsx:108`). Everything else reads `allowed_stages` live.

### 1.3 What breaks if `Tenants Awaiting Showing` is NOT on those lists first

The move happens **at booking time**, i.e. *before* every pre-visit message. If the stage
is not in `allowed_stages`:

- **Cal Cron Poll pre-visit gate** stamps 24h / 2h / reconfirm reminders
  `skipped_stage_gate` — permanently (sentinel is in the resolved allowlist). Every
  booked showing would lose its reminders. **This is the headline risk.**
- Sweep / inquiry flow: a booked lead who inquires on a second property gets
  `skipped_stage_gate` (recoverable only for 7 days).
- Identity Restart / nudges / reminders refuse `stage_not_allowed`.
- Dashboard shows them as "other" (out of scope) instead of active.

If it is not in the **hardcoded** lists:

- **Watcher bug, silent:** a lead moved from Awaiting Showings to Cold has
  `cachedInScope = false`, so `enteringTrashFamily` is false and **`customTrashDate` is
  never stamped**. The dateless-tag synthesis in `Check Guards` papers over some of this,
  but tag-expiry cleanup and the reapply-reroute depend on the real date.
- `In Gated Scope?` short-circuits them out of the gate (harmless for sends, but it also
  skips reapply-reroute).
- Sheets-unavailable retry/alert would decline them.

Access Code Dispatch is **stage-ungated by decision** and A-2 rejection only reads trash
tags/stages, so the door code itself is not at risk.

### 1.4 The conflict with `POSTVISIT_STAGE_GATE_MARKER` (must be resolved before Part A ships)

Today post-visit showing follow-ups (day 1/2/3 "still interested? apply here") send only
if the lead is in `postvisit_followup_stages` = **Inquiry stage only**, judged **when each
step is due** (`Check Stage Verdict`, Cal Cron Poll). The current meaning of
`Potential Tenant with Applications` is "Nicole moved them because they applied".

If automation moves *everyone* to `Potential Tenant with Applications` right after the
tour, then at day 1 every lead is in that stage and **every post-visit follow-up is
skipped — not just Zillow applicants'.** And the stage name stops meaning "applied",
because the system put non-applicants there.

The request's own logic resolves it: *the tag*, not the stage, is what should say
"applied". So the post-visit gate changes from a stage test to a stage **+ tag** test
(section 2.4). Whether non-Zillow applicants also need a way to stop the bumps is Q3.

### 1.5 Where the hooks go (verified wiring)

- **Booked:** Cal Immediate Sends `5LwTZS4dw5qmInL2` is the right host, not the Booking
  Handler. It already: dedups the `booking_uid` (`Already Recorded?`), classifies by event
  type id including the Cal.diy ids (consult 35 / walk-through 6 alongside the hosted
  ids, `9aedd76`), carries `fub_person_id` from link metadata
  (`CAL_BOOKINGS_PERSON_ID_MARKER`), and fans out off `Read Settings (Immediate)`. During
  the Cal.diy overlap both systems post to the same endpoint, and the dedup keys on
  `booking_uid`, so one move per booking. The Booking Handler only exists to make the
  Showings row/door code — keep it out of this.
- **Reschedule:** Immediate Sends `Parse Reschedule` path. Stage needs no change (still
  awaiting); the post-tour mover reads the *updated* `end_time` from the row, so it self-
  corrects.
- **Cancel:** Immediate Sends `Read Settings (Cancel)` fan-out, beside
  `Classify Lead Cancellation` (which already distinguishes lead vs staff via
  `cancelled_by`).
- **After the tour:** a **new standalone workflow** (hourly), not a branch on the Cal Cron
  Poll. Same reasoning as the Missed Access Code Sweep: it can ship inactive, it doesn't
  edit the workflow that sends every reminder, and it reads Cal Bookings + Showings once
  (`executeOnce`, ~2 Sheets requests/tick).
- **Tag (Part B):** Zillow `X1lih7X05rpnTPmb`. New-person branch: add `tags` to the
  `Build Person Payload` POST body — zero extra calls, and an API-created person fires
  `peopleCreated` only (verified 2026-08-08), so no Identity Gate execution. Existing-match
  branch: one PUT with the tag merged (see 2.5).

### 1.6 Side effects of writing stages/tags

- **Every stage PUT and every tag PUT fires `peopleUpdated` → one Identity Gate
  execution** (~1.3 Sheets requests; verified figure in n8n-workflows.md). Custom-field-
  only writes don't. At ~4 leads/day that is ~8–10 extra gate runs/day — negligible, but
  pace any backfill (the 593-person lesson: ~1 write / 9s).
- The watcher refreshes `customTrashGateLastStage` on each of those runs (custom-field-
  only write, webhook-silent). Fine once the stage is in `WATCH_SCOPE_STAGES`.
- Moving a lead back into the Inquiry stage (cancel path) makes the watcher's
  **new-inquiry-lead alert** fire if they have no phone (cache shows a different stage).
  Rare (bookers have phones), but it is a false "new lead" text — handled in 2.3.
- FUB `PUT /people/{id}` with `tags` **replaces the array**. Either read-merge-write
  (pattern already in `FUB - Remove Expired Tags`) or FUB's `mergeTags=true` query
  parameter — **unverified here; prove on test contact 2652 before relying on it.**

---

## 2. Recommended design

### 2.1 Names

- Stage: **`Tenants Awaiting Showing`** as requested (Justin creates it in FUB).
- Tag: **`Application Received`**. Reads naturally in FUB's tag list, matches the house
  style of `Denied Credit` / `No Response Trash`, and is unambiguous about source. If
  Justin wants a generic "applied" signal for DoorLoop/direct applicants too (Q3), add a
  second, manually applied tag `Application Received` and have the gate honour either —
  do **not** overload the Zillow one.

### 2.2 Booked → `Tenants Awaiting Showing` (Immediate Sends, BOOKING_CREATED)

New parallel branch off `Read Settings (Immediate)` (terminal, `onError:
continueRegularOutput`, nothing inserted in front of anything — gotcha 19):

`Build Stage Move (Booked)` → `FUB - Get Person (Booked)` → `Decide Booked Move` →
`Move Needed?` → `FUB - Update Stage (Booked)` → `FUB - Note (Booked)`

Moves **only if all hold**, else logs and does nothing:

1. `event_category === 'showing'` (consults/walkthroughs are owner leads — never move).
2. `fub_person_id` is digits (bare links carry none — no phone/name matching, gotcha
   17/23; these stay manual and are listed for Nicole, see 2.6).
3. Returned person id equals the requested id (gotcha 17).
4. No trash tag (any of the three) and current stage ∈ `booked_move_from_stages`
   (new Settings key, default: Inquiry + Applications + old name). **Never** move from
   Cold/Trash/any progressed or non-tenant stage — that's Nicole's call.
5. Not a test booking (`is_test`).

Records `pre_booking_stage` on the Cal Bookings row (new column; grid is 67 wide and
must be widened with `appendDimension` first, as before) so cancel can restore it.

### 2.3 Cancel / reschedule

- **Reschedule:** no stage change.
- **Lead cancels** (existing `LEAD_CANCEL_MARKER` path already suppresses outreach and
  tasks Nicole): recommended — **leave them in Awaiting Showings**; Nicole's "Cancelled
  showing, give call" task is the human follow-up and she moves them. Moving them back
  automatically would also trip the new-lead alert and fight her.
- **Staff cancel** (rejection / leased / dashboard): no stage change; those flows already
  own the outcome (rejection → Nicole moves to Cold).
- Alternative if Justin wants FUB to be accurate without Nicole: on any cancel, if the
  lead is still in Awaiting Showings and has **no other future scheduled showing**,
  restore `pre_booking_stage`. (Q4.)

### 2.4 After the tour → last stage (new hourly workflow, created INACTIVE)

`Hourly` → `Read Settings` → `Read Cal Bookings` (executeOnce) → `Read Showings`
(executeOnce) → `Find Toured Leads` → loop: `FUB - Get Person` → `Decide Toured Move` →
PUT stage → FUB note.

Candidate = showing booking, `status` not cancelled, `end_time + toured_move_delay_hours`
(default 1) has passed, `fub_person_id` digits, not test, not already stamped
(`toured_stage_moved_at`, new column — the row is the idempotency record), **and the
person has no other future scheduled showing** (a lead with two tours moves after the
last one).

Moves only if the live stage is still exactly `Tenants Awaiting Showing` and no trash
tag. If Nicole already moved them anywhere else, stamp `skipped_manual_stage` and leave
them.

**Code-delivery guard:** if the Showings row is not `code_sent` (no row, `scheduled`,
`blocked_*`), the tour almost certainly didn't happen. Don't move; stamp
`skipped_no_code`. Same reasoning as `SHOWING_CODE_GATE_MARKER` (Rita Lewis).

**Post-visit gate change (same release, BEFORE activation):** `Find Due Notifications` /
`Check Stage Verdict` change the post-visit rule from "stage ∈
`postvisit_followup_stages`" to:

> send iff stage ∈ `postvisit_followup_stages` **and** the person carries none of
> `postvisit_suppress_tags` (new key, default `Application Received`).

…and `postvisit_followup_stages` becomes `Tenant Inquiry Lead (Do Not Contact)`,
`Tenants Awaiting Showing`, `Potential Tenant with Applications`. The stage half keeps
Cold/trash/progressed out; the tag half carries "already applied". `Check Stage Verdict`
already holds the FUB person (`$json`), so the tag check costs no extra call. The empty-
list-means-off semantics are kept for both keys.

> Order matters: if the mover activates before the gate change, the first day-1 bump
> after it is skipped for everyone and stamped permanently.

### 2.5 Part B — tag on Zillow applications

- **New person:** `Build Person Payload` adds `tags: ['Application Received']` (from a
  `zillow_application_tag` Settings key; empty = off). No extra call, no webhook.
- **Existing match:** extend the existing gated PUT (`FUB - Assign Person`) into a single
  PUT carrying `assignedUserId` (when needed) **and** the merged tag array
  (`existing.tags` from `FUB - Search Existing Person` + the new tag, deduped
  case-insensitively). One write, one `peopleUpdated`. Skip if already tagged.
- **Trashed existing person:** never reaches a note node today → no tag. Correct.
- **Gated-out existing person** (e.g. Omisha Burns in `C - Cold 6+ Months`): still tag —
  the tag is a fact about the application, not a contact decision. (Q5 if Justin
  disagrees.)
- Stage is untouched (stays `rental_application_stage`). The tag survives the stage moves
  because nothing writes `tags` there.
- Backfill: optional one-off to tag past applicants from the `Rental Applications` tab
  (person_id present, `existing_person_match` either way), paced at 1 write / 9 s. Only
  matters for leads with a future showing (Q6).

### 2.6 Visibility

- Bare-link bookings (no `fub_person_id`) can't be moved. Add them to the Missed Code
  sweep's existing email/SMS? No — noise. Recommended: show them on `/outreach` as
  "booked, not linked to FUB" so Nicole moves them by hand.
- Dashboard: `categorise()` needs no code change once `allowed_stages` lists the stage.
  The funnel could add "Awaiting showing" as a stage count later (separate ask).

---

## 3. Message matrix (proposed)

Showing-related lead messages; staff alerts, door codes and cancellations are unchanged
and not gated by any of this.

| Stage / tag | ID verify + reminders | Cal link / nudges | Pre-visit reminders | Door code | Post-visit "apply" bumps |
|---|---|---|---|---|---|
| Inquiry, no tag | yes | yes | yes | yes | **yes** |
| Inquiry, `Application Received` | yes | yes | yes | yes | **no** |
| Awaiting Showings, no tag | yes¹ | yes¹ | **yes (needs allowed_stages)** | yes | yes (if still there at day N) |
| Awaiting Showings, tag | yes¹ | yes¹ | yes | yes | **no** |
| Applications (auto-moved after tour), no tag | yes | yes | yes | yes | **yes** — today: **no** (see Q2) |
| Applications, tag | yes | yes | yes | yes | **no** |
| Cold / trash / trash tag | no | no | no | rejected → no (A-2) | no |
| Holding / Awaiting Move In / other | no | no | no | yes (ungated) | no |

¹ Normally already done — they booked — but a second inquiry or a restart must still work.

---

## 4. Rollout order (accept first, change FUB second)

1. **Settings, additive:** add `Tenants Awaiting Showing` to `allowed_stages`. Inert
   (nobody is in it). Add new keys: `booked_move_from_stages`, `toured_move_delay_hours`,
   `postvisit_suppress_tags`, `zillow_application_tag` (empty), `stage_moves_enabled`
   (`false`).
2. **Identity Gate hardcoded lists** — patch the 4 nodes to accept the new name
   (`STAGE_RENAME_APPLICATIONS_MARKER` script pattern). Re-run
   `trash-tag-gate-verify`, `sheets-retry-verify`, `new-inquiry-lead-alert-verify`.
3. **Post-visit gate → stage + tag**, and widen `postvisit_followup_stages`. Behaviour
   today is unchanged (nobody has the tag; nobody is auto-moved). Update
   `showing-code-gate-verify` / `no-phone-skip-verify` stubs.
4. ~~Justin creates the stage~~ — **done 2026-12-08** (id 78), *before* steps 1–3, so the
   order is already inverted for anyone moved into it by hand (1 person on 2026-12-09).
   The tag needs no setup: FUB tags are free text and exist once applied (the estate
   already writes `cal-link-ready` this way). Step 5 creates it.
5. **Part B:** set `zillow_application_tag = Application Received`. Next application is the
   live test. Optional paced backfill.
6. **Part A booked branch** (gated by `stage_moves_enabled`), new Cal Bookings columns
   (widen grid first). Live test on test contact 2652 with a throwaway booking.
7. **Post-tour mover**, created inactive → read-only preview of who it would move → flip
   `stage_moves_enabled` → activate → attach error workflow
   (`n8n-attach-error-workflow.mjs --only <id> --apply`, the 2026-09-15 lesson).
8. Later: drop `Tenant Still Looking For Rental` from all lists.

Reverse order to roll back; each step has its own `BEFORE-` backup.

---

## 5. Decisions (Andrew, 2026-12-09) and what is still open

| # | Decision |
|---|---|
| 1 | Keep `Potential Tenant with Applications` as the post-tour stage, name unchanged for now |
| 2 | Yes — toured leads who have NOT applied still get the day 1/2/3 "apply" follow-ups; only the tag stops them |
| 3 | **Open, later.** 95%+ of leads come via Zillow, so the Zillow tag covers nearly everyone |
| 4 | On a lead's own cancel, leave them in `Tenants Awaiting Showing`; Nicole's existing task handles it |
| 5 | Yes — tag a Zillow applicant even if Cold / non-tenant stage (tag only, no move, no message) |
| 6 | Yes — backfill. `Rental Applications` starts 2026-07-28 (when the Gmail flow went live): 176 rows, 122 distinct FUB people. Applications before 07-28 were never recorded; reaching them would mean searching the Gmail inbox — not planned unless asked. Paced at 1 write / 9 s ≈ 20 min |
| 7 | 1 hour after the booked end time. **Open:** ask Justin if/how he confirms a showing actually happened (today the only signal is the door code being sent) |

The original questions, kept for the record:

1. **"Last stage" = `Potential Tenant with Applications`?** It's the only forward tenant
   stage automation knows. But if every toured lead lands there, the name stops meaning
   "applied". Would you rather have a stage like `Tenant Toured – Awaiting Application`
   and keep "with Applications" for people who actually applied?
2. **After a tour, should leads who have NOT applied still get the day 1/2/3 "still
   interested? apply here" messages?** We assume yes, and only the `Application Received`
   tag stops them. (If no, the follow-ups effectively end for everyone.)
3. **People who apply another way (DoorLoop link, in person)** — should Nicole add a tag
   (e.g. `Application Received`) to stop the bumps for them too, or keep doing what she
   does today?
4. **When a lead cancels their tour**, leave them in Awaiting Showings for Nicole to
   handle (recommended — she already gets a "Cancelled showing, give call" task), or move
   them back to where they were?
5. **Tag a Zillow applicant who is already Cold / in a non-tenant stage?** We'd tag (it's a
   fact) but not move or message them.
6. **Tag past Zillow applicants** retroactively, or only from now on?
7. **How soon after the tour** should the move happen — 1 hour after the booked end
   time?

---

## 6. Risks

| Risk | Mitigation |
|---|---|
| New stage not on `allowed_stages` → every pre-visit reminder permanently skipped | rollout step 1 before step 4; verifier asserts the key contains the stage |
| Watcher stops stamping `customTrashDate` for leads leaving Awaiting Showings | step 2; `trash-tag-gate-verify` case for Awaiting Showings → Cold |
| Mover runs before the post-visit gate change → bumps lost for everyone | step 3 before step 7; builder refuses unless the gate marker is present |
| Automation overwrites a stage Nicole set | move only from explicit source stages, re-read live at write time, never touch trash/cold/progressed |
| Tag PUT wipes other tags | merge with the live array; prove `mergeTags` on 2652 or read-merge-write |
| Bare-link bookings never move | out of scope for automation; surfaced on `/outreach` |
| Tour that didn't happen (no code) moved to "applications" | `code_sent` guard, `skipped_no_code` stamp |
| Double-booked lead moved after first tour | "no other future scheduled showing" check |
| Extra `peopleUpdated` load | ~10/day; pace any backfill |
| Cal.diy overlap double webhook | `Already Recorded?` dedup on `booking_uid` already upstream |

---

## 7. Verification plan

- Offline verifiers for each new node (house pattern: `--emit-js`, synthetic fixtures,
  graph assertions, mutation suite): consult/walkthrough never moved; bare link never
  moved; Cold/trash never moved; Nicole-moved lead skipped; double booking waits;
  no-code skipped; tag merge preserves tags; post-visit gate: tag suppresses, stage
  still gates, empty lists = off.
- Re-run existing: `trash-tag-gate-verify`, `stage-gate-verify`, `sheets-retry-verify`,
  `new-inquiry-lead-alert-verify`, `showing-code-gate-verify`, `no-phone-skip-verify`,
  `outreach-suppression-verify`, `zillow-flow-verify`, `application-review-task-verify`,
  `application-alert-cc-verify`, `fub-status-verify`, `launch-audit` (gate baseline),
  `sheets-fanout-audit`.
- Live: test contact 2652 — throwaway Cal.diy booking → stage moves, note written; wait
  past end time → moves to last stage; Zillow flow observed on the next real application.
- Post-activation watch: first real booking (stage + 24h reminder still sends), first
  day-1 bump after a tour (sends for untagged, `skipped_stage_gate` for tagged).

---

## 8. Estimate

| Piece | Effort |
|---|---|
| Settings keys + Identity Gate hardcoded lists + verifier updates | 0.5 day |
| Post-visit gate stage+tag change + verifiers/mutations | 0.5 day |
| Part B tag (both branches) + verifier updates | 0.5 day |
| Booked branch + Cal Bookings columns | 0.75 day |
| Post-tour mover workflow + preview + verifier | 1 day |
| Live tests, docs, n8n-workflows.md section | 0.5 day |
| Backfill script (tag past applicants) | 0.25 day |
| **Total** | **~4 days** |

---

## 9. Dashboard alternative (mockup)

Justin prefers FUB because conversations live there. The mockup shows what a dashboard
"Lead Pipeline" view would add on top (stage columns, conversion, time-in-stage, notes
written back to FUB, one-click open in FUB). It uses fake data. Note: FUB person links
would be `https://sweettearealty.followupboss.com/2/people/view/<id>` — the account's
FUB domain is `sweettearealty` (from `GET /v1/identity`), not `rentingfreedom`;
**unverified in a browser**. The two are not exclusive: the dashboard could read the FUB
stages this scope creates.

### 9.1 Follow-ups from 2026-12-09

- **Click-to-call through FUB's number: not possible directly.** FUB's API can *log* a
  call (`POST /calls`) but cannot place one; FUB's own dialer runs only inside FUB (web
  and mobile app). Options: (a) **"Call in FUB"** button opening the person's FUB page,
  where FUB's call button is one click and the call is recorded on the FUB number
  (recommended); (b) a `tel:` link that dials from the user's phone (their own number,
  shows on the lead's caller ID) plus an automatic `POST /calls` log. Not verified
  whether FUB supports a deep link that starts a call — check with FUB support.
- **Merge with `/funnel`**, not a new page. `/funnel` already has the funnel, trend chart,
  ID on/off comparison, source/property breakdowns and the "Waiting on verification"
  list. The pipeline board + drawer would replace that waiting list and become the top of
  the page; the analytics panels stay below.
