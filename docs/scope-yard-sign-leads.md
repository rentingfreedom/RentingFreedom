# Scope — Yard-sign leads (Amanda) — 2026-12-08

**Status: PLANNING ONLY. Nothing built, nothing changed in n8n, FUB, Settings or any sheet.**
Every live fact below was read on 2026-12-08 with GET-only calls (FUB API, n8n
executions API, Sheets read-only scope). "Verified" = read live this session;
"Assumed" = inferred, not proved.

## Build status — 2026-12-09 (branch `yard-sign-leads`, NOT deployed)

Built as designed after Justin's go-ahead (relayed 2026-12-09). Dashboard only:
**no n8n, Settings, sheet-schema or env-var change.** Marker `YARD_SIGN_MARKER`.

Deviations from the design, both deliberate:
- The waiting leads render as a **separate card above the table** ("Yard-sign leads
  waiting for a property"), not as blank-property rows inside it. The table, its
  filter pills and the pipeline chart are all derived from Inquiries rows, and these
  people have none; folding them in would break the Active + Suppressed + Abandoned
  = All partition.
- The dialog's "will this send an ID text or the link?" preview now also accounts for
  the verification switch being OFF (it used to say "verification text" regardless).

Verified (read-only, against live FUB and Sheets via the real code):
`fetchPeopleBySource` narrows and matches only yard-sign sources; a nonsense source
returns nobody; `getInFlight` returns `awaitingProperty`, excludes 3259 (already has
an Inquiries row) and lists **3262 E'masiah Goodwin** (created 2026-12-09 in `Lead`,
source `Yard SIgn`) — a real lead waiting right now; the property-filtered view omits
the list; the id/phone exclusion rule on synthetic rows; and a non-existent person is
refused before any write. `tsc` clean; ESLint shows only pre-existing errors.

**Not verified:** the write path (row + stage move + ID text) — it messages a real
person, so it runs for the first time after the client deploys. `next build` could
not complete on this VPS (load average 115 on 2 cores while three sessions built in
parallel), so the Vercel build is the first full build.

> **FUB's source value is `Yard SIgn` (capital I)** on both yard-sign people so far,
> so it is presumably the option name in FUB's picklist. Matching is
> case-insensitive, so it works as is; fixing the spelling in FUB is cosmetic.

## The request (Justin, relayed by Andrew)

1. Amanda creates the person by hand in FUB: name, phone, email, **source = "Yard Sign"**. No property.
2. The person appears on `/outreach` with a blank property.
3. A new Actions-menu item, "Add initial inquiry", lets her pick the property — vacant first, then the rest.
4. From there the normal pipeline runs: ID verification, cal link, booking nudges, pre-visit reminders, door code — exactly like a Zillow inquiry.

## Headline findings

1. **Step 3 and 4 are already ~90% built.** "Add property inquiry"
   (`createManualInquiry`, `src/lib/google/manual-inquiry-repository.ts`;
   `POST /api/outreach/manual-inquiry`; `add-property-inquiry-dialog.tsx`) was
   built 2026-09-30 and is in production use — **12 `source = manual` Inquiries rows,
   all `link_sent = TRUE`** (verified). It already writes a real Inquiries row, picks
   the property vacant-first with a separator, and hands off to the Identity Gate
   (unverified) or the sweep (verified/waived). The "Moving a re-engaged lead…
   Half 2: NOT built" note at the end of `docs/scope-outreach-control.md` is **stale**.
2. **Step 2 is the real gap.** `/outreach` is built by iterating **Inquiries rows**
   (`computeInFlight`, `src/lib/metrics/in-flight.ts:1021`). A person with no row
   does not exist to the page, so there is no row to hang the action on.
3. **Stage is the hidden trap.** Hand-created FUB people land in stage **`Lead`**
   (verified: the first Identity Gate execution for 3215, 3240 and 3245 all read
   `Lead`). `Lead` is not in `allowed_stages`, so an inquiry created while they sit
   there is recorded but **nothing is sent** — the Gate short-circuits out of scope
   and the sweep bails `stage_not_allowed`. Someone has to move them into
   `Tenant Inquiry Lead (Do Not Contact)`.
