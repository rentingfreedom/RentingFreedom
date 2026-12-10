"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { RefreshCw, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { NativeSelect } from "@/components/ui/native-select";
import { toast } from "sonner";
import { fetchJson } from "@/lib/fetch-json";
import { FunnelChart, TrendChart, BarChart, HBarList, InlineBar, EmptyPanel, STAGE_COLORS } from "@/components/funnel/charts";
import { VerificationToggle } from "@/components/funnel/verification-toggle";
import { useRole } from "@/lib/auth/use-role";
import { LeadPipeline } from "@/components/funnel/lead-pipeline";

interface CohortStats {
  label: string;
  people: number;
  linkDelivered: number;
  booked: number;
  bookedPerLink: number;
  bookedPerPerson: number;
}

interface FunnelMetrics {
  range: { from: string; to: string | null };
  stages: { key: string; label: string; count: number; conversionFromPrev: number | null; shareOfTop: number }[];
  biggestDropIndex: number | null;
  verificationDetail: { label: string; sent: number; verified: number }[];
  timeToVerify: { buckets: { label: string; count: number }[]; medianHours: number | null; n: number };
  bySource: { source: string; people: number; verified: number; booked: number }[];
  byProperty: { propertyKey: string; address: string; inquiries: number; people: number; booked: number }[];
  stuck: {
    personId: string;
    name: string;
    phone: string;
    sentAt: string;
    daysWaiting: number;
    reminders: number;
    fubUrl: string;
    /** Present only when FUB_API_KEY is set server-side. Undefined means "not looked up". */
    stage?: string;
    trashTag?: string | null;
    rejected?: boolean;
    category?: "rejected" | "progressed" | "active" | "other";
  }[];
  trend: { capturedAt: string; reachedOut: number; sentVerification: number; verified: number; booked: number }[];
  cohorts: {
    required: CohortStats;
    waived: CohortStats;
    comparable: boolean;
  };
  verificationToggleMarkers: { capturedAt: string; enabled: boolean }[];
  /** False when FUB_API_KEY is unset in this environment, so no stages were fetched. */
  fubEnriched: boolean;
  rejectionReasons: { label: string; count: number }[];
  dataQuality: {
    mergedPeople: string[][];
    skippedUnparseableDates: number;
    skippedNoIdentity: number;
    bookingsUnmatchedToPerson: number;
    bookingsUnmatchedToProperty: number;
    testPeopleExcluded: number;
    unmergeablePeople: number;
    mixedCohortPeople: number;
  };
  cachedAt: string;
}

const LAUNCH = "2026-08-25T00:00:00.000Z";
const RANGES = [
  { key: "launch", label: "Since launch" },
  { key: "30d", label: "Last 30 days" },
  { key: "14d", label: "Last 14 days" },
  { key: "7d", label: "Last 7 days" },
];

function rangeFrom(key: string): string {
  if (key === "launch") return LAUNCH;
  const days = key === "30d" ? 30 : key === "14d" ? 14 : 7;
  return new Date(Date.now() - days * 86400000).toISOString();
}

