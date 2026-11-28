// account.js: your Polymarket US account. Reads balance/positions/history.
// Orders are ONLY sent from placeOrder(), which requires a fresh exchange preview + a one-time token from a human click, trading switched on, and a per-order cap.
// Credentials live only in config.json on this computer.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CFG = path.join(__dirname, 'config.json');
const API = 'https://api.polymarket.us';

function cfg() { try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch { return {}; } }
function creds() { const c = cfg(); return { keyId: (c.pmKeyId || '').trim(), secret: (c.pmSecret || '').trim() }; }

function sign(secretB64, message) {
  let raw = Buffer.from(secretB64, 'base64');
  if (raw.length === 64) raw = raw.subarray(0, 32);
  if (raw.length !== 32) throw new Error('Secret key should be a base64 Ed25519 key (32 or 64 bytes)');
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(message), key).toString('base64');
}

// Polymarket US Retail API: 25 req/s shared per source IP. A 429 (or a transient 5xx / network error) must be retried
// after >=1 s with backoff, never treated as "no positions" (that refused the Tucker NO exit and the Jeanty YES exit).
const GET_RETRY_MS = [1000, 2000];
let _sleep = ms => new Promise(r => setTimeout(r, ms));
function retryableStatus(s) { return s === 429 || s === 502 || s === 503 || s === 504; }
async function get(p, query) {
  const { keyId, secret } = creds();
  if (!keyId || !secret) throw new Error('not connected');
  const url = new URL(API + p);
  for (const [k, v] of Object.entries(query || {})) if (v != null) [].concat(v).forEach(x => url.searchParams.append(k, x));
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      const ts = Date.now().toString();
      r = await fetch(url, { headers: { 'Content-Type': 'application/json', 'X-PM-Access-Key': keyId, 'X-PM-Timestamp': ts, 'X-PM-Signature': sign(secret, ts + 'GET' + url.pathname) } });
    } catch (e) {
      if (attempt < GET_RETRY_MS.length) { console.warn(`[account] GET ${url.pathname} network error (${e.message}); retry ${attempt + 1} in ${GET_RETRY_MS[attempt]}ms`); await _sleep(GET_RETRY_MS[attempt]); continue; }
      throw e;
    }
    if (r.ok) return r.json();
    const t = await r.text();
    if (retryableStatus(r.status) && attempt < GET_RETRY_MS.length) { console.warn(`[account] GET ${url.pathname} ${r.status}; retry ${attempt + 1} in ${GET_RETRY_MS[attempt]}ms`); await _sleep(GET_RETRY_MS[attempt]); continue; }
    throw new Error(`Polymarket ${r.status}: ${t.slice(0, 160)}`);
  }
}
async function post(p, body) {
  const { keyId, secret } = creds();
  if (!keyId || !secret) throw new Error('Polymarket account not connected');
  const ts = Date.now().toString();
  const r = await fetch(API + p, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'X-PM-Access-Key': keyId, 'X-PM-Timestamp': ts, 'X-PM-Signature': sign(secret, ts + 'POST' + p) } });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error(`Polymarket ${r.status}: ${(j?.message || t).slice(0, 200)}`);
  return j || {};
}
// ---- hard spending limits (enforced here for every caller: human, bot, or bug) ----
const LEDGER = path.join(__dirname, 'data', 'spend.json');
// [auditfix B3] Atomic JSON write (tmp + fsync + rename): a crash mid-write can never leave a truncated ledger.
function atomicWriteJSON(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
// [auditfix B3] Fail closed: a missing spend ledger is a fresh start ([]), but one that exists and won't parse THROWS.
// limits() turns that into ledgerError + caps fully used, and checkLimits() refuses every buy. Exits and cancels never read it.
let lastLedgerErrLog = 0;
function ledger() {
  let text;
  try { text = fs.readFileSync(LEDGER, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return []; throw ledgerCorrupt(`read failed: ${e.message}`); }
  let j;
  try { j = JSON.parse(text); } catch (e) { throw ledgerCorrupt(`parse failed: ${e.message}`); }
  if (!Array.isArray(j)) throw ledgerCorrupt('not an array');
  return j;
}
function ledgerCorrupt(why) {
  const e = new Error(`spend ledger data/spend.json is unreadable (${why})`); e.ledgerCorrupt = true;
  if (Date.now() - lastLedgerErrLog > 60000) { lastLedgerErrLog = Date.now(); console.error(`[spend] LEDGER CORRUPT: ${e.message}. ALL NEW BUYS BLOCKED until it is repaired. Exits and cancels still run.`); }
  return e;
}
function saveLedger(L) { atomicWriteJSON(LEDGER, L); }
const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const money = n => Math.round((+n + Number.EPSILON) * 10000) / 10000; // 4 dp; caps still compared in dollars
function isBuySpendRow(x) {
  if (!x) return false;
  if (x.side === 'SELL' || x.kind === 'exit') return false;
  const intent = String(x.intent || '');
  if (intent.includes('SELL')) return false;
  return true;
}
const EXITS_LEDGER = path.join(__dirname, 'data', 'exits.json');
// Exits must keep working even if exits.json is damaged, so a bad file reads as [] — but it is first preserved as
// exits.json.corrupt-<ts> (never silently overwritten) and logged. Writes are atomic.
function exitLedger() {
  let text;
  try { text = fs.readFileSync(EXITS_LEDGER, 'utf8'); } catch { return []; }
  try { const j = JSON.parse(text); if (Array.isArray(j)) return j; throw new Error('not an array'); }
  catch (e) {
    const keep = `${EXITS_LEDGER}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(EXITS_LEDGER, keep); fs.chmodSync(keep, 0o600); } catch {}
    console.error(`[exit] exits.json unreadable (${e.message}); preserved as ${path.basename(keep)}; exits continue with an empty exit ledger.`);
    try { atomicWriteJSON(EXITS_LEDGER, []); } catch {}
    return [];
  }
}
function saveExitLedger(rows) { atomicWriteJSON(EXITS_LEDGER, rows); }
function isSell(o) {
  if (!o) return false;
  const intent = String(o.intent || '');
  return o.action === 'sell' || o.exit === true || intent === 'ORDER_INTENT_SELL_LONG' || intent === 'ORDER_INTENT_SELL_SHORT';
}
// Default false if missing. Only an explicit true allows NO / BUY_SHORT buys.
function noBuysAllowed() { return cfg().noBuysEnabled === true; }
function refuseNoBuy() { throw new Error('NO buys are off (noBuysEnabled=false)'); }
// Polymarket US wire convention (docs.polymarket.us Orders API, "Understanding Price with Order Intent"):
// price.value is ALWAYS the YES (long) price, for every intent. A NO price X is sent as 1 - X.
// avgPx / price read back on an order are also YES terms. Board, ledgers and alerts keep the NO (named) price.
function wirePrice(side, named) { const p = +named; return side === 'no' ? Math.round((1 - p) * 100) / 100 : Math.round(p * 100) / 100; }
function namedFromWire(intent, wire) { const w = +wire; if (!Number.isFinite(w)) return w; return String(intent || '').includes('SHORT') ? Math.round((1 - w) * 10000) / 10000 : w; }
function exitCountsTowardCap(x) {
  if (!x || x.status === 'skipped') return false;
  if (x.status === 'cancelled' || x.status === 'expired' || x.status === 'rejected') return +x.fillQty > 0;
  return true; // placed, filled, or unknown: count
}
function limits() {
  const c = cfg(), today = dayKey(Date.now());
  let L, ledgerError = null;
  try { L = ledger(); } catch (e) { L = []; ledgerError = e.message; }
  const buy = L.filter(isBuySpendRow);
  const spentTotal = money(buy.reduce((s, x) => s + (+x.cost || 0), 0)), spentToday = money(buy.filter(x => dayKey(x.t) === today).reduce((s, x) => s + (+x.cost || 0), 0));
  const E = exitLedger();
  const exitsToday = E.filter(x => dayKey(x.t) === today && exitCountsTowardCap(x)).length;
  const amosMode = (c.exitsAmosMode === 'auto' || c.exitsAmosMode === 'ask') ? c.exitsAmosMode : 'ask';
  return { totalBudgetUsd: +c.totalBudgetUsd || 0, dailyCapUsd: +c.dailyCapUsd || 0, maxOrderUsd: +c.maxOrderUsd || 25, minScore: +c.minScore || 0, liveEnabled: !!c.liveEnabled, liveMinScore: +c.liveMinScore || 90, minPrice: c.minPrice != null ? +c.minPrice : 0.2, maxPrice: c.maxPrice != null ? +c.maxPrice : 0.8, requireBookAgree: c.requireBookAgree !== false,
    exitsEnabled: !!c.exitsEnabled, exitsAmosMode: amosMode, maxExitsPerDay: +c.maxExitsPerDay || 20, exitsToday,
    noBuysEnabled: c.noBuysEnabled === true,
    spentTotal, spentToday, ordersToday: buy.filter(x => dayKey(x.t) === today).length,
    // [auditfix B3] unreadable spend ledger: report caps as fully used (never $0 spent) and flag it.
    ...(ledgerError ? { ledgerError, spentTotal: +c.totalBudgetUsd || 0, spentToday: +c.dailyCapUsd || 0 } : {}) };
}
function checkLimits(cost) {
  const l = limits();
  if (l.ledgerError) throw new Error(`Blocked: ${l.ledgerError}. No buys until it is repaired.`); // [auditfix B3] fail closed
  if (!l.totalBudgetUsd || !l.dailyCapUsd) throw new Error('Set a total budget and a daily cap first (Results → Connect Polymarket US).');
  if (cost > l.maxOrderUsd) throw new Error(`$${cost.toFixed(2)} is over the per-order cap of $${l.maxOrderUsd}`);
  if (l.spentToday + cost > l.dailyCapUsd + 1e-9) throw new Error(`Daily cap reached: $${l.spentToday.toFixed(2)} of $${l.dailyCapUsd} spent today`);
  if (l.spentTotal + cost > l.totalBudgetUsd + 1e-9) throw new Error(`Total budget reached: $${l.spentTotal.toFixed(2)} of $${l.totalBudgetUsd} spent`);
  return l;
}
// ---- orders: preview -> token -> place (exactly what was previewed) ----
const pending = new Map();
function orderParams(o) {
  const price = Math.round(+o.price * 100) / 100;
  if (!o.slug || !/^[\w.-]+$/.test(o.slug)) throw new Error('bad market');
  if (!(o.side === 'yes' || o.side === 'no')) throw new Error('side must be yes or no');
  if (!(price >= 0.01 && price <= 0.99)) throw new Error('price must be 1¢–99¢');
  if (isSell(o)) {
    // Arb legs are one half of a hedged pair held to settlement. Selling one alone turns a lock into a naked bet. No caller may (Gary's exits, the ticket, the board).
    if (require('./owner').isArbSlug(o.slug)) throw new Error('This position is an Arb lock: both legs are held to settlement. It cannot be sold here.');
    if (!cfg().exitsEnabled) throw new Error('Exits are switched off.');
    const exitIntent = o.side === 'no' ? 'ORDER_INTENT_SELL_SHORT' : 'ORDER_INTENT_SELL_LONG';
    if (o.intent && o.intent !== exitIntent) throw new Error(`Exit intent ${o.intent} does not match side ${o.side}.`);
    const qty = Math.floor((+o.qty + 1e-9) * 100) / 100;
    if (!(qty >= 0.01)) throw new Error('exit quantity must be at least 0.01 contracts');
    const cap = +cfg().maxExitsPerDay || 20;
    const today = dayKey(Date.now());
    const n = exitLedger().filter(x => dayKey(x.t) === today && exitCountsTowardCap(x)).length;
    if (n >= cap) throw new Error(`Daily exit limit reached: ${n} of ${cap}`);
    // Limit sell only. Never /v1/order/close-position. Exits do not count against buy caps.
    // YES exit: SELL_LONG at the YES price. NO exit: SELL_SHORT, price.value = 1 - NO price (YES terms).
    return { marketSlug: o.slug, intent: exitIntent, type: 'ORDER_TYPE_LIMIT', price: { value: wirePrice(o.side, price).toFixed(2), currency: 'USD' }, quantity: qty, tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL', manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_MANUAL' };
  }
  // Enforced here for every caller (preview, place, ticket, autobet). SELL_LONG / YES buys are unaffected.
  if (!noBuysAllowed() && (o.side === 'no' || o.intent === 'ORDER_INTENT_BUY_SHORT')) refuseNoBuy();
  const qty = Math.floor(+o.qty);
  if (!(qty >= 1)) throw new Error('quantity must be at least 1 contract');
  checkLimits(price * qty);
  // Caps are checked on the NO (named) cost above. Wire: BUY_LONG at the YES price; BUY_SHORT at 1 - NO price (YES terms).
  return { marketSlug: o.slug, intent: o.side === 'yes' ? 'ORDER_INTENT_BUY_LONG' : 'ORDER_INTENT_BUY_SHORT', type: 'ORDER_TYPE_LIMIT', price: { value: wirePrice(o.side, price).toFixed(2), currency: 'USD' }, quantity: qty, tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL', manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_MANUAL' };
}
async function previewOrder(o, gate) {
  if (!cfg().tradingEnabled) throw new Error('Trading is switched off. Turn it on in Results → Connect Polymarket.');
  const params = orderParams(o);
  if (gate) await gate(o); // score rules, live rules, freshness
  const prev = await post('/v1/order/preview', { request: params });
  const token = crypto.randomBytes(16).toString('hex');
  pending.set(token, { params, at: Date.now(), o, gate });
  for (const [k, v] of pending) if (Date.now() - v.at > 120000) pending.delete(k);
  return { token, params, preview: prev.order || prev, cost: namedFromWire(params.intent, params.price.value) * params.quantity, payout: params.quantity };
}
async function placeOrder(token) {
  if (!cfg().tradingEnabled) throw new Error('Trading is switched off.');
  const p = pending.get(token); pending.delete(token);
  if (!p || Date.now() - p.at > 120000) throw new Error('Preview expired. Preview again before confirming.');
  const sell = isSell(p.o) || String(p.params?.intent || '').includes('SELL');
  if (sell) {
    if (!cfg().exitsEnabled) throw new Error('Exits are switched off.');
    if (p.gate) await p.gate(p.o); // re-check qtyAvailable, market state
    if (p.params.type !== 'ORDER_TYPE_LIMIT' || (p.params.intent !== 'ORDER_INTENT_SELL_LONG' && p.params.intent !== 'ORDER_INTENT_SELL_SHORT')) throw new Error('Only limit SELL_LONG / SELL_SHORT exits are allowed.');
    const res = await post('/v1/orders', p.params); // never /v1/order/close-position
    const orderId = res.id || res.order?.id || null;
    const named = namedFromWire(p.params.intent, p.params.price.value);
    const row = { t: Date.now(), day: dayKey(Date.now()), slug: p.params.marketSlug, side: 'SELL', heldSide: p.params.intent === 'ORDER_INTENT_SELL_SHORT' ? 'no' : 'yes', intent: p.params.intent, price: named, wirePrice: +p.params.price.value, qty: p.params.quantity,
      proceeds: named * p.params.quantity, orderId, status: 'placed' };
    const E = exitLedger(); E.push(row); saveExitLedger(E);
    cache = null; return { ...res, id: orderId || res.id, params: p.params, exit: true };
  }
  // Defensive: refuse a NO buy even if a stale preview token exists, and before spend is reserved or POST.
  if (!noBuysAllowed() && (p.params.intent === 'ORDER_INTENT_BUY_SHORT' || p.o?.side === 'no')) refuseNoBuy();
  const named = namedFromWire(p.params.intent, p.params.price.value); // NO buys: the NO price we pay at most
  const cost = named * p.params.quantity;
  checkLimits(cost); // re-check at the moment of sending
  if (p.gate) await p.gate(p.o); // live/freshness/score re-check at send time
  const entry = { t: Date.now(), live: !!p.o?.live, slug: p.params.marketSlug, intent: p.params.intent, price: named, wirePrice: +p.params.price.value, qty: p.params.quantity, cost, reserved: cost };
  const L = ledger(); L.push(entry);
  saveLedger(L); // reserve the spend BEFORE sending, so a crash can't double-spend
  const res = await post('/v1/orders', p.params);
  const orderId = res.id || res.order?.id || null;
  if (orderId) { entry.orderId = orderId; try { saveLedger(ledger().map(x => x === entry || (x.t === entry.t && x.slug === entry.slug && !x.orderId) ? { ...x, orderId } : x)); } catch (e) { console.error('[spend] could not tag order id on the reserve row (order IS placed):', orderId, e.message); } }
  cache = null; return { ...res, id: orderId || res.id, params: p.params };
}
async function openOrders() { const r = await get('/v1/orders/open'); return r.orders || []; }
const amt = a => a == null ? null : +(a.value ?? a) || 0;

const CLOSED_STATES = new Set(['ORDER_STATE_CANCELED', 'ORDER_STATE_EXPIRED', 'ORDER_STATE_REJECTED', 'ORDER_STATE_FILLED']);
const OPEN_STATES = new Set(['ORDER_STATE_NEW', 'ORDER_STATE_PARTIALLY_FILLED', 'ORDER_STATE_PENDING_NEW', 'ORDER_STATE_PENDING_REPLACE', 'ORDER_STATE_PENDING_CANCEL', 'ORDER_STATE_PENDING_RISK']);

async function fetchOrder(id) {
  if (!/^[\w-]+$/.test(String(id))) throw new Error('bad order id');
  const r = await get(`/v1/order/${id}`);
  return r.order || r;
}

// Filled notional from a Polymarket order: cumQuantity × avgPx, else cumQuantity × limit price.
// Returns null if the fill qty cannot be determined (caller must leave spend unchanged).
function orderFilledCost(o) {
  if (!o) return null;
  let cum = o.cumQuantity != null ? +o.cumQuantity : NaN;
  if (!Number.isFinite(cum) && o.quantity != null && o.leavesQuantity != null) cum = +o.quantity - +o.leavesQuantity;
  if (!Number.isFinite(cum) || cum < 0) return null;
  const avg = amt(o.avgPx);
  const px = namedFromWire(o.intent, (avg != null && avg > 0) ? avg : amt(o.price)); // BUY_SHORT: NO cost = 1 - YES avgPx
  if (!Number.isFinite(px) || px < 0) return null;
  return money(cum * px);
}

function findSpendEntry(L, o) {
  if (o && o.id) {
    const byId = L.find(x => x.orderId === o.id && isBuySpendRow(x));
    if (byId) return byId;
  }
  if (!o || !o.marketSlug) return null;
  const qty = o.quantity != null ? +o.quantity : null;
  const px = o.price != null ? namedFromWire(o.intent, amt(o.price)) : null;
  const matches = L.filter(x => isBuySpendRow(x) && !x.orderId && !x.creditedAt && x.slug === o.marketSlug
    && (qty == null || +x.qty === qty)
    && (px == null || Math.abs(+x.price - px) < 0.011));
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    console.warn('[spend] no-id fallback matched', matches.length, 'rows for', o.marketSlug, '- refusing to credit');
    return null;
  }
  return matches[0];
}

// Adjust a spend entry down to filled notional once the order is no longer live.
// Never drops below filled notional; never raises above the original reserved amount.
// Open (resting) orders are left at their full reserved cost.
function applyOrderToSpend(o, reason) {
  if (!o || !o.id) return null;
  const state = String(o.state || '');
  if (!CLOSED_STATES.has(state)) return null; // still open, pending, unknown, or replaced: keep full reserve
  const filled = orderFilledCost(o);
  if (filled == null) return null; // uncertain fill: conservative, keep current spend
  const L = ledger();
  const entry = findSpendEntry(L, o);
  if (!entry) return null;
  const reserved = entry.reserved != null ? +entry.reserved : (entry.originalCost != null ? +entry.originalCost : +entry.cost);
  entry.reserved = reserved;
  entry.orderId = o.id;
  entry.fillQty = o.cumQuantity != null ? +o.cumQuantity : null;
  entry.fillPrice = namedFromWire(o.intent || entry.intent, (amt(o.avgPx) && amt(o.avgPx) > 0) ? amt(o.avgPx) : amt(o.price));
  entry.orderState = state;
  // cost must cover the fill, and cannot exceed what we reserved
  const newCost = money(Math.min(reserved, Math.max(0, filled)));
  const prev = +entry.cost || 0;
  if (newCost > prev + 1e-9) {
    // We had credited too much earlier; put filled notional back on the cap.
    entry.cost = newCost;
    entry.credited = money(Math.max(0, reserved - newCost));
    entry.creditNote = 'raised to filled notional';
  } else {
    const delta = money(Math.max(0, prev - newCost));
    entry.cost = newCost;
    if (delta > 0) {
      entry.credited = money((+entry.credited || 0) + delta);
      entry.creditedAt = Date.now();
      entry.creditReason = reason || state;
    }
  }
  // Terminal state and filled notional are known: mark settled so reconcile stops re-fetching.
  const newlySettled = !entry.settled;
  entry.settled = true;
  if (newlySettled || entry.settledAt == null) entry.settledAt = Date.now();
  saveLedger(L);
  if (newlySettled) console.log('[spend] settled', entry.orderId, state, 'cost', entry.cost);
  return { slug: entry.slug, orderId: o.id, reserved, filled, cost: entry.cost, credited: money(Math.max(0, prev - entry.cost)), state };
}

async function creditByOrderId(id, reason) {
  const o = await fetchOrder(id);
  return applyOrderToSpend(o, reason);
}

// For every unsettled spend row with an order id: if the order is still open, keep
// the full reserve; if canceled / expired / rejected / fully filled, set cost to
// filled notional only and mark the row settled so later passes skip it.
let loggedSettledSkip = false;
async function reconcileSpend() {
  const L = ledger();
  let open = [], openOk = false;
  try { open = await openOrders(); openOk = true; } catch (e) { console.warn('[spend] open orders', e.message); }
  // [auditfix2 B7] A reserve row with no orderId means the place response was lost. If the order is working on the exchange,
  // tag the row with its id (match: slug, intent, wire price, qty, created right after the reserve) so it is reconciled and
  // released like any other. Never guesses: an order id already on a row, or any mismatch, is left alone; unmatched rows stay reserved.
  if (openOk) {
    let tagged = 0;
    for (const e of L) {
      if (e.settled || e.orderId || !e.t || Date.now() - e.t < 3000) continue;
      const cand = open.filter(o => o && o.id && (o.marketSlug || o.slug) === e.slug && String(o.intent || '') === String(e.intent || '') && Math.abs((amt(o.price) ?? NaN) - (+e.wirePrice)) < 1e-6 && Math.abs((+o.quantity) - (+e.qty)) < 1e-6
        && !L.some(x => x.orderId === o.id) && (() => { const ct = Date.parse(o.createTime || o.insertTime || ''); return Number.isFinite(ct) && ct >= e.t - 5000 && ct <= e.t + 120000; })());
      if (cand.length === 1) { e.orderId = cand[0].id; tagged++; console.log('[spend] tagged orphan reserve row with order', cand[0].id, e.slug); }
    }
    if (tagged) { try { saveLedger(L); } catch (err) { console.warn('[spend] could not save tagged rows', err.message); } }
  }
  const openIds = new Set(open.map(o => o.id));
  const results = [];
  let skippedSettled = 0;
  for (const e of L) {
    if (e.settled) { skippedSettled++; continue; }
    if (!e.orderId) continue;
    if (openIds.has(e.orderId)) continue; // still live: unfilled remainder stays reserved
    try {
      const r = await creditByOrderId(e.orderId, e.creditReason || 'reconcile');
      if (r) results.push(r);
    } catch (err) {
      console.warn('[spend] reconcile', e.orderId, err.message);
    }
  }
  // One-time confirmation that settled rows are being skipped (avoids a line every minute).
  if (skippedSettled && !loggedSettledSkip) {
    loggedSettledSkip = true;
    console.log('[spend] reconcile skipped', skippedSettled, 'settled row(s)');
  }
  return results;
}

function applyOrderToExit(o) {
  if (!o || !o.id) return null;
  const state = String(o.state || '');
  if (!CLOSED_STATES.has(state)) return null;
  const E = exitLedger();
  const row = E.find(x => x.orderId === o.id);
  if (!row) return null;
  let cum = o.cumQuantity != null ? +o.cumQuantity : NaN;
  if (!Number.isFinite(cum) && o.quantity != null && o.leavesQuantity != null) cum = +o.quantity - +o.leavesQuantity;
  const avg = amt(o.avgPx);
  const pxWire = (avg != null && avg > 0) ? avg : amt(o.price);
  const px = namedFromWire(o.intent || row.intent, pxWire); // SELL_SHORT: NO price = 1 - YES avgPx
  row.orderState = state;
  row.fillQty = Number.isFinite(cum) ? cum : row.fillQty;
  if (Number.isFinite(px) && px >= 0) row.fillPrice = px;
  if (state === 'ORDER_STATE_FILLED') row.status = 'filled';
  else if (state === 'ORDER_STATE_CANCELED') row.status = 'cancelled';
  else if (state === 'ORDER_STATE_EXPIRED') row.status = 'expired';
  else if (state === 'ORDER_STATE_REJECTED') row.status = 'rejected';
  if (row.settledAt == null) row.settledAt = Date.now();
  saveExitLedger(E);
  console.log('[exit] settled', row.orderId, row.status, 'fillQty', row.fillQty ?? 'n/a');
  return { orderId: o.id, status: row.status, fillQty: row.fillQty, state };
}

async function reconcileExits() {
  const E = exitLedger();
  let open = [];
  try { open = await openOrders(); } catch (e) { console.warn('[exit] open orders', e.message); }
  const openIds = new Set(open.map(o => o.id));
  const results = [];
  for (const row of E) {
    if (!row.orderId || row.settledAt) continue;
    if (openIds.has(row.orderId)) continue;
    try {
      const o = await fetchOrder(row.orderId);
      const r = applyOrderToExit(o);
      if (r) results.push(r);
    } catch (err) {
      console.warn('[exit] reconcile', row.orderId, err.message);
    }
  }
  return results;
}

async function cancelOrder(id, slug) {
  if (!/^[\w-]+$/.test(String(id))) throw new Error('bad order id');
  await post(`/v1/order/${id}/cancel`, { marketSlug: slug });
  cache = null;
  let credited = null;
  try { credited = await creditByOrderId(id, 'canceled'); }
  catch (e) { console.warn('[spend] credit after cancel failed', e.message); }
  try {
    const o = await fetchOrder(id);
    applyOrderToExit(o);
  } catch (e) { console.warn('[exit] update after cancel failed', e.message); }
  return { ok: true, credited };
}

// netPosition is the deprecated whole-contract rounding (2.45 -> "2", 0.24 -> "0"); use netPositionDecimal so partial remainders stay visible to exits.
function mapPosition(slug, p) {
  const dec = p.netPositionDecimal != null && p.netPositionDecimal !== '' ? +p.netPositionDecimal : NaN;
  const net = Number.isFinite(dec) ? dec : (+p.netPosition || 0);
  return { slug, net, side: net >= 0 ? 'yes' : 'no', qty: Math.abs(net), cost: amt(p.cost), value: amt(p.cashValue), realized: amt(p.realized), expired: !!p.expired,
    title: p.marketMetadata?.title || p.marketMetadata?.question || null, updated: p.updateTime || null };
}

let cache = null;
async function snapshot(force) {
  const { keyId } = creds();
  if (!keyId) return { connected: false };
  if (!force && cache && Date.now() - cache.t < 30000) return cache.v;
  try {
    const bal = await get('/v1/account/balances');
    const positions = {}; let cursor;
    for (let i = 0; i < 10; i++) { const r = await get('/v1/portfolio/positions', { limit: 100, cursor }); Object.assign(positions, r.positions || {}); if (r.eof || !r.nextCursor) break; cursor = r.nextCursor; }
    const acts = []; cursor = undefined;
    for (let i = 0; i < 5; i++) { const r = await get('/v1/portfolio/activities', { limit: 100, cursor, types: ['ACTIVITY_TYPE_TRADE', 'ACTIVITY_TYPE_POSITION_RESOLUTION'], sortOrder: 'SORT_ORDER_DESCENDING' }); acts.push(...(r.activities || [])); if (r.eof || !r.nextCursor) break; cursor = r.nextCursor; }
    const b = (bal.balances || [])[0] || {};
    const v = {
      connected: true, keyTail: keyId.slice(-4),
      balance: b.currentBalance ?? null, buyingPower: b.buyingPower ?? null, openOrders: b.openOrders ?? null, unsettled: b.unsettledFunds ?? null,
      positions: Object.entries(positions).map(([slug, p]) => mapPosition(slug, p)).filter(p => p.qty > 0 || p.realized),
      trades: acts.map(a => a.trade ? { kind: 'trade', slug: a.trade.marketSlug, time: a.trade.createTime || a.trade.updateTime, price: amt(a.trade.price), qty: +a.trade.qty || 0, pnl: amt(a.trade.realizedPnl), cost: amt(a.trade.costBasis) }
        : a.positionResolution ? { kind: 'resolution', slug: a.positionResolution.marketSlug, time: a.positionResolution.updateTime, side: a.positionResolution.side || null,
          pnl: amt(a.positionResolution.afterPosition?.realized) != null && amt(a.positionResolution.beforePosition?.realized) != null ? amt(a.positionResolution.afterPosition.realized) - amt(a.positionResolution.beforePosition.realized) : amt(a.positionResolution.afterPosition?.realized) } : null).filter(Boolean),
      t: Date.now(), error: null,
    };
    cache = { t: Date.now(), v }; return v;
  } catch (e) {
    console.warn('[account] snapshot failed:', e.message); // was silent: these left no trace in server.log
    const v = { connected: true, keyTail: keyId.slice(-4), error: e.message || 'account read failed', positions: [], trades: [] };
    cache = { t: Date.now() - 20000, v }; return v;
  }
}

// Fresh position size minus working exit leaves (SELL_LONG for YES, SELL_SHORT for NO). Always hits the account (force snapshot); never use a stale cache.
// Is open order o a working exit for a held side? YES: SELL_LONG. NO: SELL_SHORT.
// BUY_SHORT reads back as ORDER_SIDE_SELL (YES terms), so short intents are never counted as YES sells.
function isWorkingExitFor(o, heldSide) {
  const intent = String(o.intent || '');
  if (heldSide === 'no') return intent === 'ORDER_INTENT_SELL_SHORT' || (!intent && o.outcomeSide === 'OUTCOME_SIDE_NO' && o.action === 'ORDER_ACTION_SELL');
  if (intent === 'ORDER_INTENT_BUY_SHORT' || intent === 'ORDER_INTENT_SELL_SHORT' || o.outcomeSide === 'OUTCOME_SIDE_NO') return false;
  return intent === 'ORDER_INTENT_SELL_LONG' || o.action === 'ORDER_ACTION_SELL' || o.side === 'ORDER_SIDE_SELL';
}
async function qtyAvailable(slug, opts) {
  // Fresh read of just this market (1 GET, not the 6-GET full snapshot with 4 pages of activities), so the exit gate
  // doesn't burn the 25 req/s budget. A failed read THROWS: it must never be reported as "held side none".
  let pos = null;
  if (opts?.force !== false) {
    const { keyId } = creds();
    if (!keyId) throw new Error('Account read failed: not connected; try again.');
    let r;
    try { r = await get('/v1/portfolio/positions', { market: slug }); }
    catch (e) { console.warn('[account] qtyAvailable read failed:', e.message); throw new Error(`Account read failed (${e.message}); try again.`); }
    const raw = (r.positions || {})[slug];
    pos = raw ? mapPosition(slug, raw) : null;
  } else {
    const snap = await snapshot(false);
    if (snap.error) throw new Error(`Account read failed (${snap.error}); try again.`);
    pos = (snap.positions || []).find(p => p.slug === slug) || null;
  }
  if (pos && !(pos.qty > 0 && !pos.expired)) pos = null;
  if (!pos) return { available: 0, held: 0, working: 0, side: null, expired: true };
  if (pos.side !== 'yes' && pos.side !== 'no') return { available: 0, held: pos.qty, working: 0, side: pos.side, expired: !!pos.expired };
  let working = 0;
  try {
    for (const o of await openOrders()) {
      if (o.marketSlug !== slug) continue;
      if (!isWorkingExitFor(o, pos.side)) continue;
      const leaves = o.leavesQuantity != null ? +o.leavesQuantity : +o.quantity;
      if (leaves > 0) working += leaves;
    }
  } catch (e) { throw new Error(`Open-orders read failed (${e.message}); try again.`); } // fail closed: unknown working exits must not count as 0
  const available = Math.max(0, Math.floor((pos.qty - working + 1e-9) * 100) / 100);
  return { available, held: pos.qty, working, side: pos.side, expired: !!pos.expired };
}

module.exports = { _atomicWriteJSON: atomicWriteJSON, _ledger: ledger, _get: get, _post: post, snapshot, creds, previewOrder, placeOrder, openOrders, cancelOrder, limits, reconcileSpend, reconcileExits, creditByOrderId, fetchOrder, isSell, qtyAvailable, exitLedger, wirePrice, namedFromWire, isWorkingExitFor, _orderParams: orderParams, _applyOrderToExit: applyOrderToExit, _applyOrderToSpend: applyOrderToSpend, _orderFilledCost: orderFilledCost, _mapPosition: mapPosition, _setSleep: f => { _sleep = f; } };
