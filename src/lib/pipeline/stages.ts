/**
 * Lead Pipeline — the ONE place that maps FUB stages and tags to board columns.
 *
 * Every FUB stage name the pipeline cares about is declared here and nowhere
 * else in the dashboard's pipeline code. A FUB stage rename is a breaking change
 * for this system (STAGE_RENAME_APPLICATIONS_MARKER), so the names live in one
 * list where a rename is a one-line edit, and old names stay listed until the
 * rename has settled — the same "accept both" rule the n8n gates follow.
 *
 * Pure: no I/O, no env, so it can be imported from client components (column
 * labels and colours) and from the server-side board builder alike.
 *
 * NOTE on the two new FUB names (2026-12-09): "Tenants Awaiting Showing" and the
 * "Application Received" tag are being created in FUB by a parallel piece of
 * work. Until they exist, nobody carries them, and the board falls back to the
 * sheet-derived position for leads still in the inquiry stage — so a lead who
 * has booked still lands in "Awaiting showing" either way.
 */

import type { FubLeadStatus } from "@/lib/fub/client";

// ── FUB names ─────────────────────────────────────────────────────────────

/** First tenant stage: inquired, being asked to verify ID and book. */
export const STAGE_TENANT_INQUIRY = ["Tenant Inquiry Lead (Do Not Contact)"];

/** Booked a self-guided tour, tour not yet happened. NEW in FUB 2026-12. */
export const STAGE_AWAITING_SHOWING = ["Tenants Awaiting Showing", "Tenants Awaiting Showings"];

/**
 * Toured, waiting on (or reviewing) an application. The old name is kept until
 * it has been dropped from `allowed_stages` — see STAGE_RENAME_APPLICATIONS_MARKER.
 */
export const STAGE_APPLICATIONS = ["Potential Tenant with Applications", "Tenant Still Looking For Rental"];

/** Tag that marks a lead who has applied. NEW in FUB 2026-12. */
export const TAG_APPLICATION_RECEIVED = "Application Received";

/**
 * Cold / trash stages. The same list the FUB client's `categorise()` treats as
 * rejected (`TRASH_STAGES`); a trash TAG also lands a lead here.
 */
export const STAGE_COLD = ["Cold Rental Lead 1 month Hold", "Trash", "Permanent Trash"];

/**
 * FUB web-app origin for person links.
 *
 * From `GET /v1/identity` (account domain `sweettearealty`), NOT clicked in a
 * browser yet. If the links 404, this constant is the only thing to change.
 */
export const FUB_APP_ORIGIN = "https://sweettearealty.followupboss.com";

export function fubPersonUrl(personId: string): string {
  const id = String(personId ?? "").trim();
  return /^\d+$/.test(id) ? `${FUB_APP_ORIGIN}/2/people/view/${id}` : "";
}

/** "Stuck" threshold, in days in one column, for the chip and the KPI. */
export const STUCK_DAYS = 3;

// ── columns ───────────────────────────────────────────────────────────────

export type PipelineColumnKey = "id" | "book" | "await" | "done" | "app" | "cold";

export interface PipelineColumn {
  key: PipelineColumnKey;
  label: string;
  /** What the column corresponds to in FUB, shown under the heading. */
  fubLabel: string;
  /** CSS colour for the dot and accents (the mockup's palette). */
  color: string;
  /** What the "days in stage" figure on a card counts from. */
  ageAnchor: string;
}

export const PIPELINE_COLUMNS: PipelineColumn[] = [
  { key: "id", label: "Waiting on ID", fubLabel: STAGE_TENANT_INQUIRY[0], color: "#7c8cff", ageAnchor: "ID request sent" },
  { key: "book", label: "Waiting on booking", fubLabel: STAGE_TENANT_INQUIRY[0], color: "#38bdf8", ageAnchor: "booking link sent" },
  { key: "await", label: "Awaiting showing", fubLabel: STAGE_AWAITING_SHOWING[0], color: "#f59e0b", ageAnchor: "booked" },
  { key: "done", label: "Toured – awaiting app", fubLabel: STAGE_APPLICATIONS[0], color: "#a78bfa", ageAnchor: "showing time" },
  { key: "app", label: "Applied", fubLabel: `tag: ${TAG_APPLICATION_RECEIVED}`, color: "#22c55e", ageAnchor: "last activity" },
  { key: "cold", label: "Cold / trash", fubLabel: STAGE_COLD[0], color: "#64748b", ageAnchor: "inquiry" },
];

