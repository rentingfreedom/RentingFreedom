/**
 * Lead Pipeline board — one card per PERSON, built from the in-flight result.
 *
 * No second implementation of anything: where a lead stands in the automation
 * comes from `pipelinePositionOf()` (the same derivation the /outreach chart
 * uses), the FUB stage/tags from the same cached lookup, test contacts from
 * the funnel's own `isTestPerson`, and the column from `classifyLead()`.
 * This module only groups and labels.
 */

import {
  pipelinePositionOf,
  LADDER_STAGES,
  type InFlightLead,
  type InFlightResult,
  type LeadLadder,
  type StageScope,
} from "@/lib/metrics/in-flight";
import { isTestPerson, parseTime } from "@/lib/metrics/funnel";
import { TRASH_TAGS, type FubPersonSummary } from "@/lib/fub/client";
import {
  classifyLead,
  fubPersonUrl,
  furthestPosition,
  sheetPositionOfBar,
  type PipelineColumnKey,
  type SheetPosition,
  STUCK_DAYS,
} from "./stages";

const DAY = 86_400_000;
/** Cold leads older than this (by latest inquiry) are left off the board. */
export const COLD_WINDOW_DAYS = 30;

const LADDER_LABELS: Record<keyof LeadLadder, string> = {
  identitySent: "ID verification requested",
  identityNudge: "ID reminders",
  bookingLink: "Booking link",
  bookingNudge: "Booking reminders",
  preVisit: "Pre-visit reminders",
  doorCode: "Door code",
  postVisit: "Post-visit follow-ups",
};

export interface JourneyStep {
  label: string;
  glyph: string;
  title: string;
  state: string;
}

export interface PipelineInquiry {
  propertyKey: string;
  propertyAddress: string;
  source: string;
  inquiredAt: string;
  linkSent: string;
  showingAt: string;
  journey: JourneyStep[];
}

export interface PipelineCard {
  personId: string;
  name: string;
  phone: string;
  fubUrl: string;
  column: PipelineColumnKey;
  /** Why this column — shown on hover so a misplaced card can be diagnosed. */
  reason: string;
  fubStage: string;
  /** Headline property: the one furthest along. */
  property: string;
  propertyKeys: string[];
  sources: string[];
  /** Days since the column's anchor event; null when unknown. */
  ageDays: number | null;
  ageAnchor: string;
  applied: boolean;
  showingToday: boolean;
  suppressed: boolean;
  flags: string[];
  inquiries: PipelineInquiry[];
}

export interface PipelineBoard {
  cards: PipelineCard[];
  kpis: { active: number; waitingId: number; waitingBooking: number; awaitingShowing: number; stuck: number };
  /** Counted but not on the board, so the totals can be reconciled. */
  hidden: { progressed: number; otherStage: number; oldCold: number; tests: number };
  fubAvailable: boolean;
  generatedAt: string;
  dataQuality: string[];
}

const etDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: "America/New_York" });

function journeyOf(lead: InFlightLead): JourneyStep[] {
  const steps: JourneyStep[] = [];
  for (const key of LADDER_STAGES.flat()) {
    const c = lead.ladder[key];
    if (c.state === "not_due") continue;
    steps.push({ label: LADDER_LABELS[key], glyph: c.glyph, title: c.title, state: c.state });
  }
  return steps;
}

/** The timestamp a column's age counts from, for one inquiry. */
function anchorMs(col: PipelineColumnKey, lead: InFlightLead): number | null {
  const showing = parseTime(lead.ladderDetail.booking?.startTime ?? "");
  switch (col) {
    case "id":
      return parseTime(lead.identityRestart.lastAskedAt ?? "") ?? parseTime(lead.inquiredAt);
    case "book":
      return parseTime(lead.linkSentAt) ?? parseTime(lead.inquiredAt);
    case "await":
      return parseTime(lead.bookedAt) ?? parseTime(lead.linkSentAt) ?? parseTime(lead.inquiredAt);
    case "done":
      return showing ?? parseTime(lead.bookedAt);
    case "app":
      return showing ?? parseTime(lead.bookedAt) ?? parseTime(lead.linkSentAt) ?? parseTime(lead.inquiredAt);
    case "cold":
      return parseTime(lead.inquiredAt);
  }
}

const ANCHOR_LABEL: Record<PipelineColumnKey, string> = {
  id: "ID request sent",
  book: "booking link sent",
  await: "booking",
  done: "showing time",
  app: "latest pipeline event (FUB does not expose when the tag was added)",
  cold: "latest inquiry",
};