4. **The reverse is live right now:** a hand-created person moved into the tenant
   stage *with a phone* is sent a verification SMS by the Gate with **no Inquiries
   row** — the "verify into silence" route. **Necole Morgan (3245)** was created
   manually 12-05, moved to the tenant stage, and sent a verification SMS today
   (exec 119295, 15:38Z); she has **no Inquiries row** (verified). If she verifies
   today she gets nothing. Not a yard-sign lead, but exactly what yard-sign leads
   will do if Amanda sets the stage at creation and the property step lags. **Worth a
   look today, independent of this scope.**

## Current state — detail

### How `/outreach` is populated (verified, read in code)

`getInFlight()` (`src/lib/google/in-flight-repository.ts`) reads Inquiries,
Identity_Verifications, Cal Bookings, Properties, Showings, Outreach_Suppression,
Settings (30 s cache), plus one FUB `GET /people/:id` per distinct Inquiries
`person_id` (`fetchLeadStatuses`, concurrency 12) for stage/phone/name. One table
row per **Inquiries row**. No FUB-first source of people exists for this page.

Actions menu (`outreach-table.tsx:477-571`): Mark ID verified, Restart ID
verification (admin + user); Send link, Restart booking nudges, **Add property
inquiry** (admin only); Pause / Stop (admin + user).

### "Add property inquiry" — what it already does (verified, read in code)

- Picker: active properties with a `cal_link`, sorted **showable first** (vacant,
  or occupied with "Show anyway"), separator, then the rest. This is already the
  requested ordering.
- Refuses a duplicate (person, property).
- Lifts suppression on that property (`restartOutreach`, property-scoped) before sending.
- Appends: `source = manual`, `event_id = manual-<ms>-<personId>`,
  `match_status = matched`, `link_sent = false`, `cal_link` from Properties,
  `verification_required` blank (= required) or `FALSE` if staff previously waived.
- Delivery: verified/waived → POST sweep webhook with the person `uri`;
  otherwise POST the Identity Gate with `{event:"inquiryCreated", resourceIds, uri}`.
- Audit row `outreach.manual_inquiry_created`, cache invalidated.
- **Admin only.** Amanda's Clerk role is unknown (roles: admin / user / viewer).
- **Does not touch the FUB stage.**

Because it bypasses `JDsKrVRHf9TEVj7j` (`Resolve Inquiry`), the following
**do not run** for a manual row: `inquiry_flow_start_at`, the every-inquiry staff
alert (`INQUIRY_ALERT_MARKER`), the unmatched-address alert, and the inquiry-time
stage/trash stamping. All of those except the alerts are re-applied at send time by
the Gate and the sweep, so nothing unsafe is skipped.

### FUB facts (verified live, read-only)

