'use strict';
// arb-exec.js — sizes a lock against BOTH live order books and (for now) PAPER-trades it.
// Paper mode: logs exactly what would be bought. Places no orders anywhere.
// HONEST PAPER P&L: a paper lock books NO profit at entry. It is booked only after BOTH markets settle and exactly one leg paid (settlePaper),
// and even then it is booked at the MODELED value, not the quoted lock, because live trading loses money paper never sees:
//   arb.exec.paperLegFailPct  chance the second leg (Polymarket) misses after Kalshi filled, so the Kalshi leg is sold back at a loss.
//                             If unset: MEASURED from Artie's own live ledger (data/arb-live.json: share of trades where Kalshi filled but the pair did not lock),
//                             once there are 10+ such trades; otherwise 0.15 (a judgement call: Chicago 11/25 and Memphis 11/27 both lost the Polymarket leg).
//   arb.exec.paperLatencyCents (default 1) price slip per contract on the second leg between the quote and the fill.
//   arb.exec.paperUnwindCents  (default 3) the Kalshi sell-back goes 3¢ under the best bid (as arb-live.js does), plus Kalshi fees on both trips.
// booked = (1 − q) × (contracts − cost − fees − latency) − q × unwind loss. Both legs lost = full cost lost. Both paid / a void = not a win, flagged.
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
    avgYes: +(s.yCost / s.n).toFixed(4), avgNo: +(s.nCost / s.n).toFixed(4), yCost: s.yCost, nCost: s.nCost, fees: s.fees, profit: s.profit, // profit = the quoted lock at entry (NOT booked)
    status: 'open', settled: false };
  rec.model = paperModel(rec, C);
  log.push(rec); fs.mkdirSync(path.dirname(PAPER), { recursive: true }); const tmp = PAPER + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(log.slice(-5000))); fs.renameSync(tmp, PAPER); // atomic: a reader never sees a half-written file
  return rec;
}
// pure: the documented paper model for one record (see the header). C = arb.exec config.
const LIVE_FILE = path.join(__dirname, 'data', 'arb-live.json');
function measuredLegFail(rows) { // pure: failures / attempts where the Kalshi leg filled. null under 10 attempts.
  const att = (rows || []).filter(x => x && x.mode === 'live' && /^(locked|unwound|UNHEDGED|UNVERIFIED|MISPAIRED|BROKEN)$/.test(x.status || '') && !(x.steps || []).some(s => /EARLY EXIT/.test(s)));
  if (att.length < 10) return null; return +(att.filter(x => x.status !== 'locked').length / att.length).toFixed(4);
}
function paperModel(r, C = {}, liveRows) {
  const pick = (v, d, lo, hi) => { const n = +v; return Number.isFinite(n) && v !== '' && v != null ? Math.min(hi, Math.max(lo, n)) : d; };
  let meas = null; if (C.paperLegFailPct == null) { try { meas = measuredLegFail(liveRows || JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8'))); } catch {} }
  const q = pick(C.paperLegFailPct, meas ?? 0.15, 0, 1), qSrc = C.paperLegFailPct != null ? 'config' : meas != null ? 'measured' : 'default', latC = pick(C.paperLatencyCents, 1, 0, 50), unC = pick(C.paperUnwindCents, 3, 0, 50), n = +r.contracts || 0;
  const kPx = r.yesOn === 'Kalshi' ? +r.avgYes : +r.avgNo, sellPx = Math.max(0.01, kPx - unC / 100);
  const latency = +(n * latC / 100).toFixed(4), unwindLoss = +(n * (kPx - sellPx) + n * (kFee(kPx) + kFee(sellPx))).toFixed(4);
  const lockNet = +(n - (+r.yCost || 0) - (+r.nCost || 0) - (+r.fees || 0)).toFixed(4);
  return { legFailPct: q, legFailSource: qSrc, latencyCents: latC, unwindCents: unC, latency, unwindLoss, lockNet, expected: +((1 - q) * (lockNet - latency) - q * unwindLoss).toFixed(2) };
}
// pure: what a settled paper record books. kRes = Kalshi 'yes'|'no'; pmLongWon = true|false (Polymarket YES/long side won), 'void' or null (not resolved yet)
function judgePaper(r, kRes, pmLongWon, C = {}) {
  if (kRes !== 'yes' && kRes !== 'no') return { v: kRes ? 'void' : 'wait' };
  if (pmLongWon == null) return { v: 'wait' };
  if (pmLongWon === 'void') return { v: 'void', why: 'Polymarket resolved 50-50 / void' };
  const kWon = kRes === r.kalshi?.side, pWon = (r.pm?.side === 'long') === (pmLongWon === true), m = r.model || paperModel(r, C);
  if (kWon !== pWon) return { v: 'win', kWon, pWon, realized: m.expected, model: m };
  if (!kWon) return { v: 'broken', kWon, pWon, realized: -+((+r.yCost || 0) + (+r.nCost || 0) + (+r.fees || 0)).toFixed(2), why: 'both legs lost: not a real lock' };
  return { v: 'unverified', kWon, pWon, why: 'both legs paid: not the pair we booked, not counted' };
}
// public results, no keys. Kalshi: market.result. Polymarket US: /v1/market/slug/<slug> closed + the long side's settle price (1 / 0; 0.5 = void).
async function pmLongResult(get, slug) {
  const j = await get('p', `/v1/market/slug/${encodeURIComponent(slug)}`); const m = j?.market || j; if (!m || m.closed !== true) return null;
  const long = (m.marketSides || []).find(x => x.long === true); let px = long ? +long.price : NaN;
  if (!Number.isFinite(px)) { try { px = +JSON.parse(m.outcomePrices || '[]')[0]; } catch {} }
  return px === 1 ? true : px === 0 ? false : Number.isFinite(px) ? 'void' : null;
}
async function kalshiResult(get, ticker) { const j = await get('k', `/markets/${encodeURIComponent(ticker)}`); const m = j?.market || {}; return m.result ? String(m.result) : ''; } // finalized without a result string = wait, never "void"
// settle open paper records once both markets resolve. Slow and capped: ≤ maxMarkets market reads per pass, records older than 1h only.
// A market that is not resolved yet (or errored / 404'd) is not asked again until its next-check time, so dead markets cannot starve newer ones.
const NEXT_CHECK = new Map(); // 'k:'+ticker | 'p:'+slug -> earliest next read (ms)
const RECHECK_OPEN_MS = 30 * 60e3, RECHECK_ERR_MS = 10 * 60e3;
async function settlePaper(get, C = {}, { maxMarkets = 20, now = Date.now(), kRes = t => kalshiResult(get, t), pmRes = s => pmLongResult(get, s), cache = NEXT_CHECK } = {}) {
  const log = readPaper(); let changed = 0, asked = 0; const kc = new Map(), pc = new Map();
  const ask = async (key, fn, empty, isOpen) => { if ((cache.get(key) || 0) > now || asked >= maxMarkets) return undefined; asked++;
    try { const v = await fn(); if (isOpen(v)) cache.set(key, now + RECHECK_OPEN_MS); else cache.delete(key); return v; } catch { cache.set(key, now + RECHECK_ERR_MS); return empty; } };
  for (const r of log) {
    if (r.settled || r.mode !== 'paper' || !r.kalshi?.ticker || !r.pm?.slug || now - r.t < 3600e3) continue;
    if (!kc.has(r.kalshi.ticker)) { const v = await ask('k:' + r.kalshi.ticker, () => kRes(r.kalshi.ticker), '', x => !x); if (v === undefined) continue; kc.set(r.kalshi.ticker, v); }
    const k = kc.get(r.kalshi.ticker); if (!k) continue;
    if (!pc.has(r.pm.slug)) { const v = await ask('p:' + r.pm.slug, () => pmRes(r.pm.slug), null, x => x == null); if (v === undefined) continue; pc.set(r.pm.slug, v); }
    const j = judgePaper(r, k, pc.get(r.pm.slug), C); if (j.v === 'wait') continue;
    if (!r.model) r.model = paperModel(r, C);
    r.settled = true; r.settledAt = now; r.result = { kalshi: k, pmLongWon: pc.get(r.pm.slug) }; r.status = j.v;
    r.realized = j.realized != null ? j.realized : null; if (j.why) r.why = j.why; changed++;
  }
  if (changed) { const tmp = PAPER + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(log.slice(-5000))); fs.renameSync(tmp, PAPER); }
  return changed;
}
function paperSummary() {
  const log = readPaper(), today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), wk = Date.now() - 7 * 864e5;
  // profit = booked only (settled, verified, modeled). Open records are "pending" at their modeled value; lockedAtEntry is the old optimistic number, for comparison.
  const sum = xs => ({ locks: xs.length, deployed: +xs.reduce((t, x) => t + x.yCost + x.nCost + x.fees, 0).toFixed(2),
    profit: +xs.reduce((t, x) => t + (x.settled && x.realized != null ? +x.realized : 0), 0).toFixed(2),
    pending: +xs.filter(x => !x.settled).reduce((t, x) => t + (x.model ? x.model.expected : paperModel(x).expected), 0).toFixed(2),
    lockedAtEntry: +xs.reduce((t, x) => t + (+x.profit || 0), 0).toFixed(2), settled: xs.filter(x => x.settled).length,
    failed: xs.filter(x => x.status === 'broken' || x.status === 'unverified').length });
  return { today: sum(log.filter(x => x.day === today)), week: sum(log.filter(x => x.t >= wk)), all: sum(log), recent: log.slice(-15).reverse() };
}
module.exports = { paperTrade, paperSummary, paperModel, measuredLegFail, NEXT_CHECK, judgePaper, settlePaper, pmLongResult, kalshiResult, size, legsFor, kalshiLadder, pmLadder };
