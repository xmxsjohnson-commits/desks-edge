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
const LAG_DELAYS = [500, 1000, 1500, 2000, 2500, 2500]; // fill-lag re-read backoff: ~10s in total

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
  let res; try { res = await ACC._post('/v1/orders', pmParams({ slug, side, price, qty })); } catch (e) { return { id: null, state: 'POST_ERROR: ' + e.message, filled: 0, uncertain: true }; }
  const id = res.id || res.order?.id || null;
  if (id) OWNER.appendArbOrder({ orderId: id, slug, side: side === 'long' ? 'yes' : 'no', price, qty });
  let o = null;
  for (let i = 0; i < 6 && id; i++) { await sleep(i ? 500 : 250); try { o = await ACC.fetchOrder(id); } catch {} if (o && /FILLED|CANCELED|REJECTED|EXPIRED/.test(String(o.state))) break; }
  // Trust only Polymarket's own filled count. An EXPIRED/CANCELED fill-or-kill has leavesQuantity 0 too, so "quantity − leaves" falsely reads as filled (Chicago 11/25).
  const cum = o ? parseFloat(o.cumQuantity ?? o.filledQuantity ?? 0) || 0 : 0;
  const filled = o && /FILLED/.test(String(o.state)) && !/PARTIAL/.test(String(o.state)) ? (cum || +o.quantity || 0) : cum;
  return { id, state: o?.state || null, filled, uncertain: !id || !o || !/FILLED|CANCELED|REJECTED|EXPIRED/.test(String(o.state)) };
}
async function pmHeld(slug, side) { let e0; for (let i = 0; i < 3; i++) { try { const q = await ACC.qtyAvailable(slug), want = side === 'long' ? 'yes' : 'no'; return q.side === want ? +q.held || 0 : 0; } catch (e) { e0 = e; await sleep(1500); } } throw e0; } // 3 tries, then throws (never guesses 0)
async function pmCash() { try { const b = await ACC._get('/v1/account/balances'); const x = (b.balances || [b])[0] || {}; return +(x.buyingPower?.value ?? x.availableBalance?.value ?? x.buyingPower ?? x.cash ?? NaN); } catch { return NaN; } }

// ---------- ledger, caps, halt ----------
function readLive() { try { return JSON.parse(fs.readFileSync(LIVE, 'utf8')); } catch { return []; } }
function writeLive(L) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(LIVE, JSON.stringify(L.slice(-5000))); }
function halted() { try { return JSON.parse(fs.readFileSync(HALT, 'utf8')); } catch { return null; } }
function halt(reason, rec) { fs.writeFileSync(HALT, JSON.stringify({ t: Date.now(), reason, rec })); }
function clearHalt() { try { fs.unlinkSync(HALT); } catch { fs.writeFileSync(HALT, 'null'); } try { fs.writeFileSync(path.join(DATA, 'arb-breaker.json'), JSON.stringify({ t: Date.now() })); } catch {} } // clearing also resets the safety breaker (only trades after now count)
function liveSummary() {
  const L = readLive().filter(x => x.status === 'locked'), today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), wk = Date.now() - 7 * 864e5;
  // Honest money: profit counts only once cash is back (settled or cashed out). Unsettled locks are "pending". Failed trades (one leg, wrong pair) count their losses.
  const ALL = readLive(), real = x => x.realized != null ? +x.realized : x.status === 'locked' && x.settled ? +(x.profit || 0) : -Math.abs(+(x.loss || 0));
  const sum = xs => { const ids = new Set(xs.map(x => x.t + '|' + x.key)); const ys = ALL.filter(x => ids.has(x.t + '|' + x.key) || (x.status !== 'locked' && (Math.abs(x.loss || 0) > 0 || x.realized != null) && xs.dayOk(x)));
    return { locks: xs.length, deployed: +xs.reduce((t, x) => t + x.yCost + x.nCost + x.fees, 0).toFixed(2), profit: +ys.reduce((t, x) => t + real(x), 0).toFixed(2),
      pending: +xs.filter(x => !x.settled).reduce((t, x) => t + (x.profit || 0), 0).toFixed(2), failed: ys.filter(x => x.status !== 'locked').length }; };
  const tag = (xs, f) => Object.assign(xs, { dayOk: f });
  const open = L.filter(x => !x.settled);
  return { today: sum(tag(L.filter(x => x.day === today), x => x.day === today)), week: sum(tag(L.filter(x => x.t >= wk), x => x.t >= wk)), allTime: sum(tag(L.slice(), () => true)), openUsd: +open.reduce((t, x) => t + x.yCost + x.nCost, 0).toFixed(2),
    recent: readLive().slice(-20).reverse(), halted: halted(),
    // every live attempt, oldest first, for the Arb tab's performance chart
    history: readLive().map(x => ({ t: x.t, day: x.day, label: x.label, kind: x.kind || 'game', status: x.status, cost: +((x.yCost || 0) + (x.nCost || 0) + (x.fees || 0)).toFixed(2),
      profit: x.realized != null ? Math.max(0, +x.realized) : x.status === 'locked' && x.settled ? +(x.profit || 0) : 0, pending: x.status === 'locked' && !x.settled ? +(x.profit || 0) : 0, loss: x.realized != null ? Math.min(0, +x.realized) : -Math.abs(+(x.loss || 0)), settled: !!x.settled, result: x.result || null })) };
}

