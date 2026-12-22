// Skepto Equity Desk — live race bot for predicted-stocks-race-01.
// One NYSE session, tournament sizing, adaptive lock-in/chase controller.
// Node 22 stdlib only. v2: adversarial-audit fixes (positions schema,
// fetch timeouts, entry/flatten verification, lock-in floor, chase cap,
// stale-feed fallback, no fractional short leg).
import { readFileSync, writeFileSync, existsSync, renameSync, appendFileSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8 || 'dev00000';
const STATE_PATH = process.env.STATE_PATH || './state.json';
const THRESH_PATH = process.env.THRESH_PATH || './thresholds.json';
const LOG_PATH = process.env.LOG_PATH || './bot.log';
const SIGMA_TARGET = Number(process.env.SIGMA_TARGET_PCT || '0.9'); // %/day
const GROSS_MAX = Number(process.env.GROSS_MAX || '0.8');
const HARD_STOP = Number(process.env.HARD_STOP_PCT || '-2.5');
const START_EQUITY = 100000;

if (!KEY) { console.error('CT_API_KEY missing'); process.exit(1); }

function log(...a) {
  const line = new Date().toISOString() + ' ' + a.join(' ');
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { seq: 0, entered: false, direction: 0, flat: false, gross: 0, chased: false };
}
function saveState(s) {
  const tmp = STATE_PATH + '.tmp';
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, STATE_PATH);
}
const state = loadState();