export default function FunnelPage() {
  const [metrics, setMetrics] = useState<FunnelMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [range, setRange] = useState("launch");
  const { isAdmin, canWrite } = useRole();

  /**
   * Whether anything has ever loaded. Only the FIRST load shows a skeleton;
   * every later one — a range switch, a manual refresh — leaves the existing
   * charts on screen and dims them, so switching range animates the bars to
   * their new values instead of blanking the page and rebuilding it.
   *
   * A ref rather than state because `load` must not be re-created when it
   * flips, or the effect below would re-fire and fetch twice per range.
   */
  const hasLoaded = useRef(false);

  const load = useCallback(async (rangeKey: string, force = false) => {
    if (hasLoaded.current) setRefreshing(true); else setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ from: rangeFrom(rangeKey) });
      if (force) qs.set("refresh", "1");
      const data = await fetchJson<{ metrics: FunnelMetrics }>(`/api/metrics/funnel?${qs}`);
      setMetrics(data.metrics);
      hasLoaded.current = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load funnel metrics";
      setError(msg);
      if (hasLoaded.current) toast.error(msg);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(range); }, [load, range]);

  return (
    <div className="viz-root flex h-full flex-col">
      <div className="border-b border-gray-200 bg-white px-6 py-4 dark:border-gray-700 dark:bg-gray-900">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Lead pipeline</h1>
            <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">
              Who is where right now, then where leads drop off between first inquiry and a booked showing.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <VerificationToggle isAdmin={isAdmin} />
            <div className="h-5 w-px bg-gray-200 dark:bg-gray-700" aria-hidden />
            <NativeSelect value={range} onChange={(e) => setRange(e.target.value)} className="h-8 w-40 text-sm">
              {RANGES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </NativeSelect>
            <Button variant="outline" size="sm" onClick={() => load(range, true)} disabled={refreshing || loading} className="h-8">
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>
      </div>

      <div className="flex-1 space-y-6 overflow-auto bg-gray-50 p-6 dark:bg-gray-950">
        <LeadPipeline canWrite={canWrite} />

        <div className="border-t border-gray-200 pt-4 dark:border-gray-800">
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Funnel analytics</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">Uses the date range and Refresh above.</p>
        </div>

        {loading ? (
          <LoadingSkeleton />
        ) : error && !metrics ? (
          <ErrorState message={error} onRetry={() => load(range)} />
        ) : !metrics ? (
          <EmptyPanel message="No metrics available." />
        ) : (
          <div
            className={`space-y-6 transition-opacity duration-200 ${refreshing ? "opacity-50" : "opacity-100"}`}
            aria-busy={refreshing}
          >
            <FunnelDashboard m={metrics} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A panel title whose explanation is on hover rather than always on screen.
 *
 * The descriptions were costing two or three lines under every heading, which
 * on a seven-panel page is a whole screen of prose nobody re-reads after the
 * first visit.
 *
 * The tradeoff is real and worth naming: a caveat nobody hovers is a caveat
 * nobody reads. So anything that changes how a NUMBER should be read stays in
 * the title itself rather than moving in here — "Why waiting leads were
 * rejected" carries its own scope, instead of relying on a subtitle to say the
 * chart is not about every lead ever rejected.
 *
 * `title` gives the native tooltip; the same text is repeated in a screen-reader
 * span, because a `title` attribute is not reliably announced and is invisible
 * to keyboard users. The dotted underline is the affordance — without one,
 * nobody knows there is anything to hover.
 */
function PanelTitle({ title, hint }: { title: string; hint: string }) {
  return (
    <CardTitle className="flex items-center gap-1.5">
      <span
        title={hint}
        className="cursor-help decoration-dotted underline-offset-4 hover:underline"
      >
        {title}
      </span>
      <Info className="h-3.5 w-3.5 shrink-0 text-gray-400" aria-hidden />
      <span className="sr-only">{hint}</span>
    </CardTitle>
  );
}

function FunnelDashboard({ m }: { m: FunnelMetrics }) {
  const maxProp = Math.max(1, ...m.byProperty.map((p) => p.people));
  const maxSource = Math.max(1, ...m.bySource.map((s) => s.people));

  return (
    <>
      {/*
        Two equal columns, not a stack. Every panel here was full-width, so the
        page was five screens tall on a wide monitor while half the pixels sat
        empty either side of a four-bar chart. The funnel and the trend answer
        the same question at two timescales, so they belong side by side.
      */}
      <div className="grid gap-4 xl:grid-cols-2">
        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="Funnel"
              hint="Distinct people, deduplicated. Percentages are the share continuing from the previous stage."
            />
          </CardHeader>
          <CardContent>
            <FunnelChart stages={m.stages} biggestDropIndex={m.biggestDropIndex} />
          </CardContent>
        </Card>

        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="Over time"
              hint="One point per daily snapshot. Dashed lines mark ID-verification being switched on or off."
            />
          </CardHeader>
          <CardContent>
            <TrendChart points={m.trend} markers={m.verificationToggleMarkers} height={150} />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4">
        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="ID check on vs off"
              hint="Each lead is counted under the policy in force when they first inquired, not the switch's current position. Booking rate is measured from the link being delivered, because that is the last step both groups share."
            />
          </CardHeader>
          <CardContent>
            <CohortComparison cohorts={m.cohorts} mixed={m.dataQuality.mixedCohortPeople} />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="Which nudge converts"
              hint="How far each lead got in the reminder sequence, and where they verified."
            />
          </CardHeader>
          <CardContent>
            <BarChart
              categories={m.verificationDetail.map((d) => d.label)}
              series={[
                { label: "Reached this step", color: STAGE_COLORS[1], values: m.verificationDetail.map((d) => d.sent) },
                { label: "Verified here", color: STAGE_COLORS[2], values: m.verificationDetail.map((d) => d.verified) },
              ]}
              height={170}
            />
          </CardContent>
        </Card>

        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="Time to complete ID check"
              hint={
                m.timeToVerify.medianHours === null
                  ? "Hours from the verification SMS going out to Stripe Identity coming back. None completed in this range."
                  : `Hours from the verification SMS going out to Stripe Identity coming back. Median ${m.timeToVerify.medianHours}h across ${m.timeToVerify.n} verified ${m.timeToVerify.n === 1 ? "lead" : "leads"}.`
              }
            />
          </CardHeader>
          <CardContent>
            <BarChart
              categories={m.timeToVerify.buckets.map((b) => b.label)}
              series={[{ label: "Leads", color: STAGE_COLORS[2], values: m.timeToVerify.buckets.map((b) => b.count) }]}
              height={170}
            />
          </CardContent>
        </Card>

        <Card size="sm">
          <CardHeader>
            <PanelTitle
              title="Why waiting leads were rejected"
              hint={
                m.fubEnriched
                  ? "Counts only rejected leads who were sent an ID check and never completed it, not every lead ever rejected. Leads moved to a trash stage without one of the three tags get their own bar."
                  : "Needs FUB stages, which are unavailable in this environment."
              }
            />
          </CardHeader>
          <CardContent>
            {!m.fubEnriched ? (
              <EmptyPanel message="Set FUB_API_KEY to see why leads were rejected." />
            ) : (
              <HBarList
                items={m.rejectionReasons}
                color={STAGE_COLORS[1]}
                emptyMessage="Nobody waiting on ID verification has been rejected."
              />
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card size="sm">
          <CardHeader>
            <PanelTitle title="By source" hint="Where leads come from, and how far they get." />
          </CardHeader>
          <CardContent>
            {m.bySource.length === 0 ? (
              <EmptyPanel message="No inquiries in this date range." />
            ) : (
              <Table
                widths={["40%", "30%", "15%", "15%"]}
                head={["Source", "People", "Verified", "Booked"]}
                rows={m.bySource.map((s) => [
                  <span key="s" className="text-sm text-gray-900 dark:text-gray-100">{s.source}</span>,
                  <InlineBar key="p" value={s.people} max={maxSource} color={STAGE_COLORS[0]} />,
                  <span key="v" className="tabular-nums text-sm text-gray-600 dark:text-gray-300">{s.verified}</span>,
                  <span key="b" className="tabular-nums text-sm text-gray-600 dark:text-gray-300">{s.booked}</span>,
                ])}
              />
            )}
          </CardContent>
        </Card>

        <Card size="sm">
          <CardHeader>
            <PanelTitle title="By property" hint="Which properties draw inquiries but no showings. Top 20 by people." />
          </CardHeader>
          <CardContent>
            {m.byProperty.length === 0 ? (
              <EmptyPanel message="No inquiries in this date range." />
            ) : (
              <div className="max-h-64 overflow-auto">
                <Table
                  stickyHead
                  widths={["55%", "30%", "15%"]}
                  head={["Property", "People", "Booked"]}
                  rows={m.byProperty.slice(0, 20).map((p) => [
                    <span key="a" className="text-sm text-gray-900 dark:text-gray-100">{p.address}</span>,
                    <InlineBar key="p" value={p.people} max={maxProp} color={STAGE_COLORS[0]} />,
                    <span key="b" className={`tabular-nums text-sm ${p.booked === 0 ? "text-gray-400" : "text-gray-600 dark:text-gray-300"}`}>{p.booked}</span>,
                  ])}
                />
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <DataQuality m={m} />
    </>
  );
}

/**
 * Deliberately visible rather than hidden in a log. Every number above is
 * adjusted — people merged, test contacts removed, rows skipped — and a figure
 * whose adjustments are invisible is indistinguishable from one that is simply
 * wrong.
 */
/**
 * The ID-verification experiment, side by side.
 *
 * ── Why the headline number is booked-per-LINK ───────────────────────────
 * The two groups do not share a funnel: a waived lead has no "sent
 * verification" or "verified" stage at all, so a stage-by-stage comparison
 * would be comparing a four-step path against a two-step one. The last event
 * both groups genuinely share is the booking link arriving, and everything
 * after it is the thing under test. Booked-per-person is shown too, because it
 * carries the friction the experiment is meant to remove.
 *
 * ── It refuses to draw a comparison it cannot support ────────────────────
 * Until both sides have someone who actually received a link, one column is
 * structurally empty, and 0% sitting next to a real number reads as a finding
 * rather than as an absence. So the comparison is withheld and the reason is
 * stated instead.
 */
function CohortComparison({ cohorts, mixed }: { cohorts: FunnelMetrics["cohorts"]; mixed: number }) {
  const rows = [cohorts.required, cohorts.waived];
  const delta = cohorts.comparable
    ? Math.round((cohorts.waived.bookedPerLink - cohorts.required.bookedPerLink) * 10) / 10
    : null;

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[32rem] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
              <th className="py-2 pr-4 font-medium">Policy when they inquired</th>
              <th className="py-2 pr-4 text-right font-medium">People</th>
              <th className="py-2 pr-4 text-right font-medium">Got a link</th>
              <th className="py-2 pr-4 text-right font-medium">Booked</th>
              <th className="py-2 pr-4 text-right font-medium">Booked / link</th>
              <th className="py-2 text-right font-medium">Booked / person</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.label} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
                <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">{c.label}</td>
                <td className="py-2 pr-4 text-right tabular-nums">{c.people}</td>
                <td className="py-2 pr-4 text-right tabular-nums">{c.linkDelivered}</td>
                <td className="py-2 pr-4 text-right tabular-nums">{c.booked}</td>
                <td className="py-2 pr-4 text-right tabular-nums font-medium">
                  {c.linkDelivered === 0 ? "—" : `${c.bookedPerLink}%`}
                </td>
                <td className="py-2 text-right tabular-nums">
                  {c.people === 0 ? "—" : `${c.bookedPerPerson}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {cohorts.comparable ? (
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Leads served without an ID check booked{" "}
          <strong>
            {delta === 0 ? "at the same rate" : `${Math.abs(delta ?? 0)} points ${(delta ?? 0) > 0 ? "more" : "less"} often`}
          </strong>{" "}
          once they had a link. Treat this as directional until several weeks of
          leads have gone through each way — the groups are consecutive periods,
          not a randomised split, so demand and available properties differ
          between them.
        </p>
      ) : (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          No comparison yet — this needs leads who received a link under{" "}
          <strong>both</strong> settings. The switch has to be turned off for a
          while before the second row fills in.
        </p>
      )}

      {mixed > 0 && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {mixed} {mixed === 1 ? "person" : "people"} inquired both before and after a
          change and {mixed === 1 ? "is" : "are"} counted under whichever came first.
        </p>
      )}
    </div>
  );
}

function DataQuality({ m }: { m: FunnelMetrics }) {
  const dq = m.dataQuality;
  const notes: string[] = [];
  if (dq.mergedPeople.length) notes.push(`${dq.mergedPeople.length} duplicate ${dq.mergedPeople.length === 1 ? "person" : "people"} merged (${dq.mergedPeople.map((p) => p.join("+")).join(", ")})`);
  if (dq.testPeopleExcluded) notes.push(`${dq.testPeopleExcluded} test rows excluded`);
  if (dq.unmergeablePeople) notes.push(`${dq.unmergeablePeople} ${dq.unmergeablePeople === 1 ? "person has" : "people have"} no phone, email or name, so cannot be checked for duplicates`);
  if (dq.bookingsUnmatchedToPerson) notes.push(`${dq.bookingsUnmatchedToPerson} bookings could not be matched to a lead in this range`);
  if (dq.bookingsUnmatchedToProperty) notes.push(`${dq.bookingsUnmatchedToProperty} bookings had no matching property`);
  if (dq.skippedUnparseableDates) notes.push(`${dq.skippedUnparseableDates} rows had an unreadable date`);
  if (dq.skippedNoIdentity) notes.push(`${dq.skippedNoIdentity} rows had no identifying details`);
  // Said out loud, because an absent column reads as "nobody is rejected".
  if (!m.fubEnriched) notes.push("FUB stages unavailable, so rejection reasons and the pipeline board cannot use FUB (set FUB_API_KEY)");

  return (
    <Card size="sm">
      <CardContent>
        <div className="flex gap-2 text-xs text-gray-500 dark:text-gray-400">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div>
            <span className="font-medium text-gray-600 dark:text-gray-300">How these numbers were derived: </span>
            {notes.length ? notes.join(" · ") : "No adjustments were needed for this range."}
            <span className="ml-1 text-gray-400">· data as of {new Date(m.cachedAt).toLocaleTimeString()}</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * `stickyHead` is for a table inside a scroll container. The header needs its
 * own opaque background (`bg-card`, the Card's own colour) or rows scroll
 * visibly underneath it, and the bottom rule has to move onto the `th`: a
 * border set on a sticky `tr` does not travel with it.
 */
function Table({
  head,
  rows,
  stickyHead = false,
  widths,
}: {
  head: string[];
  rows: React.ReactNode[][];
  stickyHead?: boolean;
  /**
   * Explicit column widths. Without them the browser sizes columns from the
   * CONTENT of the rows currently rendered, so every filter change reflows the
   * whole table -- the longest stage name in the visible set decides where every
   * other column sits. Fixed widths make a filter change swap rows and nothing
   * else.
   */
  widths?: string[];
}) {
  return (
    <table className={`w-full ${widths ? "table-fixed" : ""}`}>
      {widths && (
        <colgroup>
          {widths.map((w, i) => <col key={i} style={{ width: w }} />)}
        </colgroup>
      )}
      <thead className={stickyHead ? "sticky top-0 z-10 bg-card" : undefined}>
        <tr className={stickyHead ? undefined : "border-b border-gray-200 dark:border-gray-700"}>
          {head.map((h, i) => (
            <th
              key={i}
              className={`pb-2 text-left text-xs font-medium text-gray-500 dark:text-gray-400 ${
                stickyHead ? "border-b border-gray-200 bg-card pt-1 dark:border-gray-700" : ""
              }`}
            >
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-b border-gray-100 last:border-0 dark:border-gray-800">
            {r.map((cell, j) => <td key={j} className="py-2 pr-3 align-middle">{cell}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function LoadingSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-64 w-full" />
      <Skeleton className="h-64 w-full" />
      <div className="grid gap-6 lg:grid-cols-2">
        <Skeleton className="h-56 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    </div>
  );
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="mb-1 text-sm font-medium text-red-600">Failed to load funnel metrics</p>
      <p className="mb-4 max-w-sm text-xs text-gray-400">{message}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}
