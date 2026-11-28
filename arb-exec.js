'use strict';
// arb-exec.js — sizes a lock against BOTH live order books and (for now) PAPER-trades it.
// Paper mode: logs exactly what would be bought and the locked profit. Places no orders anywhere.
const fs = require('fs');
const path = require('path');
const PAPER = path.join(__dirname, 'data', 'arb-paper.json');
const num = v => { const n = parseFloat(v && typeof v === 'object' ? v.value : v); return Number.isFinite(n) ? n : null; };
const kFee = p => 0.07 * p * (1 - p);
const pmFee = (p, c = 0.07) => c * p * (1 - p);

// ---------- ladders: [{p, q}] ascending price for BUYING the named side ----------
async function kalshiLadder(get, ticker, side) { // side 'yes' | 'no'
  const ob = (await get('k', `/markets/${ticker}/orderbook`))?.orderbook_fp || {};
  const opp = side === 'yes' ? ob.no_dollars : ob.yes_dollars; // buying YES lifts NO bids (YES ask = 1 − NO bid)
  return (opp || []).map(([p, q]) => ({ p: +(1 - +p).toFixed(4), q: +q })).filter(x => x.q > 0).sort((a, b) => a.p - b.p);
}
async function pmLadder(get, slug, side) { // side 'long' (YES of the market) | 'short'
  const d = (await get('p', `/v1/markets/${slug}/book`))?.marketData || {};
  if (side === 'long') return (d.offers || []).map(o => ({ p: num(o.px), q: +o.qty })).filter(x => x.p != null && x.q > 0).sort((a, b) => a.p - b.p);
  return (d.bids || []).map(o => ({ p: +(1 - num(o.px)).toFixed(4), q: +o.qty })).filter(x => x.q > 0).sort((a, b) => a.p - b.p);
}

// walk both ladders together, one contract at a time, while each extra pair still clears minProfit
function size(yesL, noL, { yesFee, noFee, maxPerSideUsd, minProfit }) {
  let i = 0, j = 0, yq = yesL[0]?.q || 0, nq = noL[0]?.q || 0, n = 0, yCost = 0, nCost = 0, fees = 0;
  while (i < yesL.length && j < noL.length) {
    const py = yesL[i].p, pn = noL[j].p, f = yesFee(py) + noFee(pn);
    if (1 - py - pn - f < minProfit) break;
    if (yCost + py > maxPerSideUsd || nCost + pn > maxPerSideUsd) break;
    n++; yCost += py; nCost += pn; fees += f;
    if (--yq < 1) { i++; yq = yesL[i]?.q || 0; }
    if (--nq < 1) { j++; nq = noL[j]?.q || 0; }
    if (n >= 100000) break;
  }
  return { n, yCost: +yCost.toFixed(2), nCost: +nCost.toFixed(2), fees: +fees.toFixed(2), profit: +(n - yCost - nCost - fees).toFixed(2) };
}

// which concrete order each leg would be: Kalshi yes/no; Polymarket long/short (rows carry pm.invert for team-B winners)
function legsFor(o) {
  const inv = !!o.pm.invert, b = o.best;
  return {
    kalshi: { side: b.yesOn === 'Kalshi' ? 'yes' : 'no', ticker: o.k.ticker },
    pm: { side: (b.yesOn === 'Polymarket') !== inv ? 'long' : 'short', slug: o.pm.slug, fee: o.pm.fee ?? 0.07 },
  };
}

function readPaper() { try { return JSON.parse(fs.readFileSync(PAPER, 'utf8')); } catch { return []; } }
const recent = new Map();
async function paperTrade(get, o, C) { // reserve the key before the first await so two concurrent calls (slow pass + another) cannot both record the same lock
  const key = o.key + '|' + o.best.yesOn, prev = recent.get(key);
  if (Date.now() - (prev || 0) < 30 * 60e3) return null; // we'd already hold it
  recent.set(key, Date.now()); let done = false;
  try { const r = await paperTrade1(get, o, C, key); done = !!(r && !r.skipped); return r; } finally { if (!done) { if (prev) recent.set(key, prev); else recent.delete(key); } } // a skip or error does not count as held
}
async function paperTrade1(get, o, C, key) {
  const L = legsFor(o);
  const [kL, pL] = await Promise.all([kalshiLadder(get, L.kalshi.ticker, L.kalshi.side), pmLadder(get, L.pm.slug, L.pm.side)]);
  const yesL = o.best.yesOn === 'Kalshi' ? kL : pL, noL = o.best.yesOn === 'Kalshi' ? pL : kL;
  const yesFee = o.best.yesOn === 'Kalshi' ? kFee : p => pmFee(p, L.pm.fee), noFee = o.best.yesOn === 'Kalshi' ? p => pmFee(p, L.pm.fee) : kFee;
  const s = size(yesL, noL, { yesFee, noFee, maxPerSideUsd: +C.maxPerSideUsd || 50, minProfit: (+C.minLockCents || 2) / 100 });
  if (s.n < (+C.minContracts || 5) || s.profit < (+C.minLockUsd || 0.10)) return { skipped: s.n < 1 ? 'no contracts left at a lock price' : `too small: ${s.n} contracts, +$${s.profit.toFixed(2)} (needs 5+ and $0.10+)` };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), log = readPaper();
  const spentToday = log.filter(x => x.day === today).reduce((t, x) => t + x.yCost + x.nCost, 0);
  if (spentToday + s.yCost + s.nCost > (+C.dailyCapUsd || 500)) return { skipped: 'daily cap' };
  const rec = { t: Date.now(), day: today, mode: 'paper', label: o.label, game: o.game, kind: o.kind, conf: o.conf || null, days: o.days ?? null,
    yesOn: o.best.yesOn, noOn: o.best.noOn, kalshi: L.kalshi, pm: { side: L.pm.side, slug: L.pm.slug }, contracts: s.n,
    avgYes: +(s.yCost / s.n).toFixed(4), avgNo: +(s.nCost / s.n).toFixed(4), yCost: s.yCost, nCost: s.nCost, fees: s.fees, profit: s.profit };
  log.push(rec); fs.mkdirSync(path.dirname(PAPER), { recursive: true }); const tmp = PAPER + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(log.slice(-5000))); fs.renameSync(tmp, PAPER); // atomic: a reader never sees a half-written file
  return rec;
}
function paperSummary() {
  const log = readPaper(), today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), wk = Date.now() - 7 * 864e5;
  const sum = xs => ({ locks: xs.length, deployed: +xs.reduce((t, x) => t + x.yCost + x.nCost + x.fees, 0).toFixed(2), profit: +xs.reduce((t, x) => t + x.profit, 0).toFixed(2) });
  return { today: sum(log.filter(x => x.day === today)), week: sum(log.filter(x => x.t >= wk)), all: sum(log), recent: log.slice(-15).reverse() };
}
module.exports = { paperTrade, paperSummary, size, legsFor, kalshiLadder, pmLadder };
