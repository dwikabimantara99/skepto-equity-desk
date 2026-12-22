// Rival scanner: reads public windows (900s delay) and writes thresholds.json
// with the return needed for places 25 / 10 / 3 among on-track-valid rivals.
// v2: gates.* field paths (audit fix), own handle excluded, atomic write,
// fetch timeouts, q25 = 0 while fewer than 25 valid rivals exist.
import { writeFileSync, appendFileSync, renameSync } from 'node:fs';

const FROM = '2026-12-21T21:14:00Z';
const TO = '2026-12-23T03:44:00Z';
const OUT = process.env.THRESH_PATH || './thresholds.json';
const OWN = process.env.OWN_HANDLE || 'skepto-equity-desk';

function log(...a) {
  const line = new Date().toISOString() + ' scanner ' + a.join(' ');
  console.log(line);
  try { appendFileSync('./scanner.log', line + '\n'); } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJson(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (r.status === 429) { await sleep(Math.min(30, Number(r.headers.get('retry-after') || '10')) * 1000); continue; }
      if (!r.ok) return null;
      return await r.json();
    } catch { await sleep(1000); }
  }
  return null;
}

async function scanOnce() {
  const board = await getJson('https://make.fun/api/competitions/predicted-stocks-race-01/leaderboard');
  const entries = board?.entries || board?.leaderboard || [];
  const handles = [];
  for (const e of entries) {
    const m = String(e.entry_link_url || '').match(/predicted\.gg\/a\/([^/?#]+)/);
    if (m && m[1] !== OWN) handles.push(m[1]);
  }
  log('entries', entries.length, 'handles', handles.length);
  const valid = [];
  let scanned = 0;
  for (const h of handles) {
    const w = await getJson(`https://api.predicted.gg/v1/agents/${h}/window?from=${FROM}&to=${TO}&class=stock`);
    scanned++;
    const g = w?.gates, s = w?.summary;
    if (g && s) {
      const fills = g.window_fills ?? 0;
      const tagged = g.tagged_orders ?? 0;
      const accepted = g.orders_accepted ?? 0;
      const ooc = g.out_of_class_fills ?? 0;
      const ret = s.total_return != null ? Number(s.total_return) : null;
      if (fills >= 10 && accepted > 0 && tagged / accepted >= 0.8 && ooc === 0 && ret != null) {
        valid.push({ handle: h, ret, fills });
      }
    }
    if (scanned % 5 === 0) await sleep(1000); // pace <= ~5 req/s
  }
  valid.sort((a, b) => b.ret - a.ret);
  // With fewer than n valid rivals the binding gate is MPPM > 0, i.e. ret > 0.
  const at = n => valid.length >= n ? valid[n - 1].ret : 0;
  const out = {
    ts: new Date().toISOString(), scanned, validCount: valid.length,
    q1: at(1), q3: at(3), q10: at(10), q25: at(25),
    top: valid.slice(0, 30),
  };
  writeFileSync(OUT + '.tmp', JSON.stringify(out, null, 2));
  renameSync(OUT + '.tmp', OUT);
  log('valid', valid.length, 'q25', out.q25, 'q10', out.q10, 'q3', out.q3, 'q1', out.q1);
  return out;
}

while (true) {
  try { await scanOnce(); } catch (e) { log('error', String(e)); }
  await sleep(10 * 60 * 1000);
}