| Question | Answer |
|---|---|
| Exact source string | No person has `Yard Sign`. One has **`Yard SIgn`** (capital I) — person **3259**, created today. |
| What is 3259? | **Not a hand-created lead**: `createdVia = Email Parsing`, a real Zillow inquiry event (2655, 7601 Lady St). Someone edited its source afterwards. It already has an Inquiries row (`skipped_stage_gate`) and got a verify SMS at 11:46Z. |
| `?source=` filter | Works and narrows (1 of 1918; a nonsense value returns 0). **Case-insensitive** (`Yard Sign` and `Yard SIgn` both return 3259) but otherwise exact — a typo like `Yardsign` would be missed. |
| Default stage for a hand-created person | `Lead` (3215, 3240, 3245 first seen in `Lead`; 3225 `PM Lead Onboarding`). |
| Does a hand-created person fire `peopleUpdated`? | **Usually, not always.** 3215, 3225, 3239, 3240 fired 8–16 s after creation (likely FUB's own assignment/automation touching the record, not creation itself). **3234 never fired.** Assumed: creation alone does not fire it. |
| FUB webhooks registered | `eventsCreated` (8) and `peopleUpdated` (7). **`peopleCreated`: none.** |
| Manual creations, last 100 people | 21 `Manually`, across `Lead`, `PM Lead Onboarding`, tenant and cold stages — owners and investors too, so "created manually" alone is not a tenant signal. Source is the only distinguisher. |

## Recommended design

**No n8n change. No new send path. Dashboard only.** Re-use `createManualInquiry`
end to end; add (A) a way for a yard-sign person to appear, and (B) the stage move.

### A. Getting the person onto `/outreach` — pull from FUB

In `getInFlight`, alongside the tab reads (and inside the same 30 s cache):

- `fetchPeopleBySource("Yard Sign")` — new read in `src/lib/fub/client.ts`, modelled
  on `fetchPeopleByStages` (paged list call, `fields=allFields`). **Assert it
  narrowed** (gotcha 23): every returned `source` must normalise to `yard sign`, or
  discard the result and log.
- Drop anyone who already has **any** Inquiries row (matched by `person_id` or
  phone last-10, the page's existing identity rule). Once they have a row they are
  an ordinary lead.
- Return them as a separate `awaitingProperty: FubPersonSummary[]` on the result,
  rendered as rows with a blank Property, every ladder cell empty, and only these
  actions: **Add initial inquiry**, Stop. No ladder computation, so `computeInFlight`
  is untouched.
- Cost: one FUB request (more only past 100 yard-sign people). No Sheets cost.

Not filtered by stage — a yard-sign person in `Lead` is precisely who must show up.
FUB list calls exclude Trash (gotcha 18), which is the right behaviour here.

### B. "Add initial inquiry" — the existing action plus the stage move

A variant of the existing dialog/route (same repository function, a `mode:
"initial"` flag), differing in three ways:

1. **Title and copy** — "Add initial inquiry", for a lead with no property yet; the
   existing item stays "Add property inquiry" for a lead moving to another house.
2. **`source = "yard_sign"`** on the Inquiries row (instead of `manual`), and
   `event_id = yard-sign-<ms>-<personId>`. This is what makes the funnel's
   `bySource` breakdown segment them for free (see Metrics).
3. **Moves the FUB stage** to `Tenant Inquiry Lead (Do Not Contact)` via the
   existing `applyDisposition({ personId, stage })` (one PUT, tags preserved) —
   but only if the person is currently in a non-gated, non-trash stage. If they are
   in a trash stage or carry a trash tag, **refuse** rather than resurrect them.

**Order matters, and there must be ONE trigger for the Gate:**

```
1. append the Inquiries row  (link_sent=false)
2. stage PUT → FUB fires peopleUpdated → Identity Gate   (unverified case: this IS the trigger)
3. verified / waived → POST sweep (as today)
   unverified + stage was already gated → POST Gate (as today)
   unverified + we just moved the stage → do NOT also POST the Gate
```

The row must exist before the Gate runs, so a verification resolves into a sweep
replay that finds it. Posting the Gate directly **and** moving the stage would start
two Gate executions seconds apart; `already_sent` / the pending guard only block once
the first has logged its row (~8 s in exec 119295/119296), so two near-simultaneous
ones can both send — gotcha 16. Relying on the stage webhook is consistent with the
docs (a stage-bearing PUT re-fires `peopleUpdated`, as the reapply-reroute does), but
**webhook delivery is not something we control**: the dialog should say "verification
text requested — check the ID sent column in a minute", and the verification plan
below proves it before go-live.

Amanda's instruction then becomes: **create the person, leave the stage at the
default, set source = Yard Sign, then use Add initial inquiry.** Nothing reaches the
lead until she picks a property, which closes the verify-into-silence route for this
population.

### Gates — what holds and what to watch

| Gate | Status |
|---|---|
| `allowed_stages` | Satisfied by B.3. Without B.3 everything silently does nothing. |
| Trash tags / trash stages | Re-applied by Gate and sweep at send time; B.3 refuses to move a trashed person. |
| Outreach_Suppression | `createManualInquiry` already frees this property and re-checks live. |
| `inquiry_flow_start_at` | Does not apply (manual path bypasses `Resolve Inquiry`). Correct — these are new. |
| Verification toggle / waiver | Already honoured: blank stamp under ON; `FALSE` if staff waived. **Gap:** with the toggle OFF a real inquiry stamps `FALSE`; the manual path stamps blank. Pre-existing in `createManualInquiry`; under OFF the Gate bails `verification_disabled` and the row would wait. Fix in the same change: stamp from the live toggle. |
| Verify into silence | Closed for this flow by writing the row before the stage move. |
| Cal-link metadata | The sweep and the nudge both enrich the link with `fub_person_id` + live FUB phone. Amanda **must** enter a phone or no door code can ever be sent (Jeff Ramsden 2945 class); the dialog should refuse a person with no phone. |
| Cheyla Zinck vacancy guard | The sweep never checks vacancy. The picker already separates non-showable properties; add an amber warning when one is chosen ("occupied — the lead will be sent a link to book it"). |
| Sheets quota | One read + one append, same as today's action. FUB pull adds no Sheets load. |
| `SERVER_TO_SERVER_PATHS` | No n8n → dashboard call is added. Nothing to register. |

### Metrics

`computeFunnel` (`src/lib/metrics/funnel.ts`) counts "reached out" from Inquiries
rows in range and already has `bySource`, keyed on `Inquiries.source`. With
`source = yard_sign` they count as reached out, flow through verified / booked by
person identity, and appear as their own line in the source breakdown. A person
created but never given an inquiry is **not** counted — correct, nobody reached out.
Test exclusion is by name (`isTestPerson`), so test yard-sign people must be named
like the other test contacts.

### Staff alerts

The every-inquiry alert does not fire (manual path). **Recommendation: leave it
off** — Amanda just did it herself. If Justin wants Nicole told, the cheap version is
a FUB note on the person from the action, not a new SMS path.

## Alternatives rejected

- **FUB `peopleCreated` webhook → n8n.** Slots are free, but a hand-created person
  has no property, so n8n could do nothing useful with it except write a placeholder
  row, which every Inquiries reader (sweep, nudges, funnel, ladder) would then have to
  learn to ignore. Also unproven: whether a UI-created person fires `peopleCreated`
  at all (API-created ones do). The page needs a list of people, which a read gives.
- **Placeholder Inquiries row with a blank property.** Same objection: an unmatched
  row is the shape every existing "unmatched" path treats as a data error.
- **Amanda sets the tenant stage herself in FUB.** Zero code, but the Gate sends a
  verification SMS on the next `peopleUpdated`, before any property exists — the
  3245 situation. Workable only if Amanda always adds the property within minutes.
  Kept as the fallback if Justin does not want the dashboard writing FUB stages.
- **Use `createdVia = Manually` instead of source.** Owners, investors and Nicole's
  own entries are created manually too (21 of the last 100 people).
- **Server actions.** Global rule prefers them, but this repo has **zero**
  `"use server"` files; every outreach mutation is an API route behind `requireRole`,
  and the existing action this extends is one. Recommend matching the repo (extend
  the existing route). Andrew's call — flagged as a deviation.

## Decisions (Andrew, 2026-12-08) and what is still open

| # | Question | Answer |
|---|---|---|
| 3 | Amanda's role | **Already admin.** Keep the action admin-only. |
| 4 | Occupied properties | **Selectable**, with the amber warning. |
| 5 | Staff notification | **None.** |
| 6 | ID verification | **Same as Zillow** — required (blank stamp; follows the live toggle). |
| — | `peopleCreated` webhook? | Not recommended — see "Why not the peopleCreated webhook" below. |
| — | Stage at creation | **Leave FUB's default (`Lead`).** The action moves it. See below. |

**Still open:**

1. **Source string.** Will Amanda pick "Yard Sign" exactly every time? FUB source is
   free text; matching is case-insensitive but a typo hides the lead. 3259 carries
   `Yard SIgn` and is actually a Zillow inquiry — was that a yard-sign caller who also
   inquired on Zillow, or a test?
2. **Confirm the dashboard may move the FUB stage** (implied by "leave it at Lead",
   but it is a CRM write and Justin should know it happens).

### What stage Amanda creates the person in

**Leave it at the default, `Lead`.** Reasons, all verified from today's executions:

- In `Lead` the Identity Gate's early filter short-circuits (`In Gated Scope?` →
  out of scope), so **nothing is sent** while the property is still unknown.
- If she creates them straight into `Tenant Inquiry Lead (Do Not Contact)` with a
  phone, FUB's follow-up `peopleUpdated` (8–16 s later) runs the Gate, which sends a
  verification SMS with no Inquiries row — the 3245 situation.
- Not a trash/cold stage, and not `PM Lead Onboarding` or another owner stage — the
  action refuses anything in a trash stage or carrying a trash tag, and should refuse
  any stage other than `Lead` / the two tenant stages rather than guess.

"Add initial inquiry" then writes the row and moves them to
`Tenant Inquiry Lead (Do Not Contact)`, which is what starts the ID text.

### Why not the peopleCreated webhook

Possible — `peopleCreated` has 0 of 2 slots used — but it solves the wrong half:

- **The page needs a list of people, not an event.** A webhook only tells n8n
  "someone was created". To make that person appear on `/outreach`, n8n would have
  to write them somewhere the page reads: either a placeholder Inquiries row with no
  property (which every Inquiries reader — sweep, nudges, funnel, ladder,
  dedup — treats as unmatched/broken data) or a new tab plus a new n8n workflow,
  error-workflow attachment and Sheets writes. A direct FUB read at page load
  needs none of that and is always current (renames, merges, deletes).
- **The source is often set after creation.** A person typed into the FUB UI may be
  saved before the source is picked; a create-time webhook would see no source. The
  page read sees whatever FUB holds now.
- **Unproven for UI-created people.** API-created people fire `peopleCreated`
  (verified 2026-08-08); whether a person typed into the FUB UI does has never been
  tested. Proving it means creating a test person.
- **Missed events never come back.** If n8n is down or the webhook fails, the lead
  is silently absent forever; the page read self-heals on the next refresh.

So: manually created yard-sign people reach the page via design A (FUB pull by
source on each `/outreach` load). If Justin later wants **every** hand-created
tenant lead on the page, not just yard signs, the same pull can take a list of
sources or the two tenant stages + `Lead` — a filter change, not a new mechanism.

## What the API-route extension requires

All dashboard code; no n8n, Settings, sheet-schema or env-var change. `FUB_API_KEY`
is already set in Vercel (the page already calls FUB). Next.js is **16.4.2**
(installed); route handlers are uncached by default and `next.config.ts` does not
enable Cache Components, so the existing route shape is correct as-is.

| File | Change |
|---|---|
| `src/lib/fub/client.ts` | **New** `fetchPeopleBySource(source)`: paged `GET /people?source=…&fields=allFields`, same headers/paging as `fetchPeopleByStages`; returns id, name, phone, email, stage, tags; **asserts every row's source normalises to the requested one** (gotcha 23) else returns `[]` and logs. Read-only. |
| `src/lib/google/in-flight-repository.ts` | Call it inside `fetchTabs` (same 30 s cache); drop people who already have any Inquiries row (id or phone last-10); expose `awaitingProperty` on the result. FUB failure ⇒ empty list + a logged warning, never a 500. |
| `src/lib/metrics/in-flight.ts` | Add `awaitingProperty` to `InFlightResult` (type only; `computeInFlight` untouched). |
| `src/app/api/outreach/in-flight/route.ts` | Pass the new field through. |
| `src/components/outreach/outreach-table.tsx` + `src/app/outreach/page.tsx` | Render "awaiting property" rows (blank property, empty ladder) with one menu item, **Add initial inquiry**; decide how they count in the Active/Suppressed/Abandoned pills (recommend a separate "Needs property" pill so the existing three still partition their pool). |
| `src/components/outreach/add-property-inquiry-dialog.tsx` | `mode: "initial"` prop: title/copy, amber warning when a non-showable (occupied) property is picked, refuse when the person has no phone, dialog text "verification text requested — check ID sent in a minute". |
| `src/app/api/outreach/manual-inquiry/route.ts` | Accept `mode: "initial" \| "additional"` in the zod schema (default `additional`, so the existing button is unchanged). Stays `requireRole(["admin"])`. Not in `SERVER_TO_SERVER_PATHS`. |
| `src/lib/google/manual-inquiry-repository.ts` | In `createManualInquiry`, for `initial`: re-read the FUB person (identity check per gotcha 17); refuse trash tag / trash stage / non-tenant stage other than `Lead`; `source = yard_sign`, `event_id = yard-sign-<ms>-<id>`; append row **first**; if stage is `Lead`, `applyDisposition({ personId, stage: "Tenant Inquiry Lead (Do Not Contact)" })` and **skip the direct Gate POST** (the stage write's `peopleUpdated` is the single trigger); if already in a tenant stage, keep today's direct POST. Verified/waived → sweep POST after the stage write, as today. Stamp `verification_required` from the live `identity_verification_enabled` value (fixes the toggle-OFF gap for both modes). Audit action `outreach.initial_inquiry_created` with stage before/after. |
| `docs/n8n-workflows.md`, `docs/scope-outreach-control.md` | Record the flow; correct the stale "Half 2: NOT built" note. |

Then the verification plan below, and a client-triggered Vercel deploy.

**Deviation to note:** the global preference is server actions, but this repo has
none and every outreach mutation, including the one being extended, is an API route
behind `requireRole`. Extending the route keeps one pattern.

## Risks

- **Webhook-dependent first send** (B, unverified case). If FUB does not deliver the
  stage-change `peopleUpdated`, no verification text goes out and the row waits.
  Visible on the page (ID sent stays blank); recovery is the existing Gate POST. Prove
  before go-live.
- **Double send if the same person also inquires on Zillow for the same house.**
  `Resolve Inquiry` dedups on `event_id` only, and the sweep does not dedupe within a
  run (the Kiyla Bolger gap) — two unsent rows for one property ⇒ two texts.
  Pre-existing; yard signs make it likelier.
- **Duplicate FUB records** (Amanda creates someone who already exists). FUB dedups by
  phone/email on its own lead flow, not necessarily on manual entry. The FUB pull
  would show both; the funnel and reminders treat them as two people.
- **`computeFunnel` / in-flight test-person rules** are name-based; a test yard-sign
  contact with a real-looking name will count.
- **Deploy.** Dashboard-only, so a client-triggered Vercel deploy is required before
  any of this is live. No new env var (`FUB_API_KEY` is already used by the dashboard).

## Verification plan

1. Offline: unit-check the source normaliser and the "already has an Inquiries row"
   exclusion (synthetic rows; tests only if Andrew asks for them — otherwise a
   throwaway script).
2. Read-only: run the new FUB pull against live and confirm it returns only
   yard-sign people and asserts narrowing.
3. Live, on a test contact (Andrew's phone, name it like the other test contacts):
   create in FUB with source Yard Sign → appears on `/outreach` blank-property →
   Add initial inquiry on a vacant test property → confirm in order: Inquiries row
   (`source = yard_sign`), FUB stage moved, **exactly one** Gate execution with
   `proceed: true`, one verification SMS, one `Identity_Verifications` row.
   Verify → Result Handler → sweep → one SMS + one email with `?metadata…` link.
   Book → Showings row with `person_phone` set.
4. Repeat with a waived/verified test person → sweep path, no Gate.
5. Negative: trash-tagged person → action refused; no-phone person → refused.
6. Post-deploy (client deploys): repeat step 3 in production once; watch the first
   real yard-sign lead end to end.

## Estimate

| Piece | Effort |
|---|---|
| `fetchPeopleBySource` + exclusion + cache wiring | 2 h |
| "Awaiting property" rows on `/outreach` (table + filters/pill counts) | 3–4 h |
| "Add initial inquiry" variant: stage move, single-trigger rule, `source`, toggle-aware stamp, phone/occupied guards, role | 3–4 h |
| Live test on a test contact + doc updates (`n8n-workflows.md`, correct the stale scope note) | 2–3 h |
| **Total** | **~1.5–2 days**, no n8n work |

## Out of scope, noticed in passing

- **Necole Morgan (3245)**: verification SMS sent today, no Inquiries row — will
  verify into silence unless an inquiry is added.
- **Cierra Cragg (3215)**: the Gate sent a verification SMS at 20:15Z on 12-02 and a
  manual booking was recorded 5 minutes later; the ID reminders then texted her daily
  12-03 → 12-06 (5 `pending` rows, verified). A manual booking does not stop the ID ladder.
- `next` 16.4.2 installed 2026-12-08 via `npm install` (lockfile was out of sync with `package.json`; the only lockfile change is two added `@emnapi` optional deps, uncommitted). `node_modules/next/dist/docs` is now readable.
