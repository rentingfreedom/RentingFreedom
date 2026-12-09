/**
 * Shared plumbing for the AWAITING_SHOWING_STAGE_MARKER scripts
 * (docs/scope-awaiting-showings-stage.md). Same discipline as every builder in
 * this repo: exact-once text edits, refuse on drift, first-capture backup in its
 * own BEFORE- directory, re-fetch after PUT and assert only the intended nodes
 * changed (gotcha 22), settings filtered to the PUT whitelist.
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, "..");
const envPath = resolve(ROOT, ".env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const k = t.slice(0, i).trim();
    if (!process.env[k]) process.env[k] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
}
const KEY = process.env.N8N_API_KEY;
const BASE = "https://automation.rentingfreedom.com/api/v1";
const ALLOWED_SETTINGS = new Set(["executionOrder", "saveManualExecutions", "callerPolicy", "errorWorkflow", "timezone"]);

export const APPLY = process.argv.includes("--apply");
export const REVERT = process.argv.includes("--revert");

export async function n8n(path, opts = {}) {
  if (!KEY) throw new Error("N8N_API_KEY missing from .env.local");
  const r = await fetch(BASE + path, {
    ...opts,
    headers: { "X-N8N-API-KEY": KEY, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
}

export async function getWorkflow(id) {
  const r = await n8n(`/workflows/${id}`);
  if (r.status >= 300) throw new Error(`GET workflow ${id}: ${r.status}`);
  return r.body;
}

export async function putWorkflow(wf) {
  const settings = Object.fromEntries(Object.entries(wf.settings || {}).filter(([k]) => ALLOWED_SETTINGS.has(k)));
  return n8n(`/workflows/${wf.id}`, {
    method: "PUT",
    body: JSON.stringify({ name: wf.name, nodes: wf.nodes, connections: wf.connections, settings, staticData: wf.staticData ?? null }),
  });
}

export function assertParses(name, code) {
  try { new Function(`return async function __n8n() {\n${code}\n}`); }
  catch (e) { throw new Error(`${name}: patched jsCode does not parse: ${e.message}`); }
}

/** Replace `find` with `replace` exactly once in `code`; throws otherwise. */
export function editOnce(nodeName, code, find, replace) {
  const n = code.split(find).length - 1;
  if (n !== 1) throw new Error(`${nodeName}: expected anchor exactly once, found ${n}: ${JSON.stringify(find.slice(0, 80))}`);
  return code.replace(find, replace);
}

export function backupDir(name) {
  const d = resolve(ROOT, "n8n", name);
  mkdirSync(d, { recursive: true });
  return d;
}

/** First capture wins — never overwrite older revert data. */
export function writeBackupOnce(dir, wf) {
  const p = resolve(dir, `${wf.id}.json`);
  if (!existsSync(p)) writeFileSync(p, JSON.stringify(wf, null, 2));
  return p;
}

/**
 * PUT `next` (a mutated copy of `before`), then re-fetch and assert that only the
 * nodes named in `changed` differ, connections match `expectConnections`
 * (defaults to before's), active and errorWorkflow are preserved.
 */
export async function putAndVerify(before, next, changed, expectConnections) {
  const fresh = await getWorkflow(before.id);
  if (fresh.updatedAt !== before.updatedAt) {
    throw new Error(`workflow ${before.id} changed while patching (${before.updatedAt} -> ${fresh.updatedAt}); re-run`);
  }
  const put = await putWorkflow(next);
  const after = await getWorkflow(before.id);
  const problems = [];
  if (put.status >= 300) problems.push(`PUT ${put.status}: ${put.body?.message ?? ""}`);
  if (after.active !== before.active) problems.push(`active ${before.active} -> ${after.active}`);
  if ((after.settings?.errorWorkflow ?? "") !== (before.settings?.errorWorkflow ?? "")) problems.push("errorWorkflow changed");
  const wantConn = JSON.stringify(expectConnections ?? before.connections);
  if (JSON.stringify(after.connections) !== wantConn) problems.push("connections not as expected");
  const nextBy = new Map(next.nodes.map((n) => [n.name, n]));
  const afterBy = new Map(after.nodes.map((n) => [n.name, n]));
  const beforeBy = new Map(before.nodes.map((n) => [n.name, n]));
  for (const [name, n] of nextBy) {
    const a = afterBy.get(name);
    if (!a) { problems.push(`node missing after PUT: ${name}`); continue; }
    if (changed.has(name)) {
      if (JSON.stringify(a.parameters) !== JSON.stringify(n.parameters)) problems.push(`${name}: parameters not as sent`);
    } else if (beforeBy.has(name) && JSON.stringify(a) !== JSON.stringify(beforeBy.get(name))) {
      problems.push(`non-target node changed: ${name}`);
    }
  }
  if (after.nodes.length !== next.nodes.length) problems.push(`node count ${after.nodes.length} != ${next.nodes.length}`);
  return { problems, after };
}
