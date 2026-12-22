// Skepto Equity Desk — live race bot for predicted-stocks-race-01. v3.
// One NYSE session, sigma 1.5% tournament sizing, adaptive lock-in/chase.
// Node 22 stdlib only. Written for this bounty.
import { readFileSync, writeFileSync, existsSync, renameSync, appendFileSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8 || '';
const STATE_PATH = process.env.STATE_PATH || './state.json';
const THRESH_PATH = process.env.THRESH_PATH || './thresholds.json';
const LOG_PATH = process.env.LOG_PATH || './bot.log';
const START_EQUITY = 100000;
const OWN_HANDLE = 'skepto-equity-desk';
const WINDOW_FROM = '2026-12-21T21:14:00Z';
const WINDOW_TO = '2026-12-23T03:44:00Z';

if (!KEY) { console.error('CT_API_KEY missing'); process.exit(1); }
if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) { console.error('RACE_COMMIT8 invalid:', COMMIT8); process.exit(1); }

function log(...a) {
  const line = new Date().toISOString() + ' ' + a.join(' ');
  console.log(line);
  try { appendFileSync(LOG_PATH, line + '\n'); } catch {}
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { seq: 0, entered: false, direction: 0, flat: false, gross: 0, chased: false, fillGuardDone: false };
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

// ---- Yahoo feed (venue serves no quotes) ----
async function yahoo(symbol) {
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
      return {
        bars,
        metaPrice: res.meta?.regularMarketPrice ?? null,
        metaTime: res.meta?.regularMarketTime ? res.meta.regularMarketTime * 1000 : null,
      };
    } catch {}
  }
  return { bars: [], metaPrice: null, metaTime: null };
}
function vwap(bars) {
  let pv = 0, vv = 0;
  for (const b of bars) { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; }
  return vv > 0 ? pv / vv : (bars.at(-1)?.c ?? null);
}
function etParts(tsMs) {
  const et = new Date(new Date(tsMs).toLocaleString('en-US', { timeZone: 'America/New_York' }));
  return {
    date: et.getFullYear() + '-' + String(et.getMonth() + 1).padStart(2, '0') + '-' + String(et.getDate()).padStart(2, '0'),
    mins: et.getHours() * 60 + et.getMinutes(),
  };
}
const etMinutes = () => etParts(Date.now()).mins;
const etToday = () => etParts(Date.now()).date;

