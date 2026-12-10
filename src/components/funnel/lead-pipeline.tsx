"use client";

/**
 * Lead Pipeline — the board and person drawer at the top of /funnel.
 *
 * Layout follows the approved mockup (docs/mockups/lead-pipeline.html): KPI
 * row, filter toolbar, six stage columns, and a drawer with the lead's journey,
 * their FUB notes and a "Call in FUB" button. Colours are the mockup's stage
 * palette; surfaces use the dashboard's own light/dark theme.
 *
 * Calling happens in FUB on purpose: FUB's API can log a call but cannot place
 * one, so the button opens the person's FUB page, where FUB's dialer is one
 * click and the call is recorded on the FUB number.
 */

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { ExternalLink, Phone, RefreshCw, Search, StickyNote } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { addLeadNote, loadLeadNotes, loadLeadPipeline } from "@/app/funnel/actions";
import type { FubNote } from "@/lib/fub/client";
import type { PipelineBoard, PipelineCard } from "@/lib/pipeline/board";
import { COLUMN_BY_KEY, PIPELINE_COLUMNS, STUCK_DAYS } from "@/lib/pipeline/stages";

type Chip = "stale" | "applied" | "today";
const CHIPS: { key: Chip; label: string }[] = [
  { key: "stale", label: `⏱ Stuck > ${STUCK_DAYS} days` },
  { key: "applied", label: "Applied" },
  { key: "today", label: "Showing today" },
];

