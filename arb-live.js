'use strict';
// arb-live.js — LIVE two-leg execution for Bot #3. Runs only when config arb.exec.mode === 'live' (set by Amos on the board).
// Leg 1 Kalshi fill-or-kill → Leg 2 Polymarket fill-or-kill (one retry 1¢ worse if still a lock) → else unwind Kalshi.
// Any leftover unhedged position HALTS live trading until Amos clears it on the board.
// Own caps + own ledger: never touches Amos's spend ledger or Gary's budget. Polymarket legs are tagged owner "Arb".
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ACC = require('./account');
const OWNER = require('./owner');
const DIR = __dirname, DATA = path.join(DIR, 'data');
const LIVE = path.join(DATA, 'arb-live.json'), HALT = path.join(DATA, 'arb-halt.json');
const K = 'https://api.elections.kalshi.com/trade-api/v2';
const cfg = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')); } catch { return {}; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- Kalshi signed requests (RSA-PSS SHA-256 or Ed25519; key file kalshi.pem next to server.js) ----------
let keyCache = null;
function kalshiKey() {
  const a = cfg().arb || {}, id = String(a.kalshiKeyId || '').trim();
  const file = a.kalshiPemPath ? path.resolve(DIR, a.kalshiPemPath) : path.join(DIR, 'kalshi.pem');
  if (!id) throw new Error('No Kalshi Key ID saved (board → Arb → Live settings).');
  if (!fs.existsSync(file)) throw new Error('kalshi.pem not found in the nfl-live folder.');
  const st = fs.statSync(file);
  if (!keyCache || keyCache.mtime !== st.mtimeMs || keyCache.id !== id) keyCache = { id, mtime: st.mtimeMs, key: crypto.createPrivateKey(fs.readFileSync(file)) };
  return keyCache;
}
function kSign(method, p) {
  const { id, key } = kalshiKey(), ts = Date.now().toString();
  const msg = Buffer.from(ts + method + '/trade-api/v2' + p.split('?')[0]);
  const sig = key.asymmetricKeyType === 'ed25519' ? crypto.sign(null, msg, key)
    : crypto.sign('sha256', msg, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  return { 'KALSHI-ACCESS-KEY': id, 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sig.toString('base64') };
}
async function kReq(method, p, body, tries = 3) {
  const r = await fetch(K + p, { method, headers: { 'Content-Type': 'application/json', accept: 'application/json', ...kSign(method, p) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  if (r.status === 429 && tries > 1) { await sleep(1200 * (4 - tries)); return kReq(method, p, body, tries - 1); } // rate limit: back off and retry (signature is rebuilt with a fresh timestamp)
  if (!r.ok) throw new Error(`Kalshi ${r.status}: ${(j?.error?.message || j?.message || t).toString().slice(0, 200)}`);
  return j;
}
async function kalshiBalance() { const r = await kReq('GET', '/portfolio/balance'); return r.balance_dollars != null ? +r.balance_dollars : (+r.balance || 0) / 100; } // cents -> $
// Kalshi V2 orders (POST /portfolio/events/orders): one YES book. bid = buy YES, ask = sell YES (= buy NO at 1 − price).
// side/price here are in plain terms ('yes'|'no', the price for THAT side); converted to the book below.
async function kalshiOrder({ ticker, side, action, count, price, tif, reduceOnly }) {
  const yesPx = side === 'yes' ? +price : 1 - +price;
  const book = (action === 'buy') === (side === 'yes') ? 'bid' : 'ask'; // buy YES / sell NO -> bid; buy NO / sell YES -> ask
  const body = { ticker, side: book, count: (+count).toFixed(2), price: Math.min(0.99, Math.max(0.01, yesPx)).toFixed(4), time_in_force: tif,
    self_trade_prevention_type: 'taker_at_cross', client_order_id: crypto.randomUUID() };
  if (reduceOnly) body.reduce_only = true; // Kalshi only accepts this with immediate_or_cancel
  let r;
  try { r = await kReq('POST', '/portfolio/events/orders', body); }
  catch (e) { if (/409/.test(e.message) && /insufficient resting volume/i.test(e.message)) return { order_id: null, fill_count: 0, remaining_count: +count, avg: null, killed: true }; throw e; } // all-or-nothing that couldn't fill: nothing bought
  const o = r.order || r;
  return { order_id: o.order_id, fill_count: parseFloat(o.fill_count) || 0, remaining_count: parseFloat(o.remaining_count) || 0, avg: o.average_fill_price != null ? +o.average_fill_price : null };
}
// Format check Amos can run from the board: a 1-contract buy at 1¢, fill-or-kill, on a market whose YES ask is well above 1¢, so it cannot fill.
async function kalshiTestOrder(ticker) {
  const r = await kalshiOrder({ ticker, side: 'yes', action: 'buy', count: 1, price: 0.01, tif: 'fill_or_kill' });
  return { ok: true, filled: r.fill_count, orderId: r.order_id, killed: !!r.killed };
}

// ---------- Polymarket leg (own params: bypasses Amos's caps and the ticket's no-sell guard, by design) ----------
function pmParams({ slug, side, price, qty }) { // side 'long' | 'short'; price = named price we pay for that side
  const wire = side === 'long' ? +price : 1 - +price; // Polymarket wire price is always YES terms
  return { marketSlug: slug, intent: side === 'long' ? 'ORDER_INTENT_BUY_LONG' : 'ORDER_INTENT_BUY_SHORT', type: 'ORDER_TYPE_LIMIT', price: { value: wire.toFixed(2), currency: 'USD' },
    quantity: qty, tif: 'TIME_IN_FORCE_FILL_OR_KILL', manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC' };
}
async function pmPreview(leg) { return ACC._post('/v1/order/preview', { request: pmParams(leg) }); } // places nothing
async function pmFok({ slug, side, price, qty }) {
  OWNER.appendArbOrder({ slug, side: side === 'long' ? 'yes' : 'no', price, qty, time: Date.now() }); // tag first: protects the slug even if we crash mid-send
  const res = await ACC._post('/v1/orders', pmParams({ slug, side, price, qty }));
  const id = res.id || res.order?.id || null;
  if (id) OWNER.appendArbOrder({ orderId: id, slug, side: side === 'long' ? 'yes' : 'no', price, qty });
  let o = null;
  for (let i = 0; i < 6 && id; i++) { await sleep(i ? 500 : 250); try { o = await ACC.fetchOrder(id); } catch {} if (o && /FILLED|CANCELED|REJECTED|EXPIRED/.test(String(o.state))) break; }
  // Trust only Polymarket's own filled count. An EXPIRED/CANCELED fill-or-kill has leavesQuantity 0 too, so "quantity − leaves" falsely reads as filled (Chicago 11/25).
  const cum = o ? parseFloat(o.cumQuantity ?? o.filledQuantity ?? 0) || 0 : 0;
  const filled = o && /FILLED/.test(String(o.state)) && !/PARTIAL/.test(String(o.state)) ? (cum || +o.quantity || 0) : cum;
  return { id, state: o?.state || null, filled };
}
async function pmCash() { try { const b = await ACC._get('/v1/account/balances'); const x = (b.balances || [b])[0] || {}; return +(x.buyingPower?.value ?? x.availableBalance?.value ?? x.buyingPower ?? x.cash ?? NaN); } catch { return NaN; } }

// ---------- ledger, caps, halt ----------
function readLive() { try { return JSON.parse(fs.readFileSync(LIVE, 'utf8')); } catch { return []; } }
function writeLive(L) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(LIVE, JSON.stringify(L.slice(-5000))); }
function halted() { try { return JSON.parse(fs.readFileSync(HALT, 'utf8')); } catch { return null; } }
function halt(reason, rec) { fs.writeFileSync(HALT, JSON.stringify({ t: Date.now(), reason, rec })); }
function clearHalt() { try { fs.unlinkSync(HALT); } catch { fs.writeFileSync(HALT, 'null'); } }
function liveSummary() {
  const L = readLive().filter(x => x.status === 'locked'), today = new Date().toISOString().slice(0, 10), wk = Date.now() - 7 * 864e5;
  const sum = xs => ({ locks: xs.length, deployed: +xs.reduce((t, x) => t + x.yCost + x.nCost + x.fees, 0).toFixed(2), profit: +xs.reduce((t, x) => t + x.profit, 0).toFixed(2) });
  const open = L.filter(x => !x.settled);
  return { today: sum(L.filter(x => x.day === today)), week: sum(L.filter(x => x.t >= wk)), openUsd: +open.reduce((t, x) => t + x.yCost + x.nCost, 0).toFixed(2),
    recent: readLive().slice(-20).reverse(), halted: halted() };
}

// ---------- the trade ----------
let busy = false;
async function liveTrade(get, o, X, EXEC, notify) {
  if (busy) return null; busy = true;
  try {
    if (halted()) return { skipped: 'halted' };
    const L = EXEC.legsFor(o);
    const [kL, pL] = await Promise.all([EXEC.kalshiLadder(get, L.kalshi.ticker, L.kalshi.side), EXEC.pmLadder(get, L.pm.slug, L.pm.side)]);
    const kIsYes = o.best.yesOn === 'Kalshi';
    const kFee = p => 0.07 * p * (1 - p), pFee = p => (L.pm.fee ?? 0.095) * p * (1 - p);
    const s = EXEC.size(kIsYes ? kL : pL, kIsYes ? pL : kL, { yesFee: kIsYes ? kFee : pFee, noFee: kIsYes ? pFee : kFee, maxPerSideUsd: +X.maxPerSideUsd, minProfit: (+X.minLockCents || 2) / 100 });
    if (s.n < (+X.minContracts || 5) || s.profit < (+X.minLockUsd || 0.10)) return null; // tiny locks die to per-order fee rounding
    const n = s.n, kCost = kIsYes ? s.yCost : s.nCost, pCost = kIsYes ? s.nCost : s.yCost;
    // worst price on each ladder for n contracts = our fill-or-kill limit
    const worst = (lad, q) => { let left = q; for (const l of lad) { left -= l.q; if (left <= 0) return l.p; } return null; };
    const kPx = worst(kL, n), pPx = worst(pL, n); if (kPx == null || pPx == null) return null;
    // own caps (Amos's numbers)
    const today = new Date().toISOString().slice(0, 10), all = readLive(), locked = all.filter(x => x.status === 'locked');
    const spentToday = locked.filter(x => x.day === today).reduce((t, x) => t + x.yCost + x.nCost, 0);
    const openUsd = locked.filter(x => !x.settled).reduce((t, x) => t + x.yCost + x.nCost, 0);
    if (spentToday + kCost + pCost > +X.dailyCapUsd) return { skipped: 'daily cap' };
    if (+X.maxOpenUsd && openUsd + kCost + pCost > +X.maxOpenUsd) return { skipped: 'open cap' };
    const shard = await marketShard(L.kalshi.ticker), cashBy = await kalshiShardCash(), kb = cashBy[shard] || 0; // Kalshi only spends cash on the market's own engine (shard)
    if (kb < n * kPx + 1) return { skipped: `Kalshi shard ${shard} cash $${kb.toFixed(2)}` };
    const pc = await pmCash(); if (Number.isFinite(pc) && pc < n * pPx + 1) return { skipped: `Polymarket cash $${pc.toFixed(2)}` };

    try { await pmPreview({ slug: L.pm.slug, side: L.pm.side, price: pPx, qty: n }); } // Polymarket would accept it? else buy nothing anywhere
    catch (e) { return { skipped: `Polymarket preview refused: ${e.message.slice(0, 120)}` }; }
    const rec = { t: Date.now(), day: today, mode: 'live', key: o.key, label: o.label, game: o.game, kind: o.kind, contracts: n, yesOn: o.best.yesOn, noOn: o.best.noOn,
      kalshi: { ...L.kalshi, px: kPx }, pm: { side: L.pm.side, slug: L.pm.slug, px: pPx }, yCost: s.yCost, nCost: s.nCost, fees: s.fees, profit: s.profit, status: 'starting', steps: [] };
    const save = () => { const A = readLive(); const i = A.findIndex(x => x.t === rec.t && x.key === rec.key); if (i >= 0) A[i] = rec; else A.push(rec); writeLive(A); };
    save();

    // LEG 1: Kalshi fill-or-kill
    let k1;
    try { k1 = await kalshiOrder({ ticker: L.kalshi.ticker, side: L.kalshi.side, action: 'buy', count: n, price: kPx, tif: 'fill_or_kill' }); }
    catch (e) { rec.status = 'kalshi-error'; rec.steps.push(e.message); save(); return rec; }
    const kFilled = +k1.fill_count || 0; rec.steps.push(`Kalshi ${L.kalshi.side} ${kFilled}/${n} @${kPx}`); rec.kalshi.orderId = k1.order_id;
    if (kFilled < n) { if (kFilled === 0) { rec.status = 'missed'; save(); return rec; } } // FOK: 0 or n; partial treated below
    // LEG 2: Polymarket fill-or-kill, one retry 1¢ worse if still a lock
    let p2 = null, tries = [pPx];
    const retryPx = +(pPx + 0.01).toFixed(2), retryProfit = 1 - kPx - retryPx - kFee(kPx) - pFee(retryPx);
    if (retryPx <= 0.99 && retryProfit > 0.002) tries.push(retryPx);
    for (const px of tries) {
      try { p2 = await pmFok({ slug: L.pm.slug, side: L.pm.side, price: px, qty: kFilled }); rec.steps.push(`Polymarket ${L.pm.side} ${p2.filled}/${kFilled} @${px} ${p2.state || ''}`); }
      catch (e) { rec.steps.push(`Polymarket error: ${e.message}`); p2 = { filled: 0 }; }
      if (p2.filled >= kFilled) { rec.pm.px = px; break; }
    }
    if (p2 && p2.filled >= kFilled) {
      rec.status = 'locked'; rec.pm.orderId = p2.id; rec.contracts = kFilled;
      const kSpend = kPx * kFilled, pSpend = rec.pm.px * kFilled; // FOK limits = most we paid (fills can be better)
      if (kIsYes) { rec.yCost = +kSpend.toFixed(2); rec.nCost = +pSpend.toFixed(2); } else { rec.yCost = +pSpend.toFixed(2); rec.nCost = +kSpend.toFixed(2); }
      rec.fees = +((kFee(kPx) + pFee(rec.pm.px)) * kFilled).toFixed(2); rec.profit = +(kFilled - rec.yCost - rec.nCost - rec.fees).toFixed(2);
      save(); return rec;
    }
    // UNWIND: sell the Kalshi leg back (limit a few cents under the best bid, immediate-or-cancel)
    const hedged = p2?.filled || 0, toSell = kFilled - hedged;
    let sold = 0;
    try {
      const bids = await EXEC.kalshiLadder(get, L.kalshi.ticker, L.kalshi.side === 'yes' ? 'no' : 'yes'); // our side's bids = 1 − opposite ladder
      const bestBid = bids.length ? +(1 - bids[0].p).toFixed(2) : 0.01;
      const u = await kalshiOrder({ ticker: L.kalshi.ticker, side: L.kalshi.side, action: 'sell', count: toSell, price: Math.max(0.01, +(bestBid - 0.03).toFixed(2)), tif: 'immediate_or_cancel', reduceOnly: true });
      sold = +u.fill_count || 0; rec.steps.push(`Unwound Kalshi ${sold}/${toSell} near ${bestBid}`);
      const sellAvg = u.avg != null ? (L.kalshi.side === 'yes' ? +u.avg : 1 - +u.avg) : Math.max(0.01, bestBid - 0.03); // u.avg is in YES-book terms
      rec.loss = +(-((kPx - sellAvg) * sold + 0.07 * kPx * (1 - kPx) * kFilled + 0.07 * sellAvg * (1 - sellAvg) * sold)).toFixed(2); // round trip cost (negative)
    } catch (e) { rec.steps.push(`Unwind error: ${e.message}`); }
    rec.status = sold >= toSell ? 'unwound' : 'UNHEDGED'; save();
    if (rec.status === 'UNHEDGED' || hedged > 0) { halt(`Leg mismatch on ${rec.label}: ${toSell - sold} Kalshi contracts unhedged${hedged ? `, ${hedged} hedged on Polymarket` : ''}.`, rec);
      if (notify) await notify({ halt: true, rec }).catch(() => {}); }
    return rec;
  } finally { busy = false; }
}
async function kalshiShardCash() { const r = await kReq('GET', '/portfolio/balance'); const m = {}; for (const b of r.balance_breakdown || []) m[b.exchange_index] = +b.balance; return m; }
async function marketShard(ticker) { const r = await fetch(K + '/markets/' + ticker, { signal: AbortSignal.timeout(10000) }).then(x => x.json()).catch(() => null); const ex = r?.market?.exchange_index; return Number.isInteger(ex) ? ex : 0; }
// Moves the user's own cash between Kalshi engines (never leaves Kalshi). Only called from Amos's button on the Mac board.
async function kalshiShardTransfer(dollars, from, to) {
  const amount = Math.round(+dollars * 10000); // Kalshi wants centicents: $1 = 10,000
  if (!(amount > 0) || from === to) throw new Error('bad transfer');
  return kReq('POST', '/portfolio/intra_exchange_instance_transfer', { source: 'event_contract', destination: 'event_contract', amount, client_transfer_id: crypto.randomUUID(), source_exchange_shard: +from, destination_exchange_shard: +to });
}
async function kalshiBalanceDetail() { const r = await kReq('GET', '/portfolio/balance'); let alloc = null; try { alloc = await kReq('GET', '/portfolio/target_balance_allocation'); } catch (e) { alloc = { error: e.message }; } return { total: r.balance_dollars ?? r.balance, breakdown: r.balance_breakdown || null, alloc }; }
// Marks a lock settled once its Kalshi market has a result (frees 'max open'). Public data, no key.
async function settleLocks() {
  const A = readLive(); let changed = 0;
  for (const r of A) { if (r.status !== 'locked' || r.settled || !r.kalshi?.ticker) continue;
    try { const j = await fetch(K + '/markets/' + r.kalshi.ticker, { signal: AbortSignal.timeout(10000) }).then(x => x.json()); const m = j.market || {};
      if (m.result || /settled|finalized|determined/.test(String(m.status))) { r.settled = true; r.settledAt = Date.now(); r.result = m.result || null; changed++; } } catch {} await sleep(400); }
  if (changed) writeLive(A); return changed;
}
function todayNumbers(day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })) {
  const A = readLive().filter(r => new Date(r.t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) === day);
  const locked = A.filter(r => r.status === 'locked'), lost = A.reduce((a, r) => a + (r.loss || 0), 0);
  return { locks: locked.length, lockedProfit: +locked.reduce((a, r) => a + r.profit, 0).toFixed(2), missed: A.filter(r => r.status === 'missed').length,
    unwound: A.filter(r => r.status === 'unwound').length, errors: A.filter(r => /error/.test(r.status)).length, loss: +lost.toFixed(2), net: +(locked.reduce((a, r) => a + r.profit, 0) + lost).toFixed(2) };
}
module.exports = { settleLocks, todayNumbers, halt, kalshiShardTransfer, kalshiShardCash, kalshiBalanceDetail, liveTrade, liveSummary, clearHalt, halted, kalshiBalance, kalshiKey, kalshiTestOrder };