// ---------- the trade ----------
let busy = false;
// ---------- low-cash alert: Artie found a lock but the right wallet is short. One ping per wallet per 6 hours. ----------
const SHARD_NAME = { 0: 'football / hockey / soccer engine', 3: 'basketball engine' }, LOW_SENT = new Map();
function lowCash(key, where, have, need, label, cashBy) {
  if (Date.now() - (LOW_SENT.get(key) || 0) < 6 * 3600e3) return; LOW_SENT.set(key, Date.now());
  const others = cashBy ? Object.entries(cashBy).filter(([s, v]) => key !== 'k' + s && +v >= need - have + 1).map(([s, v]) => `${SHARD_NAME[s] || 'engine ' + s} has $${(+v).toFixed(2)}`) : [];
  try { require('./notify-style').send({ who: 'arb', verb: 'LOW CASH', what: where, priority: 4, tab: 'settings',
    line1: `Artie skipped a lock (${label}): ${where} has $${(+have).toFixed(2)}, needs about $${(+need).toFixed(2)}.`,
    line2: others.length ? `Move $${Math.ceil(need - have + 1)} over in Settings → Kalshi & arb bot (${others.join('; ')}).` : (key === 'pm' ? 'Add cash to Polymarket to catch more locks.' : 'Add cash to Kalshi, or move it between engines in Settings → Kalshi & arb bot.') }).catch(() => {}); } catch {}
}
async function liveTrade(get, o, X, EXEC, notify) {
  if (busy) return null; busy = true;
  try {
    if (halted()) return { skipped: 'halted' };
    const L = EXEC.legsFor(o);
    const [kL, pL] = await Promise.all([EXEC.kalshiLadder(get, L.kalshi.ticker, L.kalshi.side), EXEC.pmLadder(get, L.pm.slug, L.pm.side)]);
    const kIsYes = o.best.yesOn === 'Kalshi';
    const kFee = p => 0.07 * p * (1 - p), pFee = p => (L.pm.fee ?? 0.07) * p * (1 - p);
    const s = EXEC.size(kIsYes ? kL : pL, kIsYes ? pL : kL, { yesFee: kIsYes ? kFee : pFee, noFee: kIsYes ? pFee : kFee, maxPerSideUsd: +X.maxPerSideUsd, minProfit: (+X.minLockCents || 2) / 100 });
    if (s.n < (+X.minContracts || 5) || s.profit < (+X.minLockUsd || 0.10)) return { skipped: s.n < 1 ? 'no contracts left at a lock price' : `too small: ${s.n} contracts, +$${s.profit.toFixed(2)} (needs 5+ and $0.10+)` };
    const n = s.n, kCost = kIsYes ? s.yCost : s.nCost, pCost = kIsYes ? s.nCost : s.yCost;
    // worst price on each ladder for n contracts = our fill-or-kill limit
    const worst = (lad, q) => { let left = q; for (const l of lad) { left -= l.q; if (left <= 0) return l.p; } return null; };
    const kPx = worst(kL, n), pPx = worst(pL, n); if (kPx == null || pPx == null) return { skipped: 'order book too thin' };
    // Polymarket is the leg that has failed to fill (Chicago 11/25). Only go if its book shows 2x our size at our price, so a moving book can't leave Kalshi alone.
    const pDepth = pL.filter(l => l.p <= pPx + 1e-9).reduce((t, l) => t + l.q, 0); if (pDepth < 2 * n) return { skipped: `Polymarket depth ${Math.floor(pDepth)} < 2x ${n} contracts` };
    // own caps (Amos's numbers)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), all = readLive(), locked = all.filter(x => x.status === 'locked');
    const spentToday = locked.filter(x => x.day === today).reduce((t, x) => t + x.yCost + x.nCost, 0);
    const openUsd = locked.filter(x => !x.settled).reduce((t, x) => t + x.yCost + x.nCost, 0);
    if (!(+X.dailyCapUsd > 0) || !(+X.maxPerSideUsd > 0)) return { skipped: 'daily cap / per-side cap not set: live needs both' };
    if (spentToday + kCost + pCost > +X.dailyCapUsd) return { skipped: 'daily cap' };
    if (+X.maxOpenUsd && openUsd + kCost + pCost > +X.maxOpenUsd) return { skipped: 'open cap' };
    const shard = await marketShard(L.kalshi.ticker), cashBy = await kalshiShardCash(), kb = cashBy[shard] || 0; // Kalshi only spends cash on the market's own engine (shard)
    if (kb < n * kPx + 1) { lowCash('k' + shard, `Kalshi ${SHARD_NAME[shard] || 'engine ' + shard}`, kb, n * kPx + 1, o.label, cashBy); return { skipped: `Kalshi shard ${shard} cash $${kb.toFixed(2)}` }; }
    const pc = await pmCash(); if (Number.isFinite(pc) && pc < n * pPx + 1) { lowCash('pm', 'Polymarket', pc, n * pPx + 1, o.label, null); return { skipped: `Polymarket cash $${pc.toFixed(2)}` }; }

    try { await pmPreview({ slug: L.pm.slug, side: L.pm.side, price: pPx, qty: n }); } // Polymarket would accept it? else buy nothing anywhere
    catch (e) { return { skipped: `Polymarket preview refused: ${e.message.slice(0, 120)}` }; }
    let kBefore, pBefore; try { kBefore = (await kalshiHeld(L.kalshi.ticker))[L.kalshi.side] || 0; pBefore = await pmHeld(L.pm.slug, L.pm.side); }
    catch (e) { return { skipped: 'could not read both accounts before trading: ' + e.message.slice(0, 80) }; }
    const rec = { t: Date.now(), day: today, mode: 'live', key: o.key, label: o.label, game: o.game, kind: o.kind, contracts: n, yesOn: o.best.yesOn, noOn: o.best.noOn,
      kalshi: { ...L.kalshi, px: kPx }, pm: { side: L.pm.side, slug: L.pm.slug, px: pPx }, yCost: s.yCost, nCost: s.nCost, fees: s.fees, profit: s.profit, status: 'starting', steps: [], before: { k: kBefore, p: pBefore } };
    const save = () => { const A = readLive(); const i = A.findIndex(x => x.t === rec.t && x.key === rec.key); if (i >= 0) A[i] = rec; else A.push(rec); writeLive(A); };
    save();

    // LEG 1: Kalshi fill-or-kill
    let k1;
    try { k1 = await kalshiOrder({ ticker: L.kalshi.ticker, side: L.kalshi.side, action: 'buy', count: n, price: kPx, tif: 'fill_or_kill' }); }
    catch (e) { rec.steps.push(e.message); await sleep(2000);
      let d = null; try { d = ((await kalshiHeld(L.kalshi.ticker))[L.kalshi.side] || 0) - kBefore; } catch {}
      if (d === 0) { rec.status = 'kalshi-error'; save(); return rec; }
      if (d == null || d < 0) { rec.status = 'UNVERIFIED'; rec.steps.push('Kalshi order errored and the account could not be read'); save(); halt(`Kalshi order on ${rec.label} errored and Artie can't confirm whether it filled. Check Kalshi.`, rec); if (notify) await notify({ halt: true, rec }).catch(() => {}); return rec; }
      rec.steps.push(`Kalshi errored but the account shows ${d} filled: hedging those`); k1 = { fill_count: d, order_id: null }; }
    const kFilled = +k1.fill_count || 0; rec.steps.push(`Kalshi ${L.kalshi.side} ${kFilled}/${n} @${kPx}`); rec.kalshi.orderId = k1.order_id;
    if (kFilled < n) { if (kFilled === 0) { rec.status = 'missed'; save(); return rec; } } // FOK: 0 or n; partial treated below
    // LEG 2: Polymarket fill-or-kill, one retry 1¢ worse if still a lock
    let p2 = null, tries = [pPx];
    const retryPx = +(pPx + 0.01).toFixed(2), retryProfit = 1 - kPx - retryPx - kFee(kPx) - pFee(retryPx);
    if (retryPx <= 0.99 && retryProfit > 0.002) tries.push(retryPx);
    let pmPxUsed = pPx;
    for (const px of tries) { pmPxUsed = px;
      try { p2 = await pmFok({ slug: L.pm.slug, side: L.pm.side, price: px, qty: kFilled }); rec.steps.push(`Polymarket ${L.pm.side} ${p2.filled}/${kFilled} @${px} ${p2.state || ''}`); }
      catch (e) { rec.steps.push(`Polymarket error: ${e.message}`); p2 = { filled: 0 }; }
      if (p2.filled >= kFilled) { rec.pm.px = px; break; }
      if (p2.uncertain) { rec.steps.push('Polymarket answer unclear: no retry, reading the account'); break; }
    }
    // Polymarket's own order state (FILLED/CANCELED/...) is the evidence; the positions read ~1.5s later can LAG behind a fill.
    // If the two disagree, re-read with backoff for ~10s. If they still disagree: HALT. Never unwind Kalshi on a disagreement (that is how a naked Polymarket leg got marked "unwound").
    const orderSure = !!p2 && !p2.uncertain; // order reached a terminal state we read ourselves
    let pDelta = null, pErr = null;
    const readPm = async () => { try { pDelta = (await pmHeld(L.pm.slug, L.pm.side)) - pBefore; pErr = null; } catch (e) { pDelta = null; pErr = e; } };
    await sleep(1500); await readPm();
    if (pErr) rec.steps.push('Polymarket account read failed: ' + String(pErr.message).slice(0, 80));
    if (orderSure && (pDelta == null || pDelta !== (p2.filled || 0)) && !(pDelta > kFilled)) {
      rec.steps.push(`Polymarket account shows ${pDelta ?? '?'} new contracts but the order says ${p2.filled || 0} (${p2.state || 'state ?'}): re-reading for ~${LAG_DELAYS.reduce((a, b) => a + b, 0) / 1000}s`);
      let waited = 0;
      for (const d of LAG_DELAYS) { await sleep(d); waited += d; await readPm(); if (pDelta != null && (pDelta === (p2.filled || 0) || pDelta > kFilled)) break; }
      if (pDelta != null && pDelta === (p2.filled || 0)) rec.steps.push(`Polymarket account caught up after ${(1.5 + waited / 1000).toFixed(1)}s: ${pDelta} contracts, matches the order`);
      else if (!(pDelta > kFilled)) {
        rec.status = 'UNVERIFIED'; rec.contracts = kFilled; rec.pm.orderId = p2.id || null;
        rec.steps.push(`Still disagree after ~${(1.5 + waited / 1000).toFixed(1)}s (account ${pDelta ?? 'unreadable'}, order ${p2.filled || 0}): HALTED, Kalshi leg NOT unwound`); save();
        halt(`Polymarket account and order disagree on ${rec.label} (account ${pDelta ?? 'unreadable'}, order ${p2.filled || 0} of ${kFilled}). Kalshi leg left alone. Check both accounts.`, rec); if (notify) await notify({ halt: true, rec }).catch(() => {}); return rec;
      }
    }
    if (pDelta == null || pDelta > kFilled || (orderSure && pDelta !== (p2.filled || 0))) {
      rec.steps.push(`Polymarket account shows ${pDelta ?? '?'} new contracts (order said ${p2?.filled || 0})`);
      rec.status = 'UNVERIFIED'; rec.contracts = kFilled; rec.pm.orderId = p2?.id || null; save(); halt(`Polymarket leg on ${rec.label} doesn't match the order (${pDelta ?? 'unreadable'} vs ${kFilled} needed). Check both accounts.`, rec); if (notify) await notify({ halt: true, rec }).catch(() => {}); return rec;
    }
    if (pDelta !== (p2?.filled || 0)) { // only reachable when the order outcome itself was unclear: the account is the only evidence
      rec.steps.push(`Polymarket account shows ${pDelta} new contracts (order said ${p2?.filled || 0})`);
      p2 = { ...(p2 || {}), filled: pDelta };
      if (pDelta === kFilled && rec.pm.px == null) rec.pm.px = pPx;
    }
    if (p2 && p2.filled >= kFilled) {
      rec.status = 'locked'; rec.pm.orderId = p2.id; rec.contracts = kFilled;
      const kSpend = kPx * kFilled, pSpend = rec.pm.px * kFilled; // FOK limits = most we paid (fills can be better)
      if (kIsYes) { rec.yCost = +kSpend.toFixed(2); rec.nCost = +pSpend.toFixed(2); } else { rec.yCost = +pSpend.toFixed(2); rec.nCost = +kSpend.toFixed(2); }
      rec.fees = +((kFee(kPx) + pFee(rec.pm.px)) * kFilled).toFixed(2); rec.profit = +(kFilled - rec.yCost - rec.nCost - rec.fees).toFixed(2);
      save();
      const v = await verifyLock(rec, kBefore, pBefore); rec.verified = v;
      if (!v.ok) { rec.status = 'UNVERIFIED'; rec.steps.push(`Account check failed: Kalshi holds ${v.kHave ?? '?'}/${v.kNeed ?? rec.contracts}, Polymarket holds ${v.pHave ?? '?'}/${v.pNeed ?? rec.contracts}${v.error ? ' (' + v.error + ')' : ''}`); save();
        halt(`Lock on ${rec.label} could not be confirmed in both accounts. Live trading stopped until you check it.`, rec); if (notify) await notify({ halt: true, rec }).catch(() => {}); }
      return rec;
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
    rec.status = sold >= toSell ? 'unwound' : 'UNHEDGED';
    { // leftover (partly hedged / partly unwound) positions are still real: remember exactly what is held so settlement can book the true P&L
      const kHeld = +(kFilled - sold).toFixed(6), lossK = rec.loss != null ? rec.loss : -(kFee(kPx) * kFilled), pPxH = rec.pm.px ?? pmPxUsed;
      if (kHeld > 1e-9 || hedged > 1e-9) rec.left = { kHeld, pHeld: hedged, base: +(lossK - kPx * kHeld - pPxH * hedged - pFee(pPxH) * hedged).toFixed(4) };
    }
    try { const kLeft = ((await kalshiHeld(L.kalshi.ticker))[L.kalshi.side] || 0) - kBefore; if (kLeft !== hedged) { rec.status = 'UNHEDGED'; rec.steps.push(`Account check: Kalshi still holds ${kLeft}, Polymarket hedges ${hedged}`); } }
    catch (e) { rec.status = 'UNHEDGED'; rec.steps.push('Kalshi account read failed after unwind'); }
    save();
    if (rec.status === 'UNHEDGED' || hedged > 0) { halt(`Leg mismatch on ${rec.label}: ${toSell - sold} Kalshi contracts unhedged${hedged ? `, ${hedged} hedged on Polymarket` : ''}.`, rec);
      if (notify) await notify({ halt: true, rec }).catch(() => {}); }
    return rec;
  } finally { busy = false; }
}

// After every lock, read BOTH accounts and confirm the positions really exist (catches any misread fill, like Chicago 11/25).
async function kalshiHeld(ticker) {
  const r = await kReq('GET', '/portfolio/positions?ticker=' + encodeURIComponent(ticker));
  const p = (r.market_positions || []).find(x => x.ticker === ticker); if (!p) return { yes: 0, no: 0 };
  const n = parseFloat(p.position_fp ?? p.position ?? 0) || 0; return { yes: Math.max(0, n), no: Math.max(0, -n) };
}
async function verifyLock(rec, kBefore = 0, pBefore = 0) { // exact change since just before this trade
  const kNeed = rec.contracts, pNeed = rec.contracts;
  for (let i = 0; i < 3; i++) {
    try {
      const kHave = ((await kalshiHeld(rec.kalshi.ticker))[rec.kalshi.side] || 0) - kBefore, pHave = (await pmHeld(rec.pm.slug, rec.pm.side)) - pBefore;
      if (Math.abs(kHave - kNeed) < 1e-9 && Math.abs(pHave - pNeed) < 1e-9) return { ok: true, kHave, pHave };
      if (i === 2) return { ok: false, kHave, kNeed, pHave, pNeed };
    } catch (e) { if (i === 2) return { ok: false, error: e.message }; }
    await sleep(3000);
  }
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
// Marks a trade settled once its Kalshi market has a result (frees 'max open'). Public data, no key.
// A pair is booked as a WIN only when BOTH legs check out against the actual result: the Kalshi leg's winner and Polymarket's own resolution must be OPPOSITE
// (exactly one leg paid $1 per contract). Anything else (both lost, both won, a void/zero payout, no Polymarket result yet) is never counted as a win.
// Leftovers (a partly hedged trade, or an early exit whose second leg did not sell) are booked at their true realized P&L, win or lose.
const pmSum = (rows, slug, since) => { let any = false, sum = 0;
  for (const t of rows || []) { if (t.kind !== 'resolution' || t.slug !== slug) continue; const ms = Date.parse(t.time); if (since && Number.isFinite(ms) && ms < since) continue; sum += +t.pnl || 0; any = true; } // only resolutions after the trade (not older ones on the same market)
  return any ? sum : null; };
// pure: verdict for a locked pair. res = Kalshi 'yes'|'no'; pm = Polymarket resolution P&L for the slug (null = not seen yet)
function judgeLock(r, res, pm) {
  const kWon = res === r.kalshi.side;
  if (pm == null) return { v: 'wait' };
  if (pm === 0) return { v: 'unverified', why: 'Polymarket leg resolved at $0 P&L (void or unreadable): not counted as a win' };
  const pmWon = pm > 0;
  if (kWon && !pmWon) return { v: 'win', kWon, pmWon };                 // Kalshi paid, Polymarket leg lost: the lock paid
  if (!kWon && pmWon) return { v: 'win', kWon, pmWon };                 // Polymarket paid, Kalshi leg lost: the lock paid
  if (!kWon && !pmWon) return { v: 'broken', kWon, pmWon, why: `both legs lost (Kalshi ${res}, Polymarket resolution ${pm.toFixed(2)})` };
  return { v: 'unverified', kWon, pmWon, why: `both legs paid (Kalshi ${res}, Polymarket resolution +${pm.toFixed(2)}): not the pair we booked, not counted as a win` };
}
// pure: realized P&L of a leftover = cash already booked (left.base) + $1 per contract still held on a leg that won
function bookLeftover(left, res, kSide, pm) {
  const kWon = res === kSide, needPm = left.pHeld > 1e-9;
  if (needPm && (pm == null || pm === 0)) return { v: pm === 0 ? 'unverified' : 'wait' };
  const pmWon = needPm && pm > 0;
  return { v: 'book', kWon, pmWon, realized: +(left.base + left.kHeld * (kWon ? 1 : 0) + left.pHeld * (pmWon ? 1 : 0)).toFixed(2) };
}
// Older records (before r.left existed) carry the facts only in their step text. Rebuild it when every number parses; otherwise null (left alone, never guessed).
function deriveLeft(r) {
  if (r.left) return r.left;
  if (r.status !== 'UNHEDGED' && r.status !== 'unwound') return null;
  const st = r.steps || [], num = x => (x == null ? null : +x), kPx = +r.kalshi?.px, cost = (+r.yCost || 0) + (+r.nCost || 0) + (+r.fees || 0);
  if (st.some(x => /EARLY EXIT/.test(x))) {
    const m = st.map(x => /^Kalshi sell (yes|no) ([\d.]+)\/([\d.]+) @([\d.]+)/.exec(x)).filter(Boolean).pop(); if (!m || !(+m[2] > 0)) return null;
    const n = +m[2], px = +m[4]; return { kHeld: 0, pHeld: +r.contracts || n, base: +(n * px - n * 0.07 * px * (1 - px) - cost).toFixed(4) };
  }
  const k = st.map(x => /^Kalshi (yes|no) ([\d.]+)\/([\d.]+) @([\d.]+)/.exec(x)).filter(Boolean).pop(); if (!k || !(kPx > 0)) return null;
  const kFilled = +k[2], u = st.map(x => /^Unwound Kalshi ([\d.]+)\/([\d.]+)/.exec(x)).filter(Boolean).pop();
  const sold = u ? +u[1] : (st.some(x => /^Unwind error/.test(x)) ? 0 : null); if (sold == null) return null;
  const acct = st.map(x => /^Polymarket account shows ([\d.]+) new contracts/.exec(x)).filter(Boolean).pop();
  const pm = st.map(x => /^Polymarket (?:long|short) ([\d.]+)\/([\d.]+) @([\d.]+)/.exec(x)).filter(Boolean).pop();
  const hedged = acct ? +acct[1] : pm ? +pm[1] : 0, pPx = pm ? +pm[3] : (+r.pm?.px || null);
  const kHeld = kFilled - sold; if (!(kHeld > 1e-9 || hedged > 1e-9)) return null; if (hedged > 1e-9 && !(pPx > 0)) return null;
  const lossK = r.loss != null ? -Math.abs(+r.loss) : -(0.07 * kPx * (1 - kPx) * kFilled);
  return { kHeld, pHeld: hedged, base: +(lossK - kPx * kHeld - (pPx || 0) * hedged - 0.07 * (pPx || 0) * (1 - (pPx || 0)) * hedged).toFixed(4) };
}
async function settleLocks() {
  const A = readLive(); let changed = 0, resRows = null, alerts = [];
  const pmResolution = async (slug, since) => { if (!resRows) { resRows = []; try { const snap = await ACC.snapshot(false); resRows = snap.trades || []; } catch {} } return pmSum(resRows, slug, since); };
  const WAIT72 = r => { if (!r.kalshiResultAt) { r.kalshiResultAt = Date.now(); changed++; } if (Date.now() - r.kalshiResultAt > 72 * 3600e3 && r.status !== 'UNVERIFIED') { r.status = 'UNVERIFIED'; r.steps = [...(r.steps || []), 'Kalshi has a result but no usable Polymarket payout seen after 72h']; alerts.push(r); changed++; } };
  for (const r of A) {
    if (!r.kalshi?.ticker || r.settled) continue;
    const left = r.status === 'locked' ? null : deriveLeft(r);
    if (!(r.status === 'locked' || left) || r.realized != null) continue;
    try { const j = await fetch(K + '/markets/' + r.kalshi.ticker, { signal: AbortSignal.timeout(10000) }).then(x => x.json()); const m = j.market || {};
      if (!m.result && !/settled|finalized|determined/.test(String(m.status))) { await sleep(400); continue; }
      const res = String(m.result || '');
      if (res !== 'yes' && res !== 'no') { r.status = 'UNVERIFIED'; r.steps = [...(r.steps || []), `Kalshi settled "${res || m.status}" (not yes/no): check by hand`]; alerts.push(r); changed++; continue; }
      const pm = (left ? left.pHeld > 1e-9 : true) ? await pmResolution(r.pm.slug, r.t) : null;
      if (left) {
        const b = bookLeftover(left, res, r.kalshi.side, pm);
        if (b.v === 'wait') { WAIT72(r); continue; }
        if (b.v === 'unverified') { r.status = 'UNVERIFIED'; r.steps = [...(r.steps || []), 'Leftover Polymarket leg resolved at $0 P&L (void?): check by hand']; alerts.push(r); changed++; continue; }
        r.realized = b.realized; r.settled = true; r.settledAt = Date.now(); r.result = res;
        r.steps = [...(r.steps || []), `Settled leftover: Kalshi ${b.kWon ? 'won' : 'lost'}${left.pHeld > 1e-9 ? `, Polymarket ${b.pmWon ? 'won' : 'lost'}` : ''}: realized ${b.realized >= 0 ? '+$' + b.realized : '−$' + Math.abs(b.realized)}`]; changed++; continue;
      }
      const j2 = judgeLock(r, res, pm);
      if (j2.v === 'wait') { WAIT72(r); continue; }
      if (j2.v === 'broken') { r.status = 'BROKEN'; r.lockedProfit = r.profit; r.profit = null; r.loss = +(r.yCost + r.nCost + r.fees).toFixed(2); r.settled = true; r.settledAt = Date.now(); r.result = res;
        r.steps = [...(r.steps || []), `BROKEN: ${j2.why}`]; alerts.push(r); changed++; continue; }
      if (j2.v === 'unverified') { r.status = 'UNVERIFIED'; r.steps = [...(r.steps || []), `UNVERIFIED: ${j2.why}`]; alerts.push(r); changed++; continue; }
      r.settled = true; r.settledAt = Date.now(); r.result = res; r.verifiedPaid = { kalshiWon: j2.kWon, pmWon: j2.pmWon, pmPnl: +pm.toFixed(2) }; changed++;
    } catch {} await sleep(400); }
  if (changed) writeLive(A);
  if (alerts.length) halt(`${alerts.length} trade(s) didn't settle like a lock (${alerts.map(x => x.label).join(', ')}). Check the Artie tab.`, alerts[0]);
  return changed;
}
function todayNumbers(day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })) {
  const A = readLive().filter(r => new Date(r.t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }) === day);
  const locked = A.filter(r => r.status === 'locked');
  // failed trades: a booked realized P&L (leftover settled) wins over the early round-trip loss; losses are always negative here (older rows stored some as positive)
  const fail = A.filter(r => r.status !== 'locked').map(r => r.realized != null ? +r.realized : -Math.abs(+r.loss || 0)), lost = fail.reduce((a, v) => a + Math.min(0, v), 0), won = fail.reduce((a, v) => a + Math.max(0, v), 0);
  return { locks: locked.length, lockedProfit: +locked.reduce((a, r) => a + r.profit, 0).toFixed(2), missed: A.filter(r => r.status === 'missed').length,
    unwound: A.filter(r => r.status === 'unwound').length, errors: A.filter(r => /error/.test(r.status)).length, loss: +lost.toFixed(2), net: +(locked.reduce((a, r) => a + r.profit, 0) + lost + won).toFixed(2) };
}

