# Scope — a failing showing must not hold up the access-code queue

Scoped 2026-11-02, after the Aneisa Langston incident (`docs/n8n-history.md`). Phoneless
rows are already excluded (`DISPATCH_SKIP_PHONELESS_MARKER`). This covers **every other
way** a row can fail and keep blocking. **Nothing below is built or applied.**

> **Status: ON HOLD (2026-11-03).** Parked by decision, not dropped. Re-check the
> execution counts below before picking it up, because they will have moved.

All findings are from the live Access Code Dispatch workflow (`ztUEx7Htu620SLbj`) and its
retained execution history (2026-10-24 → 11-02, 2,732 executions), read on 2026-11-02.

---

## The mechanism

`Find Ready Showings` hands the loop **one** row per tick, soonest showing first
(`DISPATCH_ONE_PER_TICK_MARKER`). The row is stamped (`Update Showings Row (Cron)`)
**only after a successful SMS**. Any failure leaves it unstamped and still ready, so the
next tick picks the **same row again**. That continues until its showing time passes, up
to the full 2-hour window. Every showing due behind it in that time is starved.

| Failure | Where | What happens | Staff told? |
|---|---|---|---|
| Twilio rejects the send | `Send Access Code SMS (Cron)` (onError continue) | FUB note, `Loop Back`, no stamp | **No.** Only a FUB note, which itself fails when the row has no `person_id` |
| No `populife_lock_id` on the row | `Calc Code Window (Cron)` throws | execution fails | yes: error workflow, first time, then 1h dedupe |
| Populife credentials missing | `Calc Code Window (Cron)` throws | execution fails, **every** row | yes, same |
| Populife API down / rejects the lock | `Populife - Get Token / Generate Code` throw after 3×5s | execution fails | yes, same |
| Sheets write fails **after** the SMS went | `Update Showings Row (Cron)` throws after 5×15s | **see "Found while scoping"** | yes, same |

A **global** failure (Populife or Settings down) blocks everyone whatever the queue
does, and fixing the queue doesn't help. The cases this scope is about are **per-row**
failures: a bad phone, a missing lock, a lock Populife rejects.

### What actually happened, 9 days

| | |
|---|---|
| Dispatch attempts | 78 |
| Sent | 20 (11 bookings) |
| Twilio rejected | 54 — **all** three phoneless bookings (Dingle ×2, Camden ×1), now skipped |
| Threw | 4 — `populife_lock_id missing`, 1173 Camden, 10-28 |
| Leads delayed by a blocker | **1** — Aneisa, +91 min on T-2h, +31 min on T-1h |

Every other send in the window went out within 1 minute of its window. So this happens
rarely, but when it does it costs a customer their door code. The remaining per-row
causes that the skip does **not** cover are a 10-digit number Twilio rejects (landline,
disconnected, the lead texted STOP) and a missing or invalid lock id.

> **The Twilio error code is not available.** The Twilio node (v1) returns only
> `"Bad request - please check your parameters"`, with no `21211` / `21610` / `21614`.
> So a design that tells a **permanent** failure from a **transient** one by Twilio
> code is not possible without replacing the node with an HTTP Request. That is what
> rules out option C below.

---

## Options

### A. Rotate failed rows to the back of the queue — recommended

`Find Ready Showings` records in `$getWorkflowStaticData('global')` which
`(booking_uid, window)` it handed out and when. On the next tick, a row that is
**still ready for the same window** was not stamped, so it failed. It is sorted
**behind** every other ready row. It is still retried; it just no longer goes first.

- **Covers every per-row failure, throws included**, because it detects "still ready
  after being handed out" rather than relying on how the failure was routed. No other
  node changes.
- **Retries are unchanged**, so a transient failure still recovers on the next free tick.
- **Cost:** one node, no Sheets reads or writes, no new columns. Two showings due
  together: the good one goes out at most **one tick (5 min) late**. With N stuck rows,
  at most N ticks.
- Keyed on the **window**, so a row that sent at T-2h and is ready again for T-1h is not
  mistaken for a failure.
- Concurrent cron and immediate-webhook executions can race the staticData write. The
  worst case is one tick of wrong ordering, never a skipped send.

