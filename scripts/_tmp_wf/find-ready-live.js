
const now = Date.now();
const twoHours = 2 * 60 * 60 * 1000;
const oneHour = 60 * 60 * 1000;
const rows = $input.all().map(i => i.json);

// ACCESS_CODE_TWO_WINDOW_MARKER (item 3, 2026-09-28): the code now goes out at T-2h AND
// T-1h, reusing the same Populife code both times. A row can be "ready"
// twice -- once per window -- so `status` alone can no longer gate it:
// 'code_sent' (the first window already fired) must still match if the
// second window is due. code_sent_2h_at / code_sent_1h_at track which
// window has actually fired; status/access_code/code_sent_at keep their
// EXISTING meaning (stamped on the FIRST send) for every other reader.
function windowsDue(r) {
  const showingMs = new Date(r.showing_time).getTime();
  const need2h = !String(r.code_sent_2h_at ?? '').trim() && showingMs <= now + twoHours;
  const need1h = !String(r.code_sent_1h_at ?? '').trim() && showingMs <= now + oneHour;
  return { need2h, need1h };
}

const ready = rows.filter(r => {
  if (!['scheduled', 'code_sent'].includes(String(r.status ?? '').trim())) return false;
  if (!r.showing_time) return false;
  const showingMs = new Date(r.showing_time).getTime();
  if (showingMs < now) return false; // never fire for a showing already in the past
  const { need2h, need1h } = windowsDue(r);
  return need2h || need1h;
});

if (ready.length === 0) return [{ json: { hasReady: false } }];
return ready.map(r => ({ json: { ...r, ...windowsDue(r), hasReady: true } }));