// ---------- early exit: sell BOTH legs of a lock when that pays at least as much as waiting for settlement ----------
// A lock pays $1 per pair at settlement. If the two legs' bids, after fees, already add up to that profit (or more), selling now
// gives the same money days sooner and frees the cash for new locks. Both legs sell all-or-nothing; Kalshi first.
const exNum = v => { const n = parseFloat(v && typeof v === 'object' ? v.value : v); return Number.isFinite(n) ? n : null; };
async function pubGet(which, p) {
  if (which === 'k') { const r = await fetch(K + p, { signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error('Kalshi ' + r.status); return r.json(); }
  return ACC._get(p);
}
function walk(ladder, n, fee) { // ladder sorted best (highest) bid first; returns proceeds after fees and the worst price used
  let left = n, gross = 0, fees = 0, worst = null;
  for (const l of ladder) { const q = Math.min(left, l.q); if (q <= 0) continue; gross += q * l.p; fees += q * fee(l.p); worst = l.p; left -= q; if (left <= 1e-9) break; }
  return left > 1e-9 ? null : { gross, fees, net: gross - fees, worst };
}
async function exitQuote(r, get = pubGet) {
  const n = +r.contracts; if (!(n > 0)) return null;
  const ob = (await get('k', `/markets/${r.kalshi.ticker}/orderbook`))?.orderbook_fp || {};
  const kl = ((r.kalshi.side === 'yes' ? ob.yes_dollars : ob.no_dollars) || []).map(([p, q]) => ({ p: +p, q: +q })).filter(x => x.q > 0 && x.p > 0).sort((a, b) => b.p - a.p);
  const d = (await get('p', `/v1/markets/${r.pm.slug}/book`))?.marketData || {};
  const pl = (r.pm.side === 'long' ? (d.bids || []).map(o => ({ p: exNum(o.px), q: +o.qty })) : (d.offers || []).map(o => ({ p: +(1 - exNum(o.px)).toFixed(4), q: +o.qty })))
    .filter(x => x.p != null && x.p > 0 && x.q > 0).sort((a, b) => b.p - a.p);
  const k = walk(kl, n, p => 0.07 * p * (1 - p)), pmC = r.kind === 'future' ? 0.11 : 0.07, pm = walk(pl, n, p => pmC * p * (1 - p)); // futures: keep Polymarket's stated 0.11 (unmeasured) so exits stay conservative
  if (!k || !pm) return { n, depth: false };
  const cost = (+r.yCost || 0) + (+r.nCost || 0) + (+r.fees || 0), proceeds = k.net + pm.net, gain = proceeds - cost;
  return { n, depth: true, kPx: k.worst, pPx: pm.worst, proceeds: +proceeds.toFixed(2), cost: +cost.toFixed(2), gain: +gain.toFixed(2), hold: +(+r.profit).toFixed(2), worthIt: gain > 0 && gain >= +r.profit - 0.005 };
}
async function pmSellFok({ slug, side, price, qty }) { // side 'long' | 'short'; price = named price we receive for that side
  const wire = side === 'long' ? +price : 1 - +price;
  const res = await ACC._post('/v1/orders', { marketSlug: slug, intent: side === 'long' ? 'ORDER_INTENT_SELL_LONG' : 'ORDER_INTENT_SELL_SHORT', type: 'ORDER_TYPE_LIMIT',
    price: { value: wire.toFixed(2), currency: 'USD' }, quantity: qty, tif: 'TIME_IN_FORCE_FILL_OR_KILL', manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC' });
  const id = res.id || res.order?.id || null; let o = null;
  for (let i = 0; i < 6 && id; i++) { await sleep(i ? 500 : 250); try { o = await ACC.fetchOrder(id); } catch {} if (o && /FILLED|CANCELED|REJECTED|EXPIRED/.test(String(o.state))) break; }
  const cum = o ? parseFloat(o.cumQuantity ?? o.filledQuantity ?? 0) || 0 : 0;
  const filled = o && /FILLED/.test(String(o.state)) && !/PARTIAL/.test(String(o.state)) ? (cum || +o.quantity || 0) : cum;
  return { id, state: o?.state || null, filled };
}
async function earlyExit(key, { get = pubGet, by = 'bot' } = {}) {
  if (halted()) throw new Error('Arb bot is halted. Clear the halt first.');
  const A = readLive(), r = A.find(x => (x.key === key || String(x.t) === String(key)) && x.status === 'locked' && !x.settled && x.mode === 'live');
  if (!r) throw new Error('No open live lock with that id.');
  const q = await exitQuote(r, get); if (!q?.depth) throw new Error('Not enough buyers on both books to sell every contract.');
  if (!q.worthIt) throw new Error(`Selling now pays $${q.gain.toFixed(2)}; holding pays $${q.hold.toFixed(2)}. Not worth it yet.`);
  const steps = [];
  const k = await kalshiOrder({ ticker: r.kalshi.ticker, side: r.kalshi.side, action: 'sell', count: q.n, price: q.kPx, tif: 'fill_or_kill' });
  steps.push(`Kalshi sell ${r.kalshi.side} ${k.fill_count}/${q.n} @${q.kPx}`);
  if (!(k.fill_count >= q.n - 1e-9)) { return { ok: false, reason: 'Kalshi buyers moved; nothing sold. The lock is unchanged.', steps }; }
  // Polymarket leg: try the quoted price, then step down while the whole exit still beats what we paid
  let pmFill = 0, px = q.pPx; const floor = Math.max(0.01, q.pPx - 0.03);
  while (px >= floor - 1e-9) { const f = await pmSellFok({ slug: r.pm.slug, side: r.pm.side, price: px, qty: q.n }); steps.push(`Polymarket sell ${r.pm.side} ${f.filled}/${q.n} @${px.toFixed(2)} ${f.state || ''}`); if (f.filled >= q.n - 1e-9) { pmFill = f.filled; break; } px = +(px - 0.01).toFixed(2); }
  if (pmFill < q.n - 1e-9) { r.status = 'UNHEDGED'; r.steps = [...(r.steps || []), ...steps, 'EARLY EXIT: Polymarket leg still held, Kalshi leg sold'];
    r.left = { kHeld: 0, pHeld: q.n, base: +(q.n * q.kPx - q.n * 0.07 * q.kPx * (1 - q.kPx) - ((+r.yCost || 0) + (+r.nCost || 0) + (+r.fees || 0))).toFixed(4) }; writeLive(A);
    halt(`Early exit sold the Kalshi leg of ${r.label} but the Polymarket leg did not sell. You hold it alone. Sell or hold it on Polymarket.`); throw new Error('Polymarket leg did not sell. Bot halted; see the Arb tab.'); }
  const pmNet = q.n * px - q.n * (r.kind === 'future' ? 0.11 : 0.07) * px * (1 - px), kNet = q.n * q.kPx - q.n * 0.07 * q.kPx * (1 - q.kPx), gain = kNet + pmNet - q.cost;
  r.settled = true; r.settledAt = Date.now(); r.exited = { t: Date.now(), by, kPx: q.kPx, pPx: px, proceeds: +(kNet + pmNet).toFixed(2), gain: +gain.toFixed(2), heldProfit: r.profit };
  r.profit = +gain.toFixed(2); r.steps = [...(r.steps || []), ...steps]; writeLive(A);
  return { ok: true, gain: +gain.toFixed(2), was: r.exited.heldProfit, steps };
}
// called by the arb bot every few minutes: alert (or, in auto mode, exit) when an open lock can be cashed out early
const EX_ALERTED = new Map();
async function earlyExitScan(X, get, notifyStyle) {
  const mode = X.earlyExit || 'alert'; if (mode === 'off' || halted()) return [];
  const out = [];
  for (const r of readLive().filter(x => x.status === 'locked' && !x.settled && x.mode === 'live' && x.kalshi?.ticker && x.pm?.slug)) {
    let q = null; try { q = await exitQuote(r, get); } catch { continue; }
    if (!q?.depth || !q.worthIt) continue;
    out.push({ key: r.key, label: r.label, ...q });
    if (mode === 'auto') { try { const e = await earlyExit(r.key, { get, by: 'auto' }); if (e.ok && notifyStyle) notifyStyle.send({ who: 'arb', verb: 'CASHED OUT EARLY', what: r.label, priority: 4, tab: 'arb', line1: `Sold both legs: +$${e.gain.toFixed(2)} now (would have been +$${(+e.was).toFixed(2)} at settlement).`, line2: 'Cash is free for new locks.' }); } catch (e) { console.warn('[arb exit]', e.message); } }
    else if (notifyStyle && Date.now() - (EX_ALERTED.get(r.key) || 0) > 6 * 3600e3) { EX_ALERTED.set(r.key, Date.now());
      notifyStyle.send({ who: 'arb', verb: 'CASH OUT EARLY?', what: r.label, priority: 3, tab: 'arb', line1: `Selling both legs now pays +$${q.gain.toFixed(2)} (holding pays +$${q.hold.toFixed(2)}) and frees $${q.cost.toFixed(2)}.`, line2: 'Tap Cash out on the Artie tab.' }); }
  }
  return out;
}

module.exports = { judgeLock, bookLeftover, deriveLeft, LAG_DELAYS, verifyLock, kalshiHeld, exitQuote, earlyExit, earlyExitScan, kReq, kalshiOrder, marketShard, settleLocks, todayNumbers, halt, kalshiShardTransfer, kalshiShardCash, kalshiBalanceDetail, liveTrade, liveSummary, clearHalt, halted, kalshiBalance, kalshiKey, kalshiTestOrder };