const fmtWhen = (iso: string) => {
  const t = new Date(iso);
  if (!Number.isFinite(t.getTime())) return "";
  return t.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

export function LeadPipeline({ canWrite }: { canWrite: boolean }) {
  const [board, setBoard] = useState<PipelineBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  const load = useCallback((force: boolean) => {
    startRefresh(async () => {
      const res = await loadLeadPipeline(force);
      if (res.ok) {
        setBoard(res.data);
        setError(null);
      } else {
        setError(res.error);
        toast.error(res.error);
      }
    });
  }, []);

  useEffect(() => { load(false); }, [load]);

  if (!board) {
    return error ? (
      <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
        Lead pipeline failed to load: {error}{" "}
        <button className="underline" onClick={() => load(true)}>Retry</button>
      </div>
    ) : (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-20" />)}
        </div>
        <Skeleton className="h-96" />
      </div>
    );
  }

  return <LeadPipelineView board={board} canWrite={canWrite} refreshing={refreshing} onRefresh={() => load(true)} />;
}

/** The board itself, with no data fetching — so it can be rendered from fixture data. */
export function LeadPipelineView({
  board,
  canWrite,
  refreshing = false,
  onRefresh,
}: {
  board: PipelineBoard;
  canWrite: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
}) {
  const [q, setQ] = useState("");
  const [prop, setProp] = useState("");
  const [src, setSrc] = useState("");
  const [chips, setChips] = useState<Set<Chip>>(new Set());
  const [selected, setSelected] = useState<PipelineCard | null>(null);

  const properties = useMemo(
    () => [...new Set(board.cards.map((c) => c.property))].filter((p) => !p.startsWith("(")).sort(),
    [board]
  );
  const sources = useMemo(() => [...new Set(board.cards.flatMap((c) => c.sources))].sort(), [board]);

  const visible = useCallback(
    (c: PipelineCard) => {
      const needle = q.trim().toLowerCase();
      if (needle) {
        const hay = [c.name, c.phone, c.property, ...c.inquiries.map((i) => i.propertyAddress)].join(" ").toLowerCase();
        const digits = needle.replace(/\D/g, "");
        if (!hay.includes(needle) && !(digits.length >= 3 && c.phone.replace(/\D/g, "").includes(digits))) return false;
      }
      if (prop && !c.inquiries.some((i) => i.propertyAddress === prop) && c.property !== prop) return false;
      if (src && !c.sources.includes(src)) return false;
      if (chips.has("stale") && !(c.column !== "cold" && c.column !== "app" && (c.ageDays ?? 0) > STUCK_DAYS)) return false;
      if (chips.has("applied") && !c.applied) return false;
      if (chips.has("today") && !c.showingToday) return false;
      return true;
    },
    [q, prop, src, chips]
  );

  const k = board.kpis;
  const kpis: { label: string; value: number; hint: string; warn?: boolean }[] = [
    { label: "Active leads", value: k.active, hint: "On the board, excluding cold / trash" },
    { label: "Waiting on ID", value: k.waitingId, hint: "Asked to verify ID, not yet verified" },
    { label: "Waiting on booking", value: k.waitingBooking, hint: "Holds a booking link, has not booked" },
    { label: "Awaiting showing", value: k.awaitingShowing, hint: "Booked a self-guided tour that has not happened yet" },
    { label: `Stuck > ${STUCK_DAYS} days`, value: k.stuck, hint: "Needs a call", warn: true },
  ];

  return (
    <section className={`space-y-4 transition-opacity ${refreshing ? "opacity-60" : ""}`} aria-busy={refreshing}>
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Lead pipeline</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Every tenant lead, where they are, and how long they&apos;ve been there. Click a card to see their journey, add a note to FUB, or call them from FUB.
          </p>
        </div>
        <Button variant="outline" size="sm" className="h-8 shrink-0" onClick={onRefresh} disabled={refreshing || !onRefresh}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          Refresh board
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {kpis.map((x) => (
          <div key={x.label} className="rounded-xl border border-gray-200 bg-white px-4 py-3 dark:border-gray-800 dark:bg-gray-900">
            <div className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{x.label}</div>
            <div className="mt-1 text-2xl font-bold tabular-nums text-gray-900 dark:text-gray-100">{x.value}</div>
            <div className={`text-xs ${x.warn && x.value > 0 ? "text-rose-600 dark:text-rose-400" : "text-gray-500 dark:text-gray-400"}`}>{x.hint}</div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-gray-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, property, phone…" className="h-8 w-60 pl-8 text-sm" />
        </div>
        <NativeSelect value={prop} onChange={(e) => setProp(e.target.value)} className="h-8 w-52 text-sm">
          <option value="">All properties</option>
          {properties.map((p) => <option key={p} value={p}>{p}</option>)}
        </NativeSelect>
        <NativeSelect value={src} onChange={(e) => setSrc(e.target.value)} className="h-8 w-44 text-sm">
          <option value="">All sources</option>
          {sources.map((s) => <option key={s} value={s}>{s}</option>)}
        </NativeSelect>
        {CHIPS.map((c) => {
          const on = chips.has(c.key);
          return (
            <button
              key={c.key}
              type="button"
              aria-pressed={on}
              onClick={() => setChips((prev) => { const n = new Set(prev); if (on) n.delete(c.key); else n.add(c.key); return n; })}
              className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                on
                  ? "border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                  : "border-gray-200 bg-white text-gray-600 hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300"
              }`}
            >
              {c.label}
            </button>
          );
        })}
      </div>

      <div className="grid auto-cols-[minmax(196px,1fr)] grid-flow-col gap-3 overflow-x-auto pb-2">
        {PIPELINE_COLUMNS.map((col) => {
          const cards = board.cards
            .filter((c) => c.column === col.key && visible(c))
            .sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
          const ages = cards.map((c) => c.ageDays).filter((a): a is number => a !== null);
          const avg = ages.length ? (ages.reduce((s, a) => s + a, 0) / ages.length).toFixed(1) : "–";
          return (
            <div key={col.key} className="flex min-h-[420px] flex-col rounded-xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900">
              <div className="border-b border-gray-200 px-3 pb-2.5 pt-3 dark:border-gray-800">
                <div className="flex items-center gap-2 text-[13px] font-bold text-gray-900 dark:text-gray-100">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: col.color }} />
                  {col.label}
                  <span className="ml-auto rounded-full bg-gray-100 px-2 text-xs font-medium text-gray-500 dark:bg-gray-800 dark:text-gray-400">{cards.length}</span>
                </div>
                <div className="mt-1 flex justify-between gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                  <span className="truncate" title={`FUB: ${col.fubLabel}`}>FUB: {col.fubLabel}</span>
                  <span className="shrink-0">avg {avg}d</span>
                </div>
              </div>
              <div className="flex max-h-[560px] flex-col gap-2 overflow-y-auto p-2.5">
                {cards.length === 0 ? (
                  <div className="p-1.5 text-xs text-gray-400">No leads</div>
                ) : (
                  cards.map((c) => (
                    <LeadCard key={c.personId} c={c} selected={selected?.personId === c.personId} onOpen={() => setSelected(c)} />
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-xs text-gray-500 dark:text-gray-400">
        Not on the board: {board.hidden.progressed} moved on (approved / housed), {board.hidden.otherStage} in non-tenant FUB stages,{" "}
        {board.hidden.oldCold} cold for more than 30 days, {board.hidden.tests} test contacts.
        {board.dataQuality.map((d) => <span key={d} className="block text-amber-700 dark:text-amber-400">{d}</span>)}
      </p>

      <LeadDrawer card={selected} canWrite={canWrite} onClose={() => setSelected(null)} />
    </section>
  );
}

function LeadCard({ c, selected, onOpen }: { c: PipelineCard; selected: boolean; onOpen: () => void }) {
  const live = c.column !== "cold" && c.column !== "app";
  const age = c.ageDays;
  const ageCls = !live || age === null ? "text-gray-400" : age > STUCK_DAYS ? "text-rose-600 dark:text-rose-400" : age > 1.5 ? "text-amber-600 dark:text-amber-400" : "text-gray-400";
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      title={`Placed here because ${c.reason}`}
      className={`cursor-pointer rounded-lg border bg-gray-50 p-2.5 transition hover:-translate-y-px hover:border-gray-300 dark:bg-gray-800/60 dark:hover:border-gray-600 ${
        selected ? "border-emerald-500 ring-1 ring-inset ring-emerald-500" : "border-gray-200 dark:border-gray-700"
      }`}
    >
      <div className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
        <span className="truncate">{c.name}</span>
        {c.showingToday && <span className="rounded-full bg-rose-100 px-1.5 text-[10px] font-medium text-rose-700 dark:bg-rose-950 dark:text-rose-300">today</span>}
      </div>
      <div className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">
        {c.property}
        {c.inquiries.length > 1 ? ` +${c.inquiries.length - 1}` : ""}
        {c.sources[0] ? ` · ${c.sources[0]}` : ""}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {c.applied && <span className="rounded-full border border-emerald-300 bg-emerald-50 px-1.5 text-[10px] text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">Application received</span>}
        {c.suppressed && <span className="rounded-full bg-gray-200 px-1.5 text-[10px] text-gray-700 dark:bg-gray-700 dark:text-gray-200">outreach stopped</span>}
        {c.fubUrl && (
          <a href={c.fubUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="text-[11px] text-blue-600 hover:underline dark:text-blue-400">
            FUB ↗
          </a>
        )}
        <span className={`ml-auto text-[11px] ${ageCls}`} title={`Days since ${c.ageAnchor}`}>
          {age === null ? "–" : `${age}d`} in stage
        </span>
      </div>
    </div>
  );
}

function LeadDrawer({ card, canWrite, onClose }: { card: PipelineCard | null; canWrite: boolean; onClose: () => void }) {
  const personId = card?.personId ?? "";
  // Notes and the draft are keyed to the person they belong to, so switching
  // cards shows a loading state instead of the previous lead's notes, without
  // resetting state inside the effect.
  const [loaded, setLoaded] = useState<{ id: string; notes: FubNote[] | null; error: string | null } | null>(null);
  const [draftState, setDraftState] = useState<{ id: string; text: string }>({ id: "", text: "" });
  const [saving, startSave] = useTransition();
  const notes = loaded?.id === personId ? loaded.notes : null;
  const notesError = loaded?.id === personId ? loaded.error : null;
  const draft = draftState.id === personId ? draftState.text : "";
  const setDraft = (text: string) => setDraftState({ id: personId, text });

  useEffect(() => {
    if (!personId) return;
    let cancelled = false;
    loadLeadNotes(personId).then((res) => {
      if (cancelled) return;
      if (!res.ok) setLoaded({ id: personId, notes: null, error: res.error });
      else if (!res.data.fubConfigured) setLoaded({ id: personId, notes: null, error: "FUB is not configured in this environment." });
      else setLoaded({ id: personId, notes: res.data.notes, error: null });
    });
    return () => { cancelled = true; };
  }, [personId]);

  const save = () => {
    const text = draft.trim();
    if (!text || !personId) return;
    const id = personId;
    startSave(async () => {
      const res = await addLeadNote({ personId: id, text });
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setLoaded((prev) => ({ id, notes: [res.data, ...(prev?.id === id ? prev.notes ?? [] : [])], error: null }));
      setDraftState({ id, text: "" });
      toast.success("Note saved to Follow Up Boss");
    });
  };

  const col = card ? COLUMN_BY_KEY[card.column] : null;

  return (
    <Sheet open={card !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-md">
        {card && col && (
          <>
            <SheetHeader className="border-b border-gray-200 p-5 dark:border-gray-800">
              <SheetTitle className="text-lg font-semibold">{card.name}</SheetTitle>
              <SheetDescription>
                {card.property}
                {card.phone ? ` · ${card.phone}` : ""}
                <br />
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: col.color }} />
                  {col.label}
                  {card.ageDays !== null ? ` · ${card.ageDays} days since ${card.ageAnchor}` : ""}
                </span>
                {card.fubStage && <><br />FUB stage: {card.fubStage}</>}
              </SheetDescription>
              {card.fubUrl && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <a
                    href={card.fubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
                    title="Opens the lead in Follow Up Boss, where the call button dials from the FUB number and records the call"
                  >
                    <Phone className="h-4 w-4" /> Call in FUB
                  </a>
                  <a
                    href={card.fubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
                  >
                    Open in Follow Up Boss <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              )}
            </SheetHeader>

            <div className="space-y-5 p-5">
              <div>
                <h4 className="mb-2 text-sm font-semibold text-gray-900 dark:text-gray-100">Journey</h4>
                {card.inquiries.length === 0 ? (
                  <p className="text-xs text-gray-500">No inquiry recorded in the sheets — this lead is on the board from their FUB stage only.</p>
                ) : (
                  card.inquiries.map((inq) => (
                    <div key={inq.propertyKey + inq.inquiredAt} className="mb-4">
                      {card.inquiries.length > 1 && (
                        <div className="mb-1 text-xs font-medium text-gray-600 dark:text-gray-300">{inq.propertyAddress || inq.propertyKey}</div>
                      )}
                      <ol className="ml-1.5 border-l-2 border-gray-200 pl-3.5 dark:border-gray-700">
                        <li className="relative mb-2.5 text-sm">
                          <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full bg-gray-400" />
                          Inquired{inq.source ? ` (${inq.source})` : ""}
                          <div className="text-[11px] text-gray-500">{fmtWhen(inq.inquiredAt)}</div>
                        </li>
                        {inq.journey.map((s) => (
                          <li key={s.label} className="relative mb-2.5 text-sm" title={s.title}>
                            <span
                              className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full"
                              style={{ background: s.state === "complete" ? "#22c55e" : s.state === "failed" ? "#f43f5e" : s.state === "stopped" ? "#64748b" : "#f59e0b" }}
                            />
                            {s.label} <span className="text-xs">{s.glyph}</span>
                            <div className="text-[11px] text-gray-500">{s.title}</div>
                          </li>
                        ))}
                        {inq.showingAt && (
                          <li className="relative mb-2.5 text-sm">
                            <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full" style={{ background: COLUMN_BY_KEY.await.color }} />
                            Showing
                            <div className="text-[11px] text-gray-500">{fmtWhen(inq.showingAt)}</div>
                          </li>
                        )}
                      </ol>
                    </div>
                  ))
                )}
                {card.flags.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 text-xs text-amber-700 dark:text-amber-400">
                    {card.flags.map((f) => <li key={f}>{f}</li>)}
                  </ul>
                )}
              </div>

              <div>
                <h4 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
                  <StickyNote className="h-4 w-4" /> Notes
                  <span className="text-xs font-normal text-gray-500">· from FUB</span>
                </h4>
                {notesError ? (
                  <p className="mb-2 text-xs text-rose-600">{notesError}</p>
                ) : notes === null ? (
                  <Skeleton className="mb-2 h-14" />
                ) : notes.length === 0 ? (
                  <p className="mb-2 text-xs text-gray-500">No notes yet.</p>
                ) : (
                  notes.map((n) => (
                    <div key={n.id} className="mb-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-800/60">
                      {n.subject && <div className="text-xs font-medium">{n.subject}</div>}
                      <div className="whitespace-pre-wrap break-words">{n.body}</div>
                      <div className="mt-1 text-[11px] text-gray-500">{[n.createdBy, fmtWhen(n.created)].filter(Boolean).join(" · ")}</div>
                    </div>
                  ))
                )}
                {canWrite ? (
                  <>
                    <Textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="Add a note — it's posted to this lead's FUB timeline"
                      className="min-h-20"
                      maxLength={5000}
                    />
                    <Button className="mt-2" onClick={save} disabled={saving || !draft.trim()}>
                      {saving ? "Saving…" : "Save note to FUB"}
                    </Button>
                  </>
                ) : (
                  <p className="text-xs text-gray-500">Your account is read-only, so notes cannot be added here.</p>
                )}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
