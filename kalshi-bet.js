'use strict';
// kalshi-bet.js: Amos's manual Kalshi bets from the board (Top plays → Kalshi card → Bet).
// Same rules as his Polymarket bets: min score (pre/live), price band, per-order cap, and the daily cap + total budget
// are shared across BOTH exchanges. Prices and the score are re-read on the server right before the order; the client's
// numbers are never trusted. Buys only (no selling from here). Ledger: data/kalshi-bets.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const LIVE = require('./arb-live');
const NS = require('./notify-style');

const FILE = path.join(__dirname, 'data', 'kalshi-bets.json');
const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const money = v => Math.round(+v * 100) / 100;
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
const write = a => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(a, null, 1)); };
const fee = (n, p) => Math.ceil(0.07 * n * p * (1 - p) * 100 - 1e-9) / 100; // Kalshi taker fee, rounded up to the cent per order

function spent() {
  const A = read().filter(x => x.filled > 0), today = dayKey(Date.now());
  return { total: money(A.reduce((s, x) => s + x.cost, 0)), today: money(A.filter(x => dayKey(x.t) === today).reduce((s, x) => s + x.cost, 0)) };
}

// ---- balance (cached 30 s so the header can poll) ----
let bal = { t: 0, v: null };
async function balance() {
  if (Date.now() - bal.t < 30e3 && bal.v) return bal.v;
  if (bal.v && !bal.busy) { bal.busy = true; refreshBal().finally(() => { bal.busy = false; }); return bal.v; } // serve last value now, refresh behind it
  return refreshBal();
}
async function refreshBal() {
  try { LIVE.kalshiKey(); } catch { return { connected: false }; }
  try { const cash = await LIVE.kalshiBalance(); let pv = null; try { const r = await LIVE.kReq('GET', '/portfolio/balance'); pv = r.portfolio_value != null ? +r.portfolio_value / 100 : null; } catch {}
    let shards = null; try { shards = await LIVE.kalshiShardCash(); } catch {}
    bal = { t: Date.now(), v: { connected: true, cash: money(cash), positions: pv != null ? money(pv) : null, shards } }; }
  catch (e) { bal = { t: Date.now(), v: { connected: true, error: e.message, cash: bal.v?.cash ?? null, positions: bal.v?.positions ?? null } }; }
  return bal.v;
}

