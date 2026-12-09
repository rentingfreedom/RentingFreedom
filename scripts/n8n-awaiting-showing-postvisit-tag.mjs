#!/usr/bin/env node
/**
 * APPLICATION_TAG_MARKER — post-visit showing follow-ups are stopped by a FUB
 * TAG ("Application Received"), not only by the stage. Rollout step 3 of
 * docs/scope-awaiting-showings-stage.md.
 *
 *   node scripts/n8n-awaiting-showing-postvisit-tag.mjs                  # dry run
 *   node scripts/n8n-awaiting-showing-postvisit-tag.mjs --apply
 *   node scripts/n8n-awaiting-showing-postvisit-tag.mjs --revert --apply
 *   node scripts/n8n-awaiting-showing-postvisit-tag.mjs --emit-js <dir>  # patched code, no network write
 *
 * WHY: once a booking moves a lead to "Tenants Awaiting Showing" and the tour
 * moves them on to "Potential Tenant with Applications", the stage no longer
 * means "applied". Client decision 2026-12-09: toured leads WITHOUT the tag
 * still get the day 1/2/3 "still interested? apply here" messages; leads WITH
 * it do not.
 *
 * Cal Cron Poll (3hGnl6mPnu2AMbZ1), two Code nodes, no wiring change:
 *   Find Due Notifications  emits `stage_suppress_tags` (from the new Settings
 *                           key postvisit_suppress_tags) on post-visit,
 *                           FUB-checked showing steps only.
 *   Check Stage Verdict     after the stage test passes, skips the step when
 *                           the live FUB person carries any of those tags.
 *                           Reason `tag_suppressed:<tag>`; same Mark Step
 *                           Skipped (Stage) path and `skipped_stage_gate`
 *                           sentinel as stage_not_allowed, so it is already in
 *                           the resolved allowlist.
 *
 * Inert until a lead actually carries the tag: no one does today. Widening
 * postvisit_followup_stages is a separate Settings step
 * (awaiting-showing-settings.mjs --phase postvisit), run after the tag backfill.
 * FUB - Get Person (Stage) already fetches fields=allFields, which includes
 * tags, so this costs no extra call.
 * Backup n8n/BEFORE-awaiting-showing-postvisit-tag/ (first capture kept).
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { APPLY, REVERT, getWorkflow, assertParses, editOnce, backupDir, writeBackupOnce, putAndVerify } from "./lib-awaiting-showing-n8n.mjs";

const WF = "3hGnl6mPnu2AMbZ1";
const MARKER = "APPLICATION_TAG_MARKER";
const FIND = "Find Due Notifications";
const VERDICT = "Check Stage Verdict";
const emitIdx = process.argv.indexOf("--emit-js");
const EMIT = emitIdx > -1 ? process.argv[emitIdx + 1] : null;

export function patchFind(code) {
  if (code.includes(MARKER)) return code;
  let c = editOnce(FIND, code,
    "const POSTVISIT_STAGES = parseStages(settings.postvisit_followup_stages);",
    "const POSTVISIT_STAGES = parseStages(settings.postvisit_followup_stages);\n" +
    `// ${MARKER}: tags that stop a showing's post-visit follow-ups (the lead\n` +
    "// already applied). Compared lowercased, like the stage lists. Empty = none.\n" +
    "const POSTVISIT_SUPPRESS_TAGS = parseStages(settings.postvisit_suppress_tags);");
  c = editOnce(FIND, c,
    "      stage_check: stageCheck, stage_allowed: stageAllowed,",
    "      stage_check: stageCheck, stage_allowed: stageAllowed,\n" +
    `      // ${MARKER}: only a FUB-checked post-visit step is tag-gated.\n` +
    "      stage_suppress_tags: (stageCheck === 'fub' && rule.anchor === 'end') ? POSTVISIT_SUPPRESS_TAGS : [],");
  return c;
}

export function patchVerdict(code) {
  if (code.includes(MARKER)) return code;
  return editOnce(VERDICT, code,
    "if (allowed.includes(stage.toLowerCase())) return out('send', 'stage_allowed', stage);",
    "if (!allowed.includes(stage.toLowerCase())) return out('skip', 'stage_not_allowed', stage);\n" +
    `// ${MARKER}: a lead who already applied ("Application Received") gets no\n` +
    "// post-visit \"apply here\" follow-ups. Only post-visit steps carry the list.\n" +
    "const suppressTags = Array.isArray(d.stage_suppress_tags) ? d.stage_suppress_tags : [];\n" +
    "const personTags = (Array.isArray(resp.tags) ? resp.tags : []).map((t) => String(t).trim().toLowerCase());\n" +
    "const tagHit = suppressTags.find((t) => personTags.includes(t));\n" +
    "if (tagHit) return out('skip', 'tag_suppressed:' + tagHit, stage);\n" +
    "return out('send', 'stage_allowed', stage);");
}

async function main() {
  const live = await getWorkflow(WF);
  console.log(`${live.name} (${WF}) active=${live.active} updatedAt=${live.updatedAt}`);
  const next = structuredClone(live);
  const by = new Map(next.nodes.map((n) => [n.name, n]));
  for (const n of [FIND, VERDICT]) if (!by.get(n)?.parameters?.jsCode) throw new Error(`missing Code node ${n}`);
  // Precondition: the verdict node must re-emit Build Message's item (gotcha 19)
  // and Build Message must spread the due item, or stage_suppress_tags never arrives.
  if (!by.get(VERDICT).parameters.jsCode.includes("$('Build Message').item.json")) throw new Error(`${VERDICT} no longer reads $('Build Message').item.json; refusing`);
  if (!by.get("Build Message").parameters.jsCode.includes("...d,")) throw new Error("Build Message no longer spreads ...d; refusing");
  const dir = backupDir("BEFORE-awaiting-showing-postvisit-tag");

  if (REVERT) {
    const bp = resolve(dir, `${WF}.json`);
    if (!existsSync(bp)) throw new Error(`no backup at ${bp}`);
    const saved = new Map(JSON.parse(readFileSync(bp, "utf8")).nodes.map((n) => [n.name, n.parameters.jsCode]));
    const changed = new Set();
    for (const n of [FIND, VERDICT]) if (by.get(n).parameters.jsCode.includes(MARKER)) { by.get(n).parameters.jsCode = saved.get(n); changed.add(n); }
    if (!changed.size) { console.log("not patched; nothing to revert"); return; }
    if (!APPLY) { console.log(`dry run: would restore ${[...changed].join(", ")}`); return; }
    const { problems } = await putAndVerify(live, next, changed);
    if (problems.length) throw new Error(problems.join("; "));
    console.log("✓ reverted and re-verified"); return;
  }

  const f = patchFind(by.get(FIND).parameters.jsCode);
  const v = patchVerdict(by.get(VERDICT).parameters.jsCode);
  assertParses(FIND, f); assertParses(VERDICT, v);
  const changed = new Set();
  if (f !== by.get(FIND).parameters.jsCode) { by.get(FIND).parameters.jsCode = f; changed.add(FIND); }
  if (v !== by.get(VERDICT).parameters.jsCode) { by.get(VERDICT).parameters.jsCode = v; changed.add(VERDICT); }
  if (EMIT) {
    mkdirSync(EMIT, { recursive: true });
    writeFileSync(resolve(EMIT, "find-due-notifications.js"), f);
    writeFileSync(resolve(EMIT, "check-stage-verdict.js"), v);
    console.log(`emitted patched code to ${EMIT}`); return;
  }
  if (!changed.size) { console.log("✓ already applied"); return; }
  console.log(`would patch: ${[...changed].join(", ")}`);
  if (!APPLY) { console.log("dry run. Re-run with --apply."); return; }
  console.log(`backup -> ${writeBackupOnce(dir, live)}`);
  const { problems } = await putAndVerify(live, next, changed);
  if (problems.length) { console.error("✗ " + problems.join("; ") + "\n  Re-fetch before assuming nothing was saved (gotcha 22)."); process.exitCode = 1; return; }
  console.log(`✓ patched ${[...changed].join(", ")} and re-verified (active, errorWorkflow, connections, other nodes unchanged)`);
}

main().catch((e) => { console.error("✗", e.message); process.exitCode = 1; });
