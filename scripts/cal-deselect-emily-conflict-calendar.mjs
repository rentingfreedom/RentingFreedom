#!/usr/bin/env node
// Removes Emily's Google calendar from the Cal.com ACCOUNT-level conflict
// calendars ("check for conflicts"). It was the only conflict calendar, so every
// event on it — including all-day events — blocked self-guided showings at every
// property (2026-11-06: an all-day event emptied the whole day).
//
//   node scripts/cal-deselect-emily-conflict-calendar.mjs              # dry run
//   node scripts/cal-deselect-emily-conflict-calendar.mjs --apply
//   node scripts/cal-deselect-emily-conflict-calendar.mjs --revert --apply
//
// Backup: n8n/BEFORE-cal-emily-conflict-deselect/selected-calendars.json
// (the exact entries removed; --revert re-adds them and refuses without it).
import fs from 'fs';
import path from 'path';

const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');
const TARGET = 'emilye@rentingfreedom.com';
const DIR = 'n8n/BEFORE-cal-emily-conflict-deselect';
const BACKUP = path.join(DIR, 'selected-calendars.json');

const env = Object.fromEntries(
  fs.readFileSync('.env.local', 'utf8').split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')]; }),
);
const KEY = env.CAL_COM_CLAUDE_API;
if (!KEY) throw new Error('CAL_COM_CLAUDE_API missing from .env.local');
const A = { Authorization: `Bearer ${KEY}` };

async function selectedEntries() {
  const r = await fetch('https://api.cal.com/v2/calendars', { headers: A });
  if (!r.ok) throw new Error(`GET /v2/calendars ${r.status}`);
  const j = await r.json();
  const out = [];
  for (const cc of j.data?.connectedCalendars || []) {
    for (const cal of cc.calendars || []) {
      // SelectedCalendar.integration is the per-calendar value ("google_calendar"),
      // NOT the credential's app slug ("google-calendar") — the slug 404s.
      if (cal.isSelected) out.push({ integration: cal.integration, credentialId: cc.credentialId, externalId: cal.externalId });
    }
  }
  return out;
}

const before = await selectedEntries();
console.log('[cal-conflict] currently selected:', JSON.stringify(before));

if (REVERT) {
  if (!fs.existsSync(BACKUP)) throw new Error(`refusing --revert: ${BACKUP} missing`);
  const saved = JSON.parse(fs.readFileSync(BACKUP, 'utf8'));
  const todo = saved.filter((s) => !before.some((b) => b.credentialId === s.credentialId && b.externalId === s.externalId));
  console.log('[cal-conflict] to re-add:', JSON.stringify(todo));
  if (!APPLY) { console.log('dry run — pass --apply'); process.exit(0); }
  for (const s of todo) {
    const r = await fetch('https://api.cal.com/v2/selected-calendars', {
      method: 'POST', headers: { ...A, 'Content-Type': 'application/json' }, body: JSON.stringify(s),
    });
    console.log('[cal-conflict] POST', s.credentialId, s.externalId, r.status);
    if (!r.ok) { console.error(await r.text()); process.exitCode = 1; }
  }
} else {
  const todo = before.filter((b) => b.externalId === TARGET);
  const others = before.filter((b) => b.externalId !== TARGET);
  console.log('[cal-conflict] to remove:', JSON.stringify(todo));
  console.log('[cal-conflict] left selected after:', JSON.stringify(others));
  if (!todo.length) { console.log('nothing to do (already removed)'); process.exit(0); }
  if (!APPLY) { console.log('dry run — pass --apply'); process.exit(0); }
  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(BACKUP)) fs.writeFileSync(BACKUP, JSON.stringify(todo, null, 2));
  for (const s of todo) {
    const qs = new URLSearchParams({ integration: s.integration, externalId: s.externalId, credentialId: String(s.credentialId) });
    const r = await fetch(`https://api.cal.com/v2/selected-calendars?${qs}`, { method: 'DELETE', headers: A });
    console.log('[cal-conflict] DELETE', s.credentialId, s.externalId, r.status);
    if (!r.ok) { console.error(await r.text()); process.exitCode = 1; }
  }
}

const after = await selectedEntries();
console.log('[cal-conflict] re-read, selected now:', JSON.stringify(after));