// ---- preview → token → place ----
const TOKENS = new Map();
async function preview({ gid, ticker, side, qty }, { gameDetail, limits, pmSpent }) {
  try { LIVE.kalshiKey(); } catch { throw new Error('Kalshi key is not set. Add it on the Arb tab at the Mac.'); }
  if (side !== 'yes' && side !== 'no') throw new Error('Side must be yes or no.');
  qty = Math.floor(+qty); if (!(qty >= 1 && qty <= 1000)) throw new Error('Enter 1 or more contracts.');
  const d = await gameDetail(gid); const st = d?.meta?.state;
  if (!st) throw new Error('Could not confirm the game state; try again.');
  if (st === 'post') throw new Error('Game is over.');
  const play = (d.kalshiTop || []).find(x => x.ticker === ticker && x.side === side);
  if (!play) throw new Error('This Kalshi play is no longer on the board (price or score moved). Refresh Top plays.');
  const L = limits(), live = st === 'in';
  if (live && !L.liveEnabled) throw new Error('Live betting is switched off.');
  const min = live ? (L.liveMinScore || 90) : (L.minScore || 0);
  if (min && play.score < min) throw new Error(`Blocked by your rule: ${live ? 'live' : 'pre-game'} plays need ${min}+ (this one scores ${play.score} now).`);
  const price = side === 'yes' ? +play.ask : (play.bid != null ? money(1 - play.bid) : null);
  if (!(price > 0 && price < 1)) throw new Error('No price to buy at right now.');
  if (price < L.minPrice || price > L.maxPrice) throw new Error(`Blocked by your rule: price ${Math.round(price * 100)}¢ is outside ${Math.round(L.minPrice * 100)}–${Math.round(L.maxPrice * 100)}¢.`);
  const f = fee(qty, price), cost = money(qty * price + f);
  if (cost > L.maxOrderUsd + 1e-9) throw new Error(`Over your per-order cap: $${cost.toFixed(2)} > $${L.maxOrderUsd}. Use fewer contracts.`);
  const k = spent(), p = pmSpent();
  if (p.today + k.today + cost > L.dailyCapUsd + 1e-9) throw new Error(`Daily cap: $${(p.today + k.today).toFixed(2)} of $${L.dailyCapUsd} spent today (Polymarket + Kalshi).`);
  if (L.totalBudgetUsd && p.total + k.total + cost > L.totalBudgetUsd + 1e-9) throw new Error(`Total budget: $${(p.total + k.total).toFixed(2)} of $${L.totalBudgetUsd} spent (Polymarket + Kalshi).`);
  const shard = await LIVE.marketShard(ticker), cash = (await LIVE.kalshiShardCash())[shard] || 0;
  if (cash < cost) throw new Error(`Kalshi cash on this market's engine (shard ${shard}) is $${cash.toFixed(2)}; this needs $${cost.toFixed(2)}. Move money to shard ${shard} on the Arb tab.`);
  const token = crypto.randomUUID();
  const t = { gid, ticker, side, qty, price, fee: f, cost, score: play.score, live, player: play.player, stat: play.stat, line: play.line, label: play.label, game: d.meta.short, exp: Date.now() + 60e3 };
  TOKENS.set(token, t);
  return { token, ...t, shard, cash };
}
async function place(token, { remote } = {}) {
  const t = TOKENS.get(token); TOKENS.delete(token);
  if (!t) throw new Error('Preview expired. Preview again.');
  if (Date.now() > t.exp) throw new Error('Preview is over a minute old. Preview again (prices move).');
  // Fill what's there at our price or better right now; the rest is cancelled (never leaves a resting order behind).
  const r = await LIVE.kalshiOrder({ ticker: t.ticker, side: t.side, action: 'buy', count: t.qty, price: t.price, tif: 'immediate_or_cancel' });
  const filled = +r.fill_count || 0, avg = r.avg != null ? +r.avg : t.price, cost = filled ? money(filled * avg + fee(filled, avg)) : 0;
  const rec = { t: Date.now(), by: 'Amos', exchange: 'kalshi', ticker: t.ticker, side: t.side, player: t.player, stat: t.stat, line: t.line, label: t.label, game: t.game, gid: t.gid,
    score: t.score, live: t.live, asked: t.qty, limit: t.price, filled, avg, cost, orderId: r.order_id || null, remote: !!remote };
  const A = read(); A.push(rec); write(A); bal.t = 0;
  if (filled > 0) NS.send({ who: 'amos', verb: 'BOUGHT', what: `${t.player} ${t.side.toUpperCase()} ${t.label?.split(':')[1]?.trim() || t.line + '+'}`, priority: 4, tab: 'top',
    line1: `Kalshi · ${filled} @ ${Math.round(avg * 100)}¢ = $${cost.toFixed(2)}`, line2: `Score ${t.score}${t.live ? ' · live' : ''} · ${t.game || ''}` }).catch(() => {});
  return { ok: true, filled, asked: t.qty, avg, cost, orderId: r.order_id || null };
}

// ---- results: grade each filled bet once its market settles; counts any sells you made in the Kalshi app ----
const px = v => v == null ? null : +v > 1 ? +v / 100 : +v; // cents or dollars -> dollars
async function settle() {
  const A = read(); let changed = 0;
  for (const b of A) {
    if (!(b.filled > 0) || b.settledAt) continue;
    try {
      const m = (await fetch('https://api.elections.kalshi.com/trade-api/v2/markets/' + b.ticker, { signal: AbortSignal.timeout(10000) }).then(r => r.json())).market || {};
      if (!m.result) continue;
      let sold = 0, proceeds = 0;
      try { const f = await LIVE.kReq('GET', '/portfolio/fills?ticker=' + encodeURIComponent(b.ticker) + '&limit=200');
        for (const x of f.fills || []) { if (x.action !== 'sell' || x.side !== b.side) continue; const ts = Date.parse(x.created_time || 0); if (ts && ts < b.t) continue;
          const n = parseFloat(x.count_fp ?? x.count ?? 0) || 0, p = px(b.side === 'yes' ? (x.yes_price_dollars ?? x.yes_price) : (x.no_price_dollars ?? x.no_price)) ?? 0;
          sold += n; proceeds += n * p - (parseFloat(x.fee_cost ?? 0) || 0); } } catch {}
      sold = Math.min(sold, b.filled);
      const held = b.filled - sold, payout = m.result === b.side ? held : 0;
      b.result = m.result; b.sold = sold; b.payout = money(payout + proceeds); b.pnl = money(payout + proceeds - b.cost); b.settledAt = Date.now(); changed++;
    } catch {}
  }
  if (changed) write(A); return changed;
}
const recent = (n = 20) => read().slice(-n).reverse();
const results = () => read().filter(b => b.filled > 0 && b.pnl != null).map(b => ({ by: 'Amos', exchange: 'Kalshi', slug: b.ticker, label: 'Kalshi · ' + b.label, time: b.settledAt, betTime: b.t, kind: b.sold >= b.filled ? 'trade' : 'resolution', pnl: b.pnl }));
module.exports = { preview, place, balance, spent, recent, settle, results };