async function api(path, opts = {}, retries429 = 3) {
  let r;
  try {
    r = await fetch(API + path, {
      ...opts,
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
  } catch (e) {
    log('api error', path, String(e).slice(0, 120));
    return { status: 0, json: null, text: String(e) };
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (r.status === 429 && retries429 > 0) {
    const wait = Math.min(30, Number(r.headers.get('retry-after') || '5'));
    log('429 backoff', wait);
    await sleep(wait * 1000);
    return api(path, opts, retries429 - 1);
  }
  return { status: r.status, json, text };
}

// ---- price feed: Yahoo 1m bars (venue serves no quotes) ----
async function yahooBars(symbol) {
  for (const h of ['query1', 'query2']) {
    try {
      const url = `https://${h}.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1m&range=1d&includePrePost=false`;
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) continue;
      const j = await r.json();
      const res = j.chart?.result?.[0];
      if (!res) continue;
      const ts = res.timestamp || [];
      const q = res.indicators?.quote?.[0] || {};
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        if (q.close?.[i] == null) continue;
        bars.push({ t: ts[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume?.[i] || 0 });
      }
      if (bars.length) return bars;
    } catch {}
  }
  return [];
}
function vwap(bars) {
  let pv = 0, vv = 0;
  for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; }
  return vv > 0 ? pv / vv : (bars.at(-1)?.c ?? null);
}
function etMinutesOf(tsMs) {
  const et = new Date(new Date(tsMs).toLocaleString('en-US', { timeZone: 'America/New_York' }));
  return et.getHours() * 60 + et.getMinutes();
}

// ---- orders ----
async function sendOrder(body) {
  state.seq += 1;
  saveState(state); // persist seq BEFORE send: idempotency safety
  const id = `mf1.${COMMIT8}.${state.seq}`;
  const full = { client_order_id: id, asset_class: 'stock', time_in_force: 'day', ...body };
  for (let attempt = 0; attempt < 4; attempt++) {
    const { status, json, text } = await api('/v1/orders', { method: 'POST', body: JSON.stringify(full) });
    log('order', id, full.symbol, full.side, full.notional || full.qty, '->', status, json?.order?.status || text.slice(0, 120));
    if (status === 202 || status === 200) return true;
    if (status === 503 || status === 0) { await sleep(2000); continue; }
    return false;
  }
  return false;
}
async function positions() {
  const { json } = await api('/v1/positions');
  const list = json?.items || json?.positions || [];
  return Array.isArray(list) ? list.filter(p => Number(p.qty) !== 0) : [];
}
async function equity() {
  const { json } = await api('/v1/account');
  const dom = (json?.domains || []).find(d => d.domain === 'equities_options');
  if (!dom) { log('WARN equities_options domain missing'); return START_EQUITY; }
  return Number(dom.domain_equity || START_EQUITY);
}

// Basket. Long: QQQ 55% + TQQQ 45% (blended sigma ~2.28%/day at gross 1).
// Short: SQQQ only, 62% weight (sigma ~2.23%/day at gross 1) — avoids an
// unproven fractional-notional short leg on the venue.
function basket(direction, gross) {
  const total = START_EQUITY * gross;
  if (direction > 0) return [
    { symbol: 'QQQ', side: 'buy', notional: total * 0.55, slices: 6 },
    { symbol: 'TQQQ', side: 'buy', notional: total * 0.45, slices: 6 },
  ];
  return [{ symbol: 'SQQQ', side: 'buy', notional: total * 0.62, slices: 10 }];
}
async function enterSliced(direction, gross, isChase = false) {
  if (!isChase) { // record intent BEFORE first slice: crash != double entry
    state.entered = true; state.direction = direction; state.gross = gross;
    saveState(state);
  }
  let accepted = 0, sent = 0;
  for (const leg of basket(direction, gross)) {
    const slices = isChase ? Math.max(2, Math.round(leg.slices / 3)) : leg.slices;
    for (let i = 0; i < slices; i++) {
      sent++;
      if (await sendOrder({ symbol: leg.symbol, side: leg.side, type: 'market', notional: String(Math.round(leg.notional / slices)) })) accepted++;
      await sleep(700);
    }
  }
  log('entry accepted', accepted, '/', sent, 'direction', direction, 'gross', gross.toFixed(3), isChase ? '(chase)' : '');
  if (!isChase && accepted === 0) { // nothing landed: allow retry next tick
    state.entered = false; state.direction = 0; state.gross = 0; saveState(state);
  }
  if (isChase) { state.gross = (state.gross || 0) + gross; saveState(state); }
  return accepted;
}
async function flattenSliced(slices = 4) {
  for (let round = 0; round < 5; round++) {
    const pos = await positions();
    if (!pos.length) { state.flat = true; saveState(state); log('flat verified, positions empty'); return true; }
    for (const p of pos) {
      const qty = Number(p.qty);
      const side = qty > 0 ? 'sell' : 'buy';
      const per = Math.abs(qty) / slices;
      for (let i = 0; i < slices; i++) {
        const q = i === slices - 1 ? String(Math.abs(qty) - per * (slices - 1)) : String(per);
        const ok = await sendOrder({ symbol: p.symbol, side, type: 'market', qty: q });
        if (!ok && p.mark_price) { // after-hours fallback: limit + extended_hours
          const px = Number(p.mark_price) * (side === 'sell' ? 0.98 : 1.02);
          await sendOrder({ symbol: p.symbol, side, type: 'limit', qty: q, limit_price: px.toFixed(2), extended_hours: true });
        }
        await sleep(700);
      }
    }
    await sleep(5000);
  }
  const left = await positions();
  log('flatten incomplete, positions left', left.length);
  if (!left.length) { state.flat = true; saveState(state); return true; }
  return false;
}

function thresholds() {
  try { return JSON.parse(readFileSync(THRESH_PATH, 'utf8')); }
  catch { return { q25: 0.003, q10: 0.006, q3: 0.012 }; }
}
function etMinutes(now = new Date()) {
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  return et.getHours() * 60 + et.getMinutes();
}

async function main() {
  log('bot start v2 commit8', COMMIT8, 'sigma target', SIGMA_TARGET, 'gross max', GROSS_MAX);
  while (true) {
    const mins = etMinutes();
    const eq = await equity();
    const rNow = eq / START_EQUITY - 1;
    const th = thresholds();
    log('tick ETmin', mins, 'equity', eq.toFixed(2), 'r', (rNow * 100).toFixed(3) + '%',
        'q25', th.q25, 'entered', state.entered, 'flat', state.flat);

    if (existsSync('./STOP')) { log('STOP file: flatten'); await flattenSliced(); break; }
    if (rNow * 100 <= HARD_STOP && state.entered && !state.flat) {
      log('hard stop'); await flattenSliced(); break;
    }
    if (mins >= 15 * 60 + 55 && state.entered && !state.flat) {
      log('flatten 15:55 ET'); await flattenSliced(); break;
    }
    if (mins >= 16 * 60 + 5) {
      if (state.entered && !state.flat) { log('late flatten attempt'); await flattenSliced(); }
      log('session over'); break;
    }

    if (!state.entered && mins >= 10 * 60) { // after opening range 09:30-10:00 ET
      const bars = await yahooBars('QQQ');
      const ageMs = bars.length ? Date.now() - bars.at(-1).t : Infinity;
      const freshLimit = mins >= 11 * 60 + 30 ? 600000 : 180000; // loosen later
      let direction = 0;
      if (bars.length && ageMs < freshLimit) {
        const orBars = bars.filter(b => { const m = etMinutesOf(b.t); return m >= 570 && m < 600; });
        const last = bars.at(-1).c;
        const vw = vwap(bars);
        if (orBars.length >= 10) {
          const orHigh = Math.max(...orBars.map(b => b.h));
          const orLow = Math.min(...orBars.map(b => b.l));
          if (last > orHigh && last > vw) direction = 1;
          else if (last < orLow && last < vw) direction = -1;
          log('signal last', last, 'orHigh', orHigh, 'orLow', orLow, 'vwap', vw?.toFixed(2), 'dir', direction);
        }
        if (direction === 0 && mins >= 11 * 60 + 30) direction = last >= vw ? 1 : -1;
      } else if (mins >= 12 * 60 + 30) {
        direction = 1; // feed dead all morning: weak long prior beats fills=0
        log('feed dead, blind long fallback');
      } else {
        log('feed stale ageMs', ageMs, 'wait');
      }
      if (direction !== 0) {
        const gross = Math.min(GROSS_MAX, SIGMA_TARGET / 2.28);
        await enterSliced(direction, gross);
      }
    }

    if (state.entered && !state.flat) {
      const minsLeft = 15 * 60 + 55 - mins;
      const qEff = th.q25 ?? 0.003;
      const lockFloor = Math.max(qEff, 0.001); // never lock in a sub-gate return
      if (rNow > lockFloor && mins >= 14 * 60 + 30) {
        log('lock-in r', rNow, 'floor', lockFloor); await flattenSliced(); break;
      }
      if (rNow < qEff - 0.0005 && minsLeft < 90 && minsLeft > 20 && !state.chased) {
        state.chased = true; saveState(state);
        const add = Math.min(0.2, Math.max(0, GROSS_MAX - (state.gross || 0)));
        log('chase add gross', add.toFixed(3), 'r', rNow, 'q25', qEff);
        if (add > 0.02) await enterSliced(state.direction, add, true);
      }
    }
    await sleep(60000);
  }
  log('bot done');
}
main().catch(e => { log('fatal', String(e)); process.exit(1); });
