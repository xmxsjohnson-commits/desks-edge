'use strict';
// kalshi.js: read-only Kalshi public market data (no key needed). The arb scanner itself lives in arb-bot.js.
const K = 'https://api.elections.kalshi.com/trade-api/v2';
async function kget(p) {
  const r = await fetch(K + p, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Kalshi ${r.status} ${p.split('?')[0]}`);
  return r.json();
}
// ---- NFL player props for Top plays (read-only; never used for orders) ----
const SERIES = { passYds: 'KXNFLPASSYDS', rushYds: 'KXNFLRSHYDS', recYds: 'KXNFLRECYDS', rec: 'KXNFLREC', td: 'KXNFLANYTD', passTD: 'KXNFLPASSTDS',
  cmp: 'KXNFLPASSCOMP', att: 'KXNFLPASSATT', car: 'KXNFLRSHATT', int: 'KXNFLPASSINT' };
const CODES = { WSH: ['WAS', 'WSH'], WAS: ['WAS', 'WSH'], JAX: ['JAC', 'JAX'], JAC: ['JAC', 'JAX'], LA: ['LA', 'LAR'], LAR: ['LA', 'LAR'] };
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
let queue = Promise.resolve(); // one request at a time, ~4/s, so the arb bot keeps its share of the rate limit
const nap = ms => new Promise(s => setTimeout(s, ms));
function paced(p) { // the arb bot shares this IP, so go slow and back off on 429
  const run = async () => { for (let i = 0; ; i++) { try { return await kget(p); } catch (e) { if (!/ 429 /.test(e.message) || i >= 2) throw e; await nap(2000 * (i + 1)); } } };
  const r = queue.then(run); queue = r.catch(() => {}).then(() => nap(450)); return r;
}
function suffix(date, away, home) {
  const [y, m, d] = new Date(date).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-');
  return (CODES[away] || [away]).flatMap(a => (CODES[home] || [home]).map(h => `${y.slice(2)}${MON[m - 1]}${d}${a}${h}`));
}
const px = v => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 && n < 1 ? n : null; };
async function fetchGame(sufs) {
  let found = null; const out = [], errors = [];
  for (const [stat, series] of Object.entries(SERIES)) {
    for (const suf of found ? [found] : sufs) {
      let r; try { r = await paced(`/markets?event_ticker=${series}-${suf}&limit=500`); } catch (e) { errors.push(e.message); continue; }
      if (!r.markets?.length) continue;
      found = suf;
      for (const m of r.markets) {
        if (m.status !== 'active') continue;
        const [name, rest] = String(m.title || '').split(':');
        const line = +(String(rest || '').match(/(\d+)\+/)?.[1] ?? (m.floor_strike != null ? Math.ceil(+m.floor_strike) : NaN));
        const bid = px(m.yes_bid_dollars), ask = px(m.yes_ask_dollars);
        if (!rest || !Number.isFinite(line) || line < 1 || bid == null || ask == null) continue;
        out.push({ player: name.trim(), slug: 'kalshi:' + m.ticker, ticker: m.ticker, series, stat, line, bid, ask, mid: +((bid + ask) / 2).toFixed(4), label: m.title, feeRate: 0.07 });
      }
      break;
    }
  }
  return { markets: out, errors };
}
const cache = new Map(), status = { updated: 0, markets: 0, error: '' };
// Returns what's cached right away and refreshes in the background, so the board never waits on Kalshi.
function props(date, away, home) {
  const sufs = suffix(date, away, home), key = sufs[0];
  const c = cache.get(key) || { t: 0, markets: [], busy: false }; cache.set(key, c);
  if (!c.busy && Date.now() - c.t > 90e3) {
    c.busy = true;
    fetchGame(sufs).then(r => {
      if (r.markets.length || !r.errors.length) { // keep recent prices for any stat that failed this round
        const got = new Set(r.markets.map(m => m.stat)), keep = r.errors.length && Date.now() - (c.at || 0) < 3 * 60e3 ? c.markets.filter(m => !got.has(m.stat)) : [];
        c.markets = [...r.markets, ...keep]; c.at = Date.now(); }
      status.error = r.errors[0] || ''; status.updated = Date.now(); (status.games ||= {})[key] = r.markets.length;
    }).catch(e => { status.error = e.message; }).finally(() => { c.t = Date.now(); c.busy = false; status.markets = [...cache.values()].reduce((s, x) => s + x.markets.length, 0); });
  }
  return Date.now() - (c.at || 0) < 150e3 ? c.markets : []; // never score stale prices
}

module.exports = { kget, props, status };
