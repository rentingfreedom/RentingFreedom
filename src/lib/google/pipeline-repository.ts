/**
 * Lead Pipeline data — the in-flight read plus one small FUB list read.
 *
 * Load budget, per cache miss:
 *   · Sheets: 0 extra. The in-flight repository's read (7 tabs, collapsed and
 *     cached 30s) is shared with /outreach; nothing here reads a tab itself.
 *   · FUB: the in-flight repository's per-person lookups (already cached with
 *     the tabs), plus ONE paged list request per later tenant stage name
 *     (`fetchPeopleByStages`) — four names today, usually one page each.
 * The assembled board is cached for 60s on top, so a page full of filter
 * clicks costs nothing and two people opening /funnel together share one read.
 */

import { getInFlightWithStatuses } from "./in-flight-repository";
import { fetchPeopleByStages, type FubPersonSummary } from "@/lib/fub/client";
import { buildBoard, type PipelineBoard } from "@/lib/pipeline/board";
import { STAGE_APPLICATIONS, STAGE_AWAITING_SHOWING } from "@/lib/pipeline/stages";

const TTL_MS = 60_000;
let cache: { board: PipelineBoard; at: number } | null = null;
let pending: Promise<PipelineBoard> | null = null;

async function readExtraPeople(): Promise<FubPersonSummary[]> {
  try {
    return await fetchPeopleByStages([...STAGE_AWAITING_SHOWING, ...STAGE_APPLICATIONS]);
  } catch (err) {
    console.warn("[pipeline] FUB stage list failed:", err instanceof Error ? err.message : err);
    return [];
  }
}

async function build(force: boolean): Promise<PipelineBoard> {
  const started = Date.now();
  const [{ result, statuses }, extra] = await Promise.all([
    getInFlightWithStatuses({ force }),
    readExtraPeople(),
  ]);
  const board = buildBoard(result, statuses, extra);
  const byCol = board.cards.reduce<Record<string, number>>((a, c) => ((a[c.column] = (a[c.column] ?? 0) + 1), a), {});
  console.log(
    `[pipeline] built in ${Date.now() - started}ms: ${board.cards.length} cards ${JSON.stringify(byCol)}, ` +
      `hidden ${JSON.stringify(board.hidden)}, extraFromFub=${extra.length}, fub=${board.fubAvailable}`
  );
  return board;
}

export async function getLeadPipeline(opts: { force?: boolean } = {}): Promise<PipelineBoard> {
  if (!opts.force && cache && Date.now() - cache.at < TTL_MS) return cache.board;
  if (!pending) {
    pending = build(Boolean(opts.force)).finally(() => {
      pending = null;
    });
  }
  const board = await pending;
  cache = { board, at: Date.now() };
  return board;
}
