// Rival scanner v3: parallel batches, full gate filter, strict+active
// thresholds. Public windows carry a 900s venue delay.
import { writeFileSync, appendFileSync, renameSync } from 'node:fs';

const FROM = '2026-12-21T21:14:00Z';
const TO = '2026-12-23T03:44:00Z';
const OUT = process.env.THRESH_PATH || './thresholds.json';
const OWN = 'skepto-equity-desk';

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
  const handles = [...new Set(entries
    .map(e => String(e.entry_link_url || '').match(/predicted\.gg\/a\/([^/?#]+)/)?.[1])
    .filter(h => h && h !== OWN))];
  log('entries', entries.length, 'handles', handles.length);
  const strict = [], active = [];
  for (let i = 0; i < handles.length; i += 5) {
    await Promise.all(handles.slice(i, i + 5).map(async h => {
      const w = await getJson(`https://api.predicted.gg/v1/agents/${h}/window?from=${FROM}&to=${TO}&class=stock`);
      const g = w?.gates, s = w?.summary;
      if (!g || !s) return;
      if (w.agent?.status === 'gone') return;
      if (g.out_of_class_fills !== 0 || (g.liquidations ?? 0) !== 0 || (g.pre_window_fills ?? 0) !== 0) return;
      if (!(g.orders_accepted > 0) || g.tagged_orders / g.orders_accepted < 0.8) return;
      const ret = s.total_return != null ? Number(s.total_return) : null;
      if (ret == null || !Number.isFinite(ret)) return;
      if (g.window_fills >= 10) { strict.push(ret); active.push(ret); }
      else if (g.window_fills >= 1) active.push(ret);
    }));
    await sleep(1000); // 5 req/s pace
  }
  strict.sort((a, b) => b - a);
  active.sort((a, b) => b - a);
  const at = (arr, n) => arr.length >= n ? arr[n - 1] : 0;
  const out = {
    ts: new Date().toISOString(),
    strictCount: strict.length, activeCount: active.length,
    q25_strict: at(strict, 25),
    q25_active: at(active, 25), q10_active: at(active, 10),
    q3_active: at(active, 3), q1_active: at(active, 1),
  };
  writeFileSync(OUT + '.tmp', JSON.stringify(out, null, 2));
  renameSync(OUT + '.tmp', OUT);
  log('strict', out.strictCount, 'active', out.activeCount,
      'q25_strict', out.q25_strict, 'q25_active', out.q25_active);
  return out;
}

while (true) {
  try { await scanOnce(); } catch (e) { log('error', String(e)); }
  await sleep(5 * 60 * 1000);
}