export const COLUMN_BY_KEY: Record<PipelineColumnKey, PipelineColumn> = Object.fromEntries(
  PIPELINE_COLUMNS.map((c) => [c.key, c])
) as Record<PipelineColumnKey, PipelineColumn>;

// ── classification ────────────────────────────────────────────────────────

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const inList = (list: string[], v: string) => list.some((x) => norm(x) === norm(v));

/**
 * Where a lead stands according to the SHEETS — the furthest point the
 * automation reached, as `pipelinePositionOf()` (in-flight.ts) reports it.
 * Collapsed to the four sheet-observable steps.
 */
export type SheetPosition = "id" | "book" | "await" | "done" | null;

/** Map an in-flight pipeline bar key onto a sheet position. */
export function sheetPositionOfBar(barKey: string | null): SheetPosition {
  if (!barKey) return null;
  if (barKey === "id_sent" || barKey.startsWith("id_nudge_")) return "id";
  if (barKey === "link_sent" || barKey.startsWith("link_nudge_")) return "book";
  if (barKey === "awaiting_showing") return "await";
  if (barKey === "post_showing") return "done";
  return null;
}

const POSITION_ORDER: SheetPosition[] = [null, "id", "book", "await", "done"];
export function furthestPosition(positions: SheetPosition[]): SheetPosition {
  let best: SheetPosition = null;
  for (const p of positions) if (POSITION_ORDER.indexOf(p) > POSITION_ORDER.indexOf(best)) best = p;
  return best;
}

export type Classification =
  | { column: PipelineColumnKey; reason: string }
  /** Not on the board: moved on (housed), or a non-tenant FUB stage. */
  | { column: null; reason: "progressed" | "other_stage" };

/**
 * One lead's column.
 *
 * FUB wins where it is explicit (cold, applied, awaiting showing, toured),
 * because it is where Nicole records decisions. The sheets decide the split
 * FUB cannot express — inside the inquiry stage, "waiting on ID" vs "waiting
 * on booking" — and they also move a lead forward when FUB is behind (booked,
 * but nobody has moved the stage yet). The sheets never move a lead BACKWARD
 * from an explicit FUB stage.
 *
 * `fub === null` means the lookup was unavailable: the lead is placed by the
 * sheets alone rather than hidden, so an FUB outage never empties the board.
 */
export function classifyLead(fub: Pick<FubLeadStatus, "stage" | "tags" | "trashTag" | "category"> | null, sheet: SheetPosition): Classification {
  if (fub) {
    if (fub.trashTag !== null || inList(STAGE_COLD, fub.stage)) {
      return { column: "cold", reason: fub.trashTag ? `tag: ${fub.trashTag}` : `stage: ${fub.stage}` };
    }
    if (fub.tags.some((t) => norm(t) === norm(TAG_APPLICATION_RECEIVED))) {
      return { column: "app", reason: `tag: ${TAG_APPLICATION_RECEIVED}` };
    }
    if (fub.category === "progressed") return { column: null, reason: "progressed" };
    if (inList(STAGE_APPLICATIONS, fub.stage)) return { column: "done", reason: `stage: ${fub.stage}` };
    if (inList(STAGE_AWAITING_SHOWING, fub.stage)) {
      // FUB says booked; the sheet can only push forward (tour already happened).
      return sheet === "done"
        ? { column: "done", reason: "showing time has passed" }
        : { column: "await", reason: `stage: ${fub.stage}` };
    }
    if (!inList(STAGE_TENANT_INQUIRY, fub.stage)) {
      // A real stage that is not a tenant one (owner, PM lead, vendor, plain
      // "Lead"). Kept off the board rather than mislabelled.
      return { column: null, reason: "other_stage" };
    }
  }
  switch (sheet) {
    case "done":
      return { column: "done", reason: "showing time has passed (sheets)" };
    case "await":
      return { column: "await", reason: "booked (sheets)" };
    case "book":
      return { column: "book", reason: "holds a booking link (sheets)" };
    default:
      return { column: "id", reason: sheet === "id" ? "asked to verify ID (sheets)" : "nothing sent yet" };
  }
}
