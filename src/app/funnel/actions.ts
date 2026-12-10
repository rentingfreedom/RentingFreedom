"use server";

/**
 * Server Functions for the Lead Pipeline section of /funnel.
 *
 * Server Functions are reachable by direct POST, so every one re-checks the
 * caller (Next.js data-security guidance). Reads need a signed-in user, the
 * same bar as GET /api/metrics/funnel (the board carries names and phones);
 * writing a FUB note needs `admin` or `user`, the same bar as stopping
 * outreach — `viewer` is read-only.
 */

import { z } from "zod";
import { getAuthedUser } from "@/lib/auth/roles";
import { getLeadPipeline } from "@/lib/google/pipeline-repository";
import { createPersonNote, fetchPersonNotes, isConfigured, type FubNote } from "@/lib/fub/client";
import type { PipelineBoard } from "@/lib/pipeline/board";

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

const msg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

export async function loadLeadPipeline(force = false): Promise<ActionResult<PipelineBoard>> {
  const user = await getAuthedUser();
  if (!user) return { ok: false, error: "Sign in to view the lead pipeline." };
  try {
    return { ok: true, data: await getLeadPipeline({ force: Boolean(force) }) };
  } catch (err) {
    console.error("[pipeline] load failed:", err);
    return { ok: false, error: msg(err, "Failed to load the lead pipeline.") };
  }
}

const personId = z.string().trim().regex(/^\d+$/, "Invalid person id");

export async function loadLeadNotes(id: string): Promise<ActionResult<{ notes: FubNote[]; fubConfigured: boolean }>> {
  const user = await getAuthedUser();
  if (!user) return { ok: false, error: "Sign in to view notes." };
  const parsed = personId.safeParse(id);
  if (!parsed.success) return { ok: false, error: "Invalid person id." };
  if (!isConfigured()) return { ok: true, data: { notes: [], fubConfigured: false } };
  try {
    return { ok: true, data: { notes: await fetchPersonNotes(parsed.data, 10), fubConfigured: true } };
  } catch (err) {
    console.warn(`[pipeline] notes read for ${parsed.data} failed:`, msg(err, ""));
    return { ok: false, error: msg(err, "Could not load notes from FUB.") };
  }
}

const noteSchema = z.object({
  personId,
  text: z.string().trim().min(1, "Note is empty.").max(5000, "Note is too long (5000 characters max)."),
});

export async function addLeadNote(input: { personId: string; text: string }): Promise<ActionResult<FubNote>> {
  const user = await getAuthedUser();
  if (!user) return { ok: false, error: "Sign in to add notes." };
  if (user.role !== "admin" && user.role !== "user") {
    return { ok: false, error: "Your account is read-only, so it cannot add notes." };
  }
  const parsed = noteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

  // FUB attributes API notes to the API key's owner, so the real author goes
  // in the note. This line is the audit trail; no sheet row is written (that
  // would cost two Sheets requests per note against the shared quota).
  const body = `${parsed.data.text}\n\n— ${user.actorLabel}, via the Renting Freedom dashboard`;
  try {
    const note = await createPersonNote(parsed.data.personId, "Dashboard note", body);
    console.log(`[pipeline] note ${note.id} added to FUB person ${parsed.data.personId} by ${user.actorLabel}`);
    return { ok: true, data: note };
  } catch (err) {
    console.error(`[pipeline] note write for ${parsed.data.personId} failed:`, err);
    return { ok: false, error: msg(err, "Could not save the note to FUB.") };
  }
}