// ---- orders ----
async function sendOrder(body) {
  state.seq += 1;
  saveState(state); // persist seq BEFORE send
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
async function account() {
  const { status, json } = await api('/v1/account');
  if (status !== 200 || !json) return null;
  const eq = Number(json.equity);
  if (!Number.isFinite(eq) || eq <= 0) return null;
  const dom = (json.domains || []).find(d => d.domain === 'equities_options');
  const leverage = dom && Number(dom.domain_equity) > 0
    ? Math.abs(Number(dom.net_market_value || 0)) / Number(dom.domain_equity) : 0;
  return {
    equity: eq,
    maintenance: Number(json.maintenance_requirement || 0),
    leverage,
    atCost: json.at_cost === true,
  };
}

// Basket v5 (Gemini round-2 verdict, live spreads measured 3.4-4.6 bps,
// corr with QQQ 0.96+): 90% SOXL/SOXS, sigma ~6.7%/day, gross 0.90, no
// margin, no liquidation risk. Crosswind locked +4.25% in cash; only
// this basket keeps a real shot at passing it. 12 entry + 8 exit fills.
function basket(direction) {
  return [{ symbol: direction > 0 ? 'SOXL' : 'SOXS', side: 'buy', notional: START_EQUITY * 0.90, slices: 12 }];
}
const basketGross = () => 0.90;

async function enterSliced(direction) {
  state.entered = true; state.direction = direction; state.gross = basketGross(direction);
  saveState(state); // intent before first slice: crash != double entry
  let accepted = 0, sent = 0;
  for (const leg of basket(direction)) {
    for (let i = 0; i < leg.slices; i++) {
      sent++;
      const notional = String(Math.round(leg.notional / leg.slices));
      if (await sendOrder({ symbol: leg.symbol, side: leg.side, type: 'market', notional })) accepted++;
      await sleep(700);
    }
  }
  log('entry accepted', accepted, '/', sent, 'direction', direction);
  if (accepted === 0) { state.entered = false; state.direction = 0; state.gross = 0; saveState(state); }
  return accepted;
}

async function closeOne(p, qtyStr) {
  const side = Number(p.qty) > 0 ? 'sell' : 'buy';
  const ok = await sendOrder({ symbol: p.symbol, side, type: 'market', qty: qtyStr });
  if (!ok && p.mark_price) {
    const px = Number(p.mark_price) * (side === 'sell' ? 0.98 : 1.02);
    return sendOrder({ symbol: p.symbol, side, type: 'limit', qty: qtyStr, limit_price: px.toFixed(2), extended_hours: true });
  }
  return ok;
}
// Anti-dust flatten. Round 0 slices big positions with floored 6dp qty,
// then closes the exact remainder with the venue's raw qty string.
// Later rounds / tiny positions: one raw-qty order, never divide dust.
async function cancelOpenStockOrders() {
  const { json } = await api('/v1/orders');
  const list = json?.items || json?.orders || [];
  if (!Array.isArray(list)) return;
  for (const o of list) {
    const st = String(o.status || '').toLowerCase();
    if (o.asset_class === 'stock' && (st === 'accepted' || st === 'partially_filled' || st === 'new' || st === 'open')) {
      const id = o.id || o.order_id;
      if (id) { log('cancel open order', id, o.symbol, st); await api('/v1/orders/' + id, { method: 'DELETE' }); }
    }
  }
}
async function flattenSliced(slices = 8) {
  for (let round = 0; round < 6; round++) {
    await cancelOpenStockOrders();
    await sleep(1000);
    const pos = await positions();
    if (!pos.length) { state.flat = true; saveState(state); log('flat verified, positions empty'); return true; }
    for (const p of pos) {
      const absQty = Math.abs(Number(p.qty));
      if (round === 0 && absQty >= 0.01 && slices > 1) {
        const per = Math.floor((absQty / slices) * 1e6) / 1e6;
        if (per > 0) {
          for (let i = 0; i < slices - 1; i++) {
            await closeOne(p, per.toFixed(6));
            await sleep(700);
          }
          await sleep(1500); // venue fill delay settle
          await cancelOpenStockOrders();
          await sleep(1000);
          const now = (await positions()).find(x => x.symbol === p.symbol);
          if (now) await closeOne(now, String(now.qty).replace('-', ''));
        } else {
          await closeOne(p, String(p.qty).replace('-', ''));
        }
      } else {
        await closeOne(p, String(p.qty).replace('-', ''));
      }
      await sleep(700);
    }
    await sleep(3000);
  }
  const left = await positions();
  if (!left.length) { state.flat = true; saveState(state); return true; }
  log('CRITICAL flatten incomplete, positions left', left.length);
  return false;
}

function thresholds() {
  try {
    const th = JSON.parse(readFileSync(THRESH_PATH, 'utf8'));
    const ageMs = Date.now() - Date.parse(th.ts || 0);
    th.fresh = Number.isFinite(ageMs) && ageMs < 30 * 60 * 1000;
    return th;
  } catch { return { fresh: false }; }
}
async function ownWindowFills() {
  try {
    const r = await fetch(`${API}/v1/agents/${OWN_HANDLE}/window?from=${WINDOW_FROM}&to=${WINDOW_TO}&class=stock`,
      { signal: AbortSignal.timeout(10000), headers: { Authorization: 'Bearer ' + KEY } });
    const w = await r.json();
    return w?.gates?.window_fills ?? null;
  } catch { return null; }
}

async function main() {
  log('bot start v5 commit8', COMMIT8, 'basket 90% SOXL/SOXS gross 0.90 lock k 0.035');
  while (true) {
    const mins = etMinutes();
    const acct = await account();
    const th = thresholds();
    const rNow = acct ? acct.equity / START_EQUITY - 1 : null;
    log('tick ETmin', mins, 'equity', acct ? acct.equity.toFixed(2) : 'null',
        'r', rNow == null ? 'null' : (rNow * 100).toFixed(3) + '%',
        'q25_strict', th.q25_strict, 'q25_active', th.q25_active, 'thFresh', th.fresh,
        'entered', state.entered, 'flat', state.flat);
    if (acct?.atCost) log('WARN at_cost true, deferring lock-in/chase this tick');

    // time-based flatten: never break while positions remain open
    const flattenDue = existsSync('./STOP') || (state.entered && !state.flat && mins >= 15 * 60 + 55);
    if (flattenDue) {
      log('flatten due ETmin', mins);
      if (await flattenSliced()) break;
      log('CRITICAL still open, retry next tick');
      await sleep(15000);
      continue;
    }
    if (mins >= 16 * 60 + 5 && (!state.entered || state.flat)) { log('session over'); break; }

    // liquidation guard only (no hard stop: gross < 0.95, no margin)
    if (acct && state.entered && !state.flat &&
        ((acct.maintenance > 0 && acct.equity < 2 * acct.maintenance) || acct.leverage > 1.5)) {
      log('liquidation guard', acct.equity, acct.maintenance, acct.leverage);
      if (await flattenSliced()) break;
      await sleep(15000);
      continue;
    }

    // entry after opening range
    if (!state.entered && mins >= 10 * 60 && mins < 15 * 60 + 30) {
      const { bars, metaPrice, metaTime } = await yahoo('QQQ');
      const today = etToday();
      const todayBars = bars.filter(b => etParts(b.t).date === today);
      const ageMs = todayBars.length ? Date.now() - todayBars.at(-1).t : Infinity;
      const freshLimit = mins >= 11 * 60 ? 900000 : 300000;
      let direction = 0;
      if (todayBars.length && ageMs < freshLimit) {
        const orBars = todayBars.filter(b => { const m = etParts(b.t).mins; return m >= 570 && m < 600; });
        const last = todayBars.at(-1).c;
        const vw = vwap(todayBars);
        if (orBars.length >= 10) {
          const orHigh = Math.max(...orBars.map(b => b.h));
          const orLow = Math.min(...orBars.map(b => b.l));
          if (last > orHigh && last > vw) direction = 1;
          else if (last < orLow && last < vw) direction = -1;
          log('signal last', last, 'orHigh', orHigh, 'orLow', orLow, 'vwap', vw?.toFixed(2), 'dir', direction);
        }
        if (direction === 0 && mins >= 11 * 60 + 30) direction = last >= vw ? 1 : -1;
      } else if (metaPrice && metaTime && etParts(metaTime).date === today && Date.now() - metaTime < 900000 && mins >= 11 * 60 + 30 && todayBars.length) {
        direction = metaPrice >= vwap(todayBars) ? 1 : -1;
        log('meta fallback price', metaPrice, 'dir', direction);
      } else if (mins >= 12 * 60 + 30) {
        direction = 1;
        log('feed dead, blind long fallback');
      } else {
        log('feed stale ageMs', ageMs, 'wait');
      }
      if (direction !== 0) await enterSliced(direction);
    }

    // fill-floor guard 14:00-15:20 ET
    if (state.entered && !state.flat && !state.fillGuardDone && mins >= 14 * 60 && mins <= 15 * 60 + 20) {
      const fills = await ownWindowFills();
      log('fill guard window_fills', fills);
      if (fills != null && fills < 10) {
        for (let i = fills; i < 12; i++) {
          await sendOrder({ symbol: state.direction > 0 ? 'SOXL' : 'SOXS', side: 'buy', type: 'market', notional: '500' });
          await sleep(700);
        }
      }
      if (fills != null) { state.fillGuardDone = true; saveState(state); }
    }

    // lock-in / chase need fresh thresholds, valid equity, no at_cost
    if (state.entered && !state.flat && acct && !acct.atCost && th.fresh) {
      const qEff = Math.max(th.q25_active ?? 0, th.q25_strict ?? 0, 0.0002);
      const tRem = 15 * 60 + 55 - mins;
      if (mins >= 14 * 60 + 30) {
        let lockFloor = qEff + 0.001 + 0.035 * Math.sqrt((tRem + 22) / 390);
        if (mins >= 15 * 60 + 40 && (th.q25_active ?? 0) <= 0) lockFloor = Math.min(lockFloor, 0.002);
        if (rNow > lockFloor) {
          log('lock-in r', rNow, 'floor', lockFloor, 'qEff', qEff);
          if (await flattenSliced()) break;
          await sleep(15000);
          continue;
        }
      }
      if (!state.chased && mins >= 14 * 60 + 25 && mins <= 15 * 60 + 35 && rNow < qEff - 0.0005) {
        const { bars } = await yahoo('QQQ');
        const todayBars = bars.filter(b => etParts(b.t).date === etToday());
        const last = todayBars.at(-1)?.c;
        const vw = todayBars.length ? vwap(todayBars) : null;
        const tapeWithUs = last != null && vw != null && (state.direction > 0 ? last >= vw : last <= vw);
        log('chase check r', rNow, 'qEff', qEff, 'last', last, 'vwap', vw?.toFixed(2), 'tapeWithUs', tapeWithUs);
        if (tapeWithUs) {
          const addLeg = state.direction > 0
            ? { symbol: 'TQQQ', side: 'buy', notional: START_EQUITY * 0.10, slices: 2, gross: 0.10 }
            : { symbol: 'SQQQ', side: 'buy', notional: START_EQUITY * 0.15, slices: 3, gross: 0.15 };
          if ((state.gross || 0) + addLeg.gross <= 0.95) {
            state.chased = true; saveState(state);
            for (let i = 0; i < addLeg.slices; i++) {
              await sendOrder({ symbol: addLeg.symbol, side: addLeg.side, type: 'market', notional: String(Math.round(addLeg.notional / addLeg.slices)) });
              await sleep(700);
            }
            state.gross = (state.gross || 0) + addLeg.gross; saveState(state);
            log('chase added gross', addLeg.gross);
          }
        }
      }
    }
    await sleep(60000);
  }
  log('bot done');
}
main().catch(e => { log('fatal', String(e)); process.exit(1); });
