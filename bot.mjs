// Skepto Equity Desk — live race bot for predicted-stocks-race-01.
// One NYSE session, tournament sizing, adaptive lock-in/chase controller.
// Written for this bounty; Node 22 stdlib only.
import { readFileSync, writeFileSync, existsSync, renameSync, appendFileSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8 || 'dev00000';
const STATE_PATH = process.env.STATE_PATH || './state.json';
const THRESH_PATH = process.env.THRESH_PATH || './thresholds.json';
const LOG_PATH = process.env.LOG_PATH || './bot.log';
const SIGMA_TARGET = Number(process.env.SIGMA_TARGET_PCT || '2.3'); // %/day
const GROSS_MAX = Number(process.env.GROSS_MAX || '1.35');
const HARD_STOP = Number(process.env.HARD_STOP_PCT || '-6');
const START_EQUITY = 100000;

if (!KEY) { console.error('CT_API_KEY missing'); process.exit(1); }

function log(...a) {
  const line = new Date().toISOString() + ' ' + a.join(' ');
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch {}
}
function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { seq: 0, entered: false, direction: 0, flat: false, fillsSeen: 0 };
}
function saveState(s) {
  const tmp = STATE_PATH + '.tmp';
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, STATE_PATH);
}
const state = loadState();

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (r.status === 429) {
    const wait = Number(r.headers.get('retry-after') || '5');
    log('429 backoff', wait);
    await new Promise(res => setTimeout(res, wait * 1000));
    return api(path, opts);
  }
  return { status: r.status, json, text };
}

// ---- price feed: Yahoo 1m bars (venue serves no quotes) ----
async function yahooBars(symbol) {
  const hosts = ['query1', 'query2'];
  for (const h of hosts) {
    try {
      const url = `https://${h}.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1m&range=1d&includePrePost=false`;
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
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
      return { bars, prevClose: res.meta?.chartPreviousClose ?? res.meta?.previousClose };
    } catch {}
  }
  return { bars: [], prevClose: null };
}

function vwap(bars) {
  let pv = 0, vv = 0;
  for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; }
  return vv > 0 ? pv / vv : (bars.at(-1)?.c ?? null);
}

// ---- orders ----
async function sendOrder(symbol, side, notional) {
  state.seq += 1;
  saveState(state); // persist seq BEFORE send: idempotency safety
  const id = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: id, symbol, asset_class: 'stock', side,
    type: 'market', notional: String(Math.round(notional)), time_in_force: 'day',
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const { status, json, text } = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('order', id, symbol, side, body.notional, '->', status, json?.order?.status || text.slice(0, 120));
    if (status === 202 || status === 200) return json;
    if (status === 503) { await new Promise(r => setTimeout(r, 2000)); continue; }
    return null;
  }
  return null;
}

async function positions() {
  const { json } = await api('/v1/positions');
  const list = json?.positions || json || [];
  return Array.isArray(list) ? list : [];
}
async function equity() {
  const { json } = await api('/v1/account');
  const dom = (json?.domains || []).find(d => d.domain === 'equities_options');
  return Number(dom?.domain_equity || json?.cash || START_EQUITY);
}

// Basket: direction +1 => long QQQ + long TQQQ. direction -1 => short QQQ + long SQQQ.
// Blended sigma at gross 1.0 ≈ 0.55*1.2 + 0.45*3.6 ≈ 2.28%/day.
function basket(direction, gross) {
  const total = START_EQUITY * gross;
  if (direction > 0) return [
    { symbol: 'QQQ', side: 'buy', notional: total * 0.55 },
    { symbol: 'TQQQ', side: 'buy', notional: total * 0.45 },
  ];
  return [
    { symbol: 'QQQ', side: 'sell', notional: total * 0.55 },
    { symbol: 'SQQQ', side: 'buy', notional: total * 0.45 },
  ];
}
async function enterSliced(direction, gross, slices = 4) {
  for (const leg of basket(direction, gross)) {
    for (let i = 0; i < slices; i++) {
      await sendOrder(leg.symbol, leg.side, leg.notional / slices);
      await new Promise(r => setTimeout(r, 700));
    }
  }
  state.entered = true; state.direction = direction; state.gross = gross;
  saveState(state);
}
async function flattenSliced(slices = 4) {
  const pos = await positions();
  for (const p of pos) {
    const qty = Number(p.qty);
    if (!qty) continue;
    const side = qty > 0 ? 'sell' : 'buy';
    const per = Math.abs(qty) / slices;
    for (let i = 0; i < slices; i++) {
      state.seq += 1; saveState(state);
      const id = `mf1.${COMMIT8}.${state.seq}`;
      // last slice takes the exact remainder via position_effect close semantics:
      // qty slices are decimal strings; venue accepts fractional qty.
      const q = i === slices - 1 ? String(Math.abs(qty) - per * (slices - 1)) : String(per);
      const body = { client_order_id: id, symbol: p.symbol, asset_class: 'stock', side, type: 'market', qty: q, time_in_force: 'day' };
      const { status, json, text } = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      log('flatten', id, p.symbol, side, q, '->', status, json?.order?.status || text.slice(0, 120));
      await new Promise(r => setTimeout(r, 700));
    }
  }
  state.flat = true; saveState(state);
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
  log('bot start commit8', COMMIT8, 'sigma target', SIGMA_TARGET, 'gross max', GROSS_MAX);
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
    // flatten window 15:55 ET
    if (mins >= 15 * 60 + 55 && state.entered && !state.flat) {
      log('flatten 15:55 ET'); await flattenSliced(); break;
    }
    if (mins >= 16 * 60 + 5) { log('session over'); break; }

    if (!state.entered && mins >= 10 * 60) { // after opening range 09:30-10:00 ET
      const { bars } = await yahooBars('QQQ');
      const fresh = bars.length && (Date.now() - bars.at(-1).t < 180000);
      if (!fresh) { log('feed stale, wait'); }
      else {
        const orBars = bars.slice(0, 30);
        const orHigh = Math.max(...orBars.map(b => b.h));
        const orLow = Math.min(...orBars.map(b => b.l));
        const last = bars.at(-1).c;
        const vw = vwap(bars);
        let direction = 0;
        if (last > orHigh && last > vw) direction = 1;
        else if (last < orLow && last < vw) direction = -1;
        else if (mins >= 11 * 60 + 30) direction = last >= vw ? 1 : -1; // no breakout by 11:30: follow VWAP side
        log('signal last', last, 'orHigh', orHigh, 'orLow', orLow, 'vwap', vw?.toFixed(2), 'dir', direction);
        if (direction !== 0) {
          const gross = Math.min(GROSS_MAX, SIGMA_TARGET / 2.28);
          await enterSliced(direction, gross, 4);
        }
      }
    }

    if (state.entered && !state.flat) {
      const minsLeft = 15 * 60 + 55 - mins;
      const qEff = (th.q25 ?? 0.003);
      // lock-in: comfortably above threshold late in the day
      if (rNow > qEff && mins >= 14 * 60 + 30) {
        log('lock-in above q25'); await flattenSliced(); break;
      }
      // chase: below threshold with <90 min left and not yet chased
      if (rNow < qEff && minsLeft < 90 && minsLeft > 20 && !state.chased) {
        state.chased = true; saveState(state);
        log('chase: add exposure');
        await enterSliced(state.direction, Math.min(0.5, GROSS_MAX - (state.gross || 0)), 2);
      }
    }
    await new Promise(r => setTimeout(r, 60000));
  }
  log('bot done');
}
main().catch(e => { log('fatal', String(e)); process.exit(1); });
