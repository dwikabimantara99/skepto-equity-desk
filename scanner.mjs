// Rival scanner: reads public windows (900s delay) and writes thresholds.json
// with the return needed for places 25 / 10 / 3 among on-track-valid rivals.
import { writeFileSync, appendFileSync } from 'node:fs';

const FROM = '2026-12-21T21:14:00Z';
const TO = '2026-12-23T03:44:00Z';
const OUT = process.env.THRESH_PATH || './thresholds.json';

function log(...a) {
  const line = new Date().toISOString() + ' scanner ' + a.join(' ');
  console.log(line);
  try { appendFileSync('./scanner.log', line + '\n'); } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJson(url) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url);
    if (r.status === 429) { await sleep(Number(r.headers.get('retry-after') || '10') * 1000); continue; }
    if (!r.ok) return null;
    return r.json();
  }
  return null;
}

async function scanOnce() {
  const board = await getJson('https://make.fun/api/competitions/predicted-stocks-race-01/leaderboard');
  const entries = board?.entries || board?.leaderboard || [];
  const handles = [];
  for (const e of entries) {
    const url = e.entry_link_url || e.entryLinkUrl || '';
    const m = String(url).match(/predicted\.gg\/a\/([^/?#]+)/);
    if (m) handles.push(m[1]);
  }
  log('entries', entries.length, 'handles', handles.length);
  const valid = [];
  let scanned = 0;
  for (const h of handles) {
    const w = await getJson(`https://api.predicted.gg/v1/agents/${h}/window?from=${FROM}&to=${TO}&class=stock`);
    scanned++;
    const s = w?.summary || w;
    if (!s) continue;
    const fills = s.window_fills ?? s.fills ?? 0;
    const tagged = s.tagged_orders ?? 0;
    const accepted = s.orders_accepted ?? 0;
    const ooc = s.out_of_class_fills ?? 0;
    const ret = s.total_return ?? s.return_pct ?? null;
    if (fills >= 10 && accepted > 0 && tagged / accepted >= 0.8 && ooc === 0 && ret != null) {
      valid.push({ handle: h, ret: Number(ret), fills });
    }
    if (scanned % 5 === 0) await sleep(1000); // pace <= ~5 req/s
  }
  valid.sort((a, b) => b.ret - a.ret);
  const at = n => valid.length >= n ? valid[n - 1].ret : (valid.at(-1)?.ret ?? 0);
  const out = {
    ts: new Date().toISOString(), scanned, validCount: valid.length,
    q1: at(1), q3: at(3), q10: at(10), q25: at(25),
    top: valid.slice(0, 30),
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  log('valid', valid.length, 'q25', out.q25, 'q10', out.q10, 'q3', out.q3, 'q1', out.q1);
  return out;
}

while (true) {
  try { await scanOnce(); } catch (e) { log('error', String(e)); }
  await sleep(10 * 60 * 1000);
}