export function buildBoard(
  inFlight: InFlightResult,
  statuses: StageScope,
  /** People in the later tenant stages who may have no Inquiries row. */
  extraPeople: FubPersonSummary[],
  now = Date.now()
): PipelineBoard {
  const dataQuality: string[] = [];
  const hidden = { progressed: 0, otherStage: 0, oldCold: 0, tests: 0 };

  const byPerson = new Map<string, InFlightLead[]>();
  for (const lead of inFlight.leads) {
    const pid = lead.personId.trim();
    if (!pid) continue;
    if (!byPerson.has(pid)) byPerson.set(pid, []);
    byPerson.get(pid)!.push(lead);
  }

  const cards: PipelineCard[] = [];
  const today = etDate(now);

  for (const [pid, leads] of byPerson) {
    const name = leads[0].personName;
    if (isTestPerson(pid, name, leads[0].email)) {
      hidden.tests++;
      continue;
    }
    const fub = statuses?.get(pid) ?? null;

    const positions = leads.map((l) => sheetPositionOfBar(pipelinePositionOf(l.ladder, inFlight.nudgeMax)));
    const sheet: SheetPosition = furthestPosition(positions);
    const cls = classifyLead(fub, sheet);
    if (cls.column === null) {
      if (cls.reason === "progressed") hidden.progressed++;
      else hidden.otherStage++;
      continue;
    }
    const column = cls.column;

    // Headline inquiry: the furthest along, then the most recent.
    const order: SheetPosition[] = [null, "id", "book", "await", "done"];
    const ranked = leads
      .map((l, i) => ({ l, p: positions[i] }))
      .sort(
        (a, b) =>
          order.indexOf(b.p) - order.indexOf(a.p) ||
          (parseTime(b.l.inquiredAt) ?? 0) - (parseTime(a.l.inquiredAt) ?? 0)
      );
    const head = ranked[0].l;

    const latestInquiry = Math.max(...leads.map((l) => parseTime(l.inquiredAt) ?? 0));
    if (column === "cold" && now - latestInquiry > COLD_WINDOW_DAYS * DAY) {
      hidden.oldCold++;
      continue;
    }

    const anchor = anchorMs(column, head);
    const ageDays = anchor === null ? null : Math.max(0, Math.round(((now - anchor) / DAY) * 10) / 10);

    const showingToday = leads.some((l) => {
      const t = parseTime(l.ladderDetail.booking?.startTime ?? "");
      return t !== null && t >= now - 6 * 3600_000 && etDate(t) === today;
    });

    cards.push({
      personId: pid,
      name: fub?.name || name,
      phone: head.phone,
      fubUrl: fubPersonUrl(pid),
      column,
      reason: cls.reason,
      fubStage: fub?.stage ?? "",
      property: head.propertyAddress || head.propertyKey || "(no property)",
      propertyKeys: [...new Set(leads.map((l) => l.propertyKey).filter(Boolean))],
      sources: [...new Set(leads.map((l) => l.source.trim()).filter(Boolean))],
      ageDays,
      ageAnchor: ANCHOR_LABEL[column],
      applied: column === "app",
      showingToday,
      suppressed: leads.some((l) => l.suppression.suppressed),
      flags: [...new Set(leads.flatMap((l) => l.flags))],
      inquiries: ranked.map(({ l }) => ({
        propertyKey: l.propertyKey,
        propertyAddress: l.propertyAddress,
        source: l.source,
        inquiredAt: l.inquiredAt,
        linkSent: l.linkSent,
        showingAt: l.ladderDetail.booking?.startTime ?? "",
        journey: journeyOf(l),
      })),
    });
  }

  // People FUB holds in a later tenant stage with no Inquiries row at all
  // (created by hand, or arrived by a route that records no inquiry).
  for (const p of extraPeople) {
    if (byPerson.has(p.id) || isTestPerson(p.id, p.name, p.email)) continue;
    const fub = statuses?.get(p.id);
    const trashTag = TRASH_TAGS.find((t) => p.tags.some((x) => x.trim().toLowerCase() === t.toLowerCase())) ?? null;
    const fallback: Parameters<typeof classifyLead>[0] = { stage: p.stage, tags: p.tags, trashTag, category: "other" };
    const cls = classifyLead(fub ?? fallback, null);
    if (cls.column === null) continue;
    cards.push({
      personId: p.id,
      name: p.name || `FUB #${p.id}`,
      phone: p.phone,
      fubUrl: fubPersonUrl(p.id),
      column: cls.column,
      reason: `${cls.reason} (no inquiry recorded in the sheet)`,
      fubStage: p.stage,
      property: "(no inquiry recorded)",
      propertyKeys: [],
      sources: [],
      ageDays: null,
      ageAnchor: "unknown — no sheet record",
      applied: cls.column === "app",
      showingToday: false,
      suppressed: false,
      flags: ["no Inquiries row"],
      inquiries: [],
    });
  }

  if (!statuses) {
    dataQuality.push(
      "FUB could not be reached, so cards are placed from the sheets alone: cold, applied and non-tenant leads cannot be told apart."
    );
  }

  const live = cards.filter((c) => c.column !== "cold");
  const count = (k: PipelineColumnKey) => cards.filter((c) => c.column === k).length;
  return {
    cards,
    kpis: {
      active: live.length,
      waitingId: count("id"),
      waitingBooking: count("book"),
      awaitingShowing: count("await"),
      stuck: live.filter((c) => c.column !== "app" && (c.ageDays ?? 0) > STUCK_DAYS).length,
    },
    hidden,
    fubAvailable: statuses !== null,
    generatedAt: new Date(now).toISOString(),
    dataQuality,
  };
}