> **One thing must be proved before building, in a throwaway workflow (house practice):**
> that n8n **persists staticData written by a Code node when a LATER node in the same
> execution throws.** This estate has proved persistence only on executions that
> succeed (the error workflow's throttle). If n8n discards it on error, option A still
> works for Twilio failures, which end successfully, but **not** for throws. Then the
> throw cases need B, or the lock-id filter in "Smaller, separate pieces".

### B. Stamp failures on the Showings row

New columns `dispatch_fail_count` / `dispatch_last_fail_at`, written by a new Sheets
node on the SMS-failure branch, and `Find Ready Showings` deprioritises on them.
Durable and visible on the dashboard, but it **only covers failures that are routed**.
Covering the throws means adding `onError` and new wiring to four nodes on the
highest-consequence path in the system. It also adds a Sheets write per failure on the
shared quota bucket, and the Showings grid would need widening. **Not recommended**
unless A's staticData proof fails.

### C. Give up after N failures (`status = blocked_send_failed`) — not recommended

Appealing because the sweep already alerts on any `blocked*` status (except
`blocked_rejected`) with no change there. But without the Twilio error code a 15-minute
**Twilio or Populife outage** would permanently block every showing in it, and stamping
stops retries. If it is ever wanted, it needs the HTTP Request Twilio node first, so that
only known-permanent codes go terminal.

---

## The alarm — recommended whichever option is chosen

**Today nobody is told when a lead's code send is failing** unless the cause is "no
phone". Aneisa's row was healthy, so nothing alerted on her at all. Proposed: a new
finding in the Missed Access Code Sweep (`PKdaOsoHatbuRTfZ`, `Find Missed Codes`):

> **`overdue`** — UPCOMING, status `scheduled`/`code_sent`, and a window (T-2h or T-1h)
> that passed more than `missed_code_overdue_minutes` (Settings, default **15**) ago
> with no stamp.

- **Does not depend on why** dispatch failed: it catches the blocker, a throw, a rejected
  number, the queue jam behind it, and the cron not running at all.
- Uses the sweep's existing recipients, dedupe and kill switch. Fanned out like every
  other finding.
- Today it would have texted Nicole and Andrew at **11:00 AM ET** (the 16:00Z tick) that
  Aneisa's code was an hour overdue, an hour before her showing.
- **Limit:** the sweep runs hourly, so an alert can be up to 60 min late. Running the
  sweep more often is a separate quota question.

---

## Smaller, separate pieces (each needs its own yes)

1. **Skip rows with no `populife_lock_id`**, like phoneless rows. Today they throw, which
   blocks the queue and pages hourly. Skipping drops that page, so it should only ship
   **with** the `overdue` finding (or a `no_lock` sweep finding), or it becomes silent.
   Item A (`releaseParkedShowings`) already fills the lock id on assignment, so this is
   mainly the reschedule case.
2. **A Populife code is minted on every failed attempt and never recorded.** Garrett's
   lock got about 20. Codes on Bluetooth locks cannot be revoked (gotcha 8), so each one
   stays valid for its window. Recording the code on the row before sending, and reusing
   it via `Code Already Exists?`, would fix this, but it changes the stamping order. That
   is the same decision as the next item.

## Found while scoping — a separate, worse defect (not in this scope)

**If `Update Showings Row (Cron)` fails after the SMS was sent**, the row stays
unstamped and has no `access_code`. The next tick takes the "no code yet" branch, mints
a **new** code and texts the lead **again, with a different code**, every 5 minutes
until the sheet write succeeds. It needs a Sheets outage longer than the node's 75s of
retries, so it has never been observed, but the impact is a customer receiving a stream
of different door codes. The fix is a send-then-record ordering decision on the most
critical send path. It wants its own sign-off, the same as the identical shape recorded
for `Log to Identity Verifications`.

---

## Proposed build order

1. **Prove staticData-on-error** in a throwaway workflow, then delete it. This decides
   between A and B.
2. **`overdue` sweep finding.** It is independent and gives the most value on its own,
   because it catches failures nobody has predicted.
3. **Option A** in `Find Ready Showings`, marker `DISPATCH_FAILED_ROW_ROTATION_MARKER`,
   backup `n8n/BEFORE-dispatch-failed-row-rotation/`.
4. Optional: the lock-id skip (piece 1), only once step 2 is live.

**Verification:** extend `two-window-access-codes-verify.mjs` with a staticData stub
(replay: a stuck row plus a healthy row over three ticks; the healthy row is sent by tick
2; a stuck row alone is still retried; a T-1h re-ready is not treated as a failure), with
mutations to match. Extend `missed-code-sweep-verify.mjs` with `overdue` cases, including
"not overdue inside the grace period" and "a stamped window is never overdue", and replay
11-02. `missed-code-sweep-verify` A10 is already stale-red; leave it alone or fix it in
the same pass. **The live test is the next real collision**, which on current volume may
be weeks away, so the verifiers carry the weight.

**No env vars, no dashboard deploy.** Step 2 adds one Settings key.
