'use strict';
// arb-tests.js: failure-case tests for Artie (arb-live.js): settlement verification + the Polymarket fill-lag halt.
// Run: node arb-tests.js
// Safe by construction: copies the code into a throwaway temp folder with a throwaway key + config, mocks fetch/Polymarket, and never touches ./data, ./config.json or any real account.
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'arbtest-'));
for (const f of fs.readdirSync(__dirname)) if (f.endsWith('.js')) fs.copyFileSync(path.join(__dirname, f), path.join(SB, f));
fs.mkdirSync(path.join(SB, 'data'));
fs.writeFileSync(path.join(SB, 'config.json'), JSON.stringify({ arb: { kalshiKeyId: 'test-key-id' } }));
fs.writeFileSync(path.join(SB, 'kalshi.pem'), crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
const LIVE = require(path.join(SB, 'arb-live.js')), ACC = require(path.join(SB, 'account.js')), EXEC = require(path.join(SB, 'arb-exec.js'));
const F = p => path.join(SB, 'data', p), rd = p => { try { return JSON.parse(fs.readFileSync(F(p), 'utf8')); } catch { return null; } };
const wr = (p, v) => fs.writeFileSync(F(p), JSON.stringify(v)), wrRaw = (p, text) => fs.writeFileSync(F(p), text);
const reset = () => { for (const f of fs.readdirSync(F(''))) fs.unlinkSync(F(f)); };
const realFetch = global.fetch, realTimeout = global.setTimeout;

// ---------- mocks ----------
let KAL; // Kalshi mock state
function mockKalshi(over = {}) {
  KAL = { pos: 0, orders: [], sellFill: null, result: null, ...over };
  global.fetch = async (url, init = {}) => {
    const u = String(url).replace('https://api.elections.kalshi.com/trade-api/v2', ''), method = init.method || 'GET';
    const ok = j => ({ ok: true, status: 200, text: async () => JSON.stringify(j), json: async () => j });
    if (method === 'POST' && u === '/portfolio/events/orders') {
      const b = JSON.parse(init.body), sell = !!b.reduce_only; KAL.orders.push({ ...b, sell });
      const n = +b.count, fill = sell ? (KAL.sellFill == null ? n : Math.min(n, KAL.sellFill)) : n; KAL.pos += sell ? -fill : fill;
      return ok({ order: { order_id: 'k' + KAL.orders.length, fill_count: String(fill), remaining_count: String(n - fill), average_fill_price: b.price } });
    }
    if (u.startsWith('/portfolio/positions')) return ok({ market_positions: [{ ticker: 'KXT-A', position_fp: String(KAL.pos) }] });
    if (u === '/portfolio/balance') return ok({ balance_breakdown: [{ exchange_index: 0, balance: '1000' }] });
    if (u.startsWith('/markets/')) { const res = (KAL.results || {})[u.slice(9)] ?? KAL.result; return ok({ market: { exchange_index: 0, ...(res ? { result: res, status: 'finalized' } : { status: 'open' }) } }); }
    throw new Error('unexpected fetch ' + method + ' ' + u);
  };
}
let PM; // Polymarket mock state: reads = scripted positions-read results (numbers, 'ERR'); last one repeats
function mockPm({ order = { state: 'ORDER_STATE_FILLED', cumQuantity: 10 }, reads = [10], snapshot = [] } = {}) {
  PM = { posts: [], reads: reads.slice(), nReads: 0, order, snapshot };
  ACC._post = async (p, body) => { PM.posts.push(p); if (p === '/v1/order/preview') return {}; if (p === '/v1/orders') return { id: 'pm-1' }; throw new Error('unexpected pm post ' + p); };
  ACC.fetchOrder = async () => PM.order;
  ACC.qtyAvailable = async () => { PM.nReads++; const v = PM.reads.length > 1 ? PM.reads.shift() : PM.reads[0]; if (v === 'ERR') throw new Error('read failed'); return { side: 'no', held: v }; };
  ACC._get = async p => { if (p === '/v1/account/balances') return { balances: [{ buyingPower: { value: '1000' } }] }; throw new Error('unexpected pm get ' + p); };
  ACC.snapshot = async () => ({ trades: PM.snapshot });
}
const get = async (which, p) => which === 'k'
  ? { orderbook_fp: { no_dollars: [['0.58', '100']], yes_dollars: [] } }                   // Kalshi YES ask = 1 − 0.58 = 0.42
  : { marketData: { bids: [{ px: { value: '0.50' }, qty: 100 }], offers: [] } };            // Polymarket short ask = 1 − 0.50 = 0.50 (sum 0.92: a lock)
const OPP = { key: 'g1', label: 'Test @ Game', game: 'g1', kind: 'game', best: { yesOn: 'Kalshi', noOn: 'Polymarket' }, k: { ticker: 'KXT-A' }, pm: { slug: 'pm-slug', invert: false, fee: 0.07 } };
const X = { maxPerSideUsd: 5, dailyCapUsd: 500, maxOpenUsd: 0, minLockCents: 2, minContracts: 5, minLockUsd: 0.1 };
const fastTimers = () => { global.setTimeout = (fn, ms, ...a) => realTimeout(fn, 0, ...a); };
const realTimers = () => { global.setTimeout = realTimeout; };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const lock = (o = {}) => ({ t: Date.now() - 1000, day: today(), mode: 'live', key: 'k' + Math.random(), label: 'Lock', contracts: 10, yesOn: 'Kalshi', noOn: 'Polymarket', kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.45 }, pm: { side: 'short', slug: 'pm-slug', px: 0.5 },
  yCost: 4.5, nCost: 5, fees: 0.35, profit: 0.15, status: 'locked', steps: [], ...o });
const resolution = (pnl, ms = Date.now()) => ({ kind: 'resolution', slug: 'pm-slug', time: new Date(ms).toISOString(), pnl });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ================= (a) settlement =================
const settleOne = async (rec, { result = 'yes', snapshot = [] } = {}) => { reset(); wr('arb-live.json', [rec]); mockKalshi({ result }); mockPm({ snapshot }); await LIVE.settleLocks(); return rd('arb-live.json')[0]; };

test('settle: right pair, Kalshi won + Polymarket leg lost -> counted as a win', async () => {
  const r = await settleOne(lock(), { result: 'yes', snapshot: [resolution(-5)] });
  assert.strictEqual(r.settled, true); assert.strictEqual(r.status, 'locked'); assert.deepStrictEqual(r.verifiedPaid, { kalshiWon: true, pmWon: false, pmPnl: -5 }); assert.strictEqual(rd('arb-halt.json'), null);
});
test('settle: right pair, Kalshi lost + Polymarket leg won -> counted as a win', async () => {
  const r = await settleOne(lock(), { result: 'no', snapshot: [resolution(5)] });
  assert.strictEqual(r.settled, true); assert.strictEqual(r.status, 'locked'); assert.strictEqual(r.verifiedPaid.pmWon, true);
});
test('settle: WRONG pair, both legs lost -> BROKEN, full cost booked as loss, never a win, halted', async () => {
  const r = await settleOne(lock(), { result: 'no', snapshot: [resolution(-5)] });
  assert.strictEqual(r.status, 'BROKEN'); assert.strictEqual(r.profit, null); assert.strictEqual(r.loss, 9.85); assert.ok(rd('arb-halt.json'));
});
test('settle: WRONG pair, both legs paid -> UNVERIFIED, not counted as a win (previously booked as one), halted', async () => {
  const r = await settleOne(lock(), { result: 'yes', snapshot: [resolution(5)] });
  assert.strictEqual(r.status, 'UNVERIFIED'); assert.ok(!r.settled); assert.ok(!r.verifiedPaid); assert.ok(rd('arb-halt.json'));
  const s = LIVE.liveSummary(); assert.strictEqual(s.allTime.profit, 0);
});
test('settle: Kalshi won but Polymarket result not seen yet -> NOT booked (previously booked immediately)', async () => {
  const r = await settleOne(lock(), { result: 'yes', snapshot: [] });
  assert.ok(!r.settled); assert.strictEqual(r.status, 'locked'); assert.ok(r.kalshiResultAt); assert.strictEqual(LIVE.liveSummary().allTime.profit, 0);
});
test('settle: Kalshi result but no Polymarket payout after 72h -> UNVERIFIED + halt', async () => {
  const r = await settleOne(lock({ kalshiResultAt: Date.now() - 73 * 3600e3 }), { result: 'yes', snapshot: [] });
  assert.strictEqual(r.status, 'UNVERIFIED'); assert.ok(rd('arb-halt.json'));
});
test('settle: Polymarket leg resolved at $0 P&L (void) -> UNVERIFIED, not a win', async () => {
  const r = await settleOne(lock(), { result: 'yes', snapshot: [resolution(0)] });
  assert.strictEqual(r.status, 'UNVERIFIED'); assert.ok(!r.settled);
});
test('settle: an OLDER resolution on the same market (before the trade) is ignored', async () => {
  const r = await settleOne(lock(), { result: 'yes', snapshot: [resolution(7, Date.now() - 3 * 864e5)] });
  assert.ok(!r.settled);
});
test('settle: Kalshi settles neither yes nor no -> UNVERIFIED', async () => {
  const r = await settleOne(lock(), { result: 'scalar', snapshot: [resolution(5)] });
  assert.strictEqual(r.status, 'UNVERIFIED');
});
test('judgeLock truth table', () => {
  const r = lock(); const J = (res, pm) => LIVE.judgeLock(r, res, pm).v;
  assert.deepStrictEqual([J('yes', -5), J('no', 5), J('no', -5), J('yes', 5), J('yes', 0), J('yes', null)], ['win', 'win', 'broken', 'unverified', 'unverified', 'wait']);
});

// partial-hedge leftover, end to end: Kalshi filled 10, Polymarket FOK killed, unwind (IOC) sells only 4 -> 6 Kalshi contracts left naked
async function partialHedgeRecord() {
  reset(); mockKalshi({ sellFill: 4 }); mockPm({ order: { state: 'ORDER_STATE_EXPIRED', cumQuantity: 0 }, reads: [0] }); fastTimers();
  let rec; try { rec = await LIVE.liveTrade(get, OPP, X, EXEC, null); } finally { realTimers(); }
  return rec;
}
test('partial-hedge leftover: unwind sells 4 of 10, 6 Kalshi contracts naked -> UNHEDGED, halted, leftover recorded', async () => {
  const rec = await partialHedgeRecord();
  assert.strictEqual(rec.status, 'UNHEDGED'); assert.ok(rd('arb-halt.json')); assert.strictEqual(rec.contracts, 10);
  assert.strictEqual(rec.left.kHeld, 6); assert.strictEqual(rec.left.pHeld, 0);
});
test('partial-hedge leftover: Kalshi YES wins -> booked as realized P&L (round-trip loss + 6 × (1 − 0.42))', async () => {
  const rec = await partialHedgeRecord(); const r = await (async () => { mockKalshi({ result: 'yes' }); mockPm({}); await LIVE.settleLocks(); return rd('arb-live.json')[0]; })();
  const want = +(rec.loss + 6 * (1 - 0.42)).toFixed(2);
  assert.ok(r.settled); assert.strictEqual(r.realized, want); assert.ok(r.realized < 6 * 0.58 && r.realized > 0);
  assert.strictEqual(LIVE.liveSummary().allTime.profit, want);
});
test('partial-hedge leftover: Kalshi YES loses -> booked as a LOSS (round-trip loss − 6 × 0.42), counts in today loss', async () => {
  const rec = await partialHedgeRecord(); mockKalshi({ result: 'no' }); mockPm({}); await LIVE.settleLocks(); const r = rd('arb-live.json')[0];
  const want = +(rec.loss - 6 * 0.42).toFixed(2);
  assert.ok(r.settled); assert.strictEqual(r.realized, want); assert.ok(r.realized < -2.5);
  assert.strictEqual(LIVE.todayNumbers().loss, want); assert.strictEqual(LIVE.liveSummary().allTime.profit, want);
});
test('partial hedge, hand-made: 10 Kalshi @0.45 (4 sold back, loss -0.50) + 6 Polymarket hedged @0.50: both outcomes book exact P&L', async () => {
  const left = { kHeld: 6, pHeld: 6, base: +(-0.5 - 0.45 * 6 - 0.5 * 6 - 0.07 * 0.25 * 6).toFixed(4) };
  const rec = lock({ status: 'unwound', loss: -0.5, left });
  let r = await settleOne({ ...rec }, { result: 'yes', snapshot: [resolution(-3)] }); assert.strictEqual(r.realized, +(left.base + 6).toFixed(2));  // Kalshi won, Polymarket lost
  r = await settleOne({ ...rec }, { result: 'no', snapshot: [resolution(3)] });  assert.strictEqual(r.realized, +(left.base + 6).toFixed(2));   // Polymarket won, Kalshi lost
  r = await settleOne({ ...rec }, { result: 'no', snapshot: [resolution(-3)] }); assert.strictEqual(r.realized, +left.base.toFixed(2));            // both lost: full leftover cost is a loss
  assert.ok(r.realized < -6);
});
test('partial hedge: leftover with a Polymarket leg waits for the Polymarket result (never guessed)', async () => {
  const r = await settleOne(lock({ status: 'unwound', loss: -0.5, left: { kHeld: 6, pHeld: 6, base: -6 } }), { result: 'yes', snapshot: [] });
  assert.ok(!r.settled && r.realized == null);
});
test('early-exit leftover (structured): Kalshi sold, Polymarket leg held -> booked from Polymarket resolution, win AND loss', async () => {
  const cost = 4.5 + 5 + 0.35, kNet = 10 * 0.50 - 10 * 0.07 * 0.25, base = +(kNet - cost).toFixed(4);
  const rec = lock({ status: 'UNHEDGED', steps: ['EARLY EXIT: Polymarket leg still held, Kalshi leg sold'], left: { kHeld: 0, pHeld: 10, base } });
  let r = await settleOne({ ...rec }, { result: 'no', snapshot: [resolution(5)] }); assert.strictEqual(r.realized, +(base + 10).toFixed(2));
  r = await settleOne({ ...rec }, { result: 'yes', snapshot: [resolution(-5)] }); assert.strictEqual(r.realized, +base.toFixed(2)); assert.ok(r.realized < 0);
  assert.strictEqual(LIVE.todayNumbers().loss, r.realized);
});
test('early-exit leftover (older record, derived from its step text): same numbers', async () => {
  const cost = 4.5 + 5 + 0.35, kNet = 10 * 0.50 - 10 * 0.07 * 0.25;
  const rec = lock({ status: 'UNHEDGED', steps: ['Kalshi sell yes 10/10 @0.5', 'EARLY EXIT: Polymarket leg still held, Kalshi leg sold'] });
  assert.deepStrictEqual(LIVE.deriveLeft(rec), { kHeld: 0, pHeld: 10, base: +(kNet - cost).toFixed(4) });
  const r = await settleOne({ ...rec }, { result: 'yes', snapshot: [resolution(-5)] }); assert.ok(Math.abs(r.realized - (kNet - cost)) <= 0.0051, r.realized);
});
test('older partial-unwind record is derived from its steps; unparseable / fully-unwound records are left alone', async () => {
  const steps = ['Kalshi yes 10/10 @0.45', 'Polymarket short 0/10 @0.5 ORDER_STATE_EXPIRED', 'Unwound Kalshi 4/10 near 0.44'];
  const l = LIVE.deriveLeft(lock({ status: 'UNHEDGED', loss: -0.5, steps })); assert.strictEqual(l.kHeld, 6); assert.strictEqual(l.pHeld, 0); assert.strictEqual(l.base, +(-0.5 - 0.45 * 6).toFixed(4));
  assert.strictEqual(LIVE.deriveLeft(lock({ status: 'unwound', loss: -0.5, steps: ['Kalshi yes 10/10 @0.45', 'Polymarket short 0/10 @0.5 X', 'Unwound Kalshi 10/10 near 0.44'] })), null);
  assert.strictEqual(LIVE.deriveLeft(lock({ status: 'UNHEDGED', steps: ['weird'] })), null);
  const r = await settleOne(lock({ status: 'UNHEDGED', steps: ['weird'] }), { result: 'yes', snapshot: [resolution(5)] }); assert.ok(!r.settled);
});
test('older pure one-leg record (unwind error, nothing sold): Kalshi leg alone is booked, win or loss', async () => {
  const steps = ['Kalshi yes 10/10 @0.45', 'Polymarket short 0/10 @0.5 X', 'Unwind error: boom'], fee = 0.07 * 0.45 * 0.55 * 10;
  let r = await settleOne(lock({ status: 'UNHEDGED', steps }), { result: 'yes' }); assert.strictEqual(r.realized, +(10 - 4.5 - fee).toFixed(2));
  r = await settleOne(lock({ status: 'UNHEDGED', steps }), { result: 'no' }); assert.strictEqual(r.realized, +(-4.5 - fee).toFixed(2));
});
test('todayNumbers: losses are always negative (BROKEN stored a positive loss that inflated net), realized leftover replaces early loss', () => {
  reset(); wr('arb-live.json', [lock({ status: 'BROKEN', profit: null, loss: 9.85 }), lock({ status: 'UNHEDGED', loss: -0.5, realized: -3.2, settled: true }), lock({ profit: 0.15 })]);
  const n = LIVE.todayNumbers(); assert.strictEqual(n.loss, -13.05); assert.strictEqual(n.net, -12.9);
});

// ================= (b) fill-lag =================
const run = async (mocks, kalshi = {}) => { reset(); mockKalshi(kalshi); mockPm(mocks); const delays = []; global.setTimeout = (fn, ms, ...a) => { delays.push(ms); return realTimeout(fn, 0, ...a); };
  try { const rec = await LIVE.liveTrade(get, OPP, X, EXEC, null); return { rec, delays }; } finally { realTimers(); } };
const kSells = () => KAL.orders.filter(o => o.sell).length;
test('fill-lag baseline: order FILLED and account agrees -> locked, verified, no halt, no Kalshi sell', async () => {
  const { rec } = await run({ reads: [0, 10] }); // before=0, after=10 (then verifyLock reads 10)
  assert.strictEqual(rec.status, 'locked'); assert.strictEqual(rec.contracts, 10); assert.strictEqual(kSells(), 0); assert.strictEqual(rd('arb-halt.json'), null);
});
test('fill-lag resolves within 10s: account reads 0,0,0 then 10 -> locked, re-read with backoff, NO Kalshi sell, no halt', async () => {
  const { rec, delays } = await run({ reads: [0, 0, 0, 0, 10] });
  assert.strictEqual(rec.status, 'locked'); assert.strictEqual(kSells(), 0); assert.strictEqual(rd('arb-halt.json'), null);
  assert.ok(rec.steps.some(s => /re-reading/.test(s)) && rec.steps.some(s => /caught up/.test(s)), rec.steps.join(' | '));
  const backoff = delays.filter(d => LIVE.LAG_DELAYS.includes(d)); assert.ok(backoff.length >= 2);
});
test('fill-lag NEVER resolves: account stays 0 while order says FILLED 10 -> HALT (UNVERIFIED), Kalshi leg NOT unwound', async () => {
  const { rec, delays } = await run({ reads: [0] });
  assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); const h = rd('arb-halt.json'); assert.ok(h && /disagree/.test(h.reason));
  assert.ok(rec.steps.some(s => /Kalshi leg NOT unwound/.test(s))); assert.strictEqual(LIVE.liveSummary().allTime.profit, 0);
  assert.strictEqual(delays.filter(d => LIVE.LAG_DELAYS.includes(d)).reduce((a, b) => a + b, 0) >= 10000, true);
  assert.strictEqual(rd('arb-live.json')[0].status, 'UNVERIFIED');
});
test('fill-lag: account PARTLY caught up (reads 0 then 4, order says 10) -> HALT, no Kalshi sell', async () => {
  const { rec } = await run({ reads: [0, 4] }); assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('fill-lag: order FILLED but account reads keep failing -> HALT, no Kalshi sell', async () => {
  const { rec } = await run({ reads: [0, 'ERR'] }); assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('disagreement the other way (order EXPIRED/0 but account shows fills) -> HALT, no Kalshi sell', async () => {
  const { rec } = await run({ order: { state: 'ORDER_STATE_EXPIRED', cumQuantity: 0 }, reads: [0, 10] }); assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('account shows MORE than Kalshi bought -> immediate HALT (unchanged), no Kalshi sell', async () => {
  const { rec } = await run({ reads: [0, 50] }); assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('regression: Polymarket truly did not fill (order EXPIRED/0, account agrees 0) -> Kalshi IS unwound as before, status unwound, no halt', async () => {
  const { rec } = await run({ order: { state: 'ORDER_STATE_EXPIRED', cumQuantity: 0 }, reads: [0] });
  assert.strictEqual(rec.status, 'unwound'); assert.strictEqual(kSells(), 1); assert.strictEqual(rd('arb-halt.json'), null); assert.ok(rec.loss < 0 && !rec.left);
});
test('lag halt places exactly one Polymarket order (no retry, no sell) and one Kalshi buy', async () => {
  await run({ reads: [0] }); assert.strictEqual(PM.posts.filter(p => p === '/v1/orders').length, 1); assert.strictEqual(KAL.orders.length, 1);
});

// ================= soccer team matching (arb-bot.js scanGame) =================
test('soccer: a side with no team code resolves to the right Kalshi team by name, no throw (was "own.trim is not a function")', async () => {
  const BOT = require(path.join(SB, 'arb-bot.js'));
  const kM = (c, t, ya, na) => ({ ticker: 'KXEPLGAME-26NOV29BREPAR-' + c, status: 'active', title: t, yes_ask_dollars: ya, yes_bid_dollars: ya - 0.02, no_ask_dollars: na, no_bid_dollars: na - 0.02 });
  const pM = (tail, q, team, bid, ask) => ({ slug: 'epl-bre-par-2026-11-29-' + tail, sportsMarketType: 'soccer_full_time_winner', question: q, active: true, bestBidQuote: bid, bestAskQuote: ask, marketSides: [{ long: true, team }, { long: false }] });
  const ev = { title: 'Brest vs Paris FC', startTime: new Date(Date.now() + 36e5).toISOString(), markets: [
    pM('brest', 'Will Brest beat Paris FC?', { name: 'Stade Brestois 29', alias: 'Brest' }, 0.40, 0.42), pM('parisfc', 'Will Paris FC beat Brest?', { name: 'Paris FC', alias: 'Paris FC' }, 0.30, 0.32), pM('draw', 'Draw?', null, 0.26, 0.28)] };
  const kMarkets = [kM('BRE', 'Brest wins', 0.41, 0.60), kM('PAR', 'Paris FC wins', 0.31, 0.70), kM('TIE', 'Draw', 0.27, 0.74)];
  global.fetch = async url => { const u = String(url), j = u.includes('/markets?event_ticker=') ? { markets: kMarkets } : u.includes('/events/slug/') ? { event: ev } : null;
    return { ok: !!j, status: j ? 200 : 404, json: async () => j, text: async () => JSON.stringify(j) }; };
  const out = { games: [], rows: [], unmatched: [] };
  await BOT.scanGame({ event_ticker: 'KXEPLGAME-26NOV29BREPAR', title: 'Brest vs Paris FC' }, 'KXEPLGAME', { lg: 'epl', name: 'EPL' }, BOT.parseSuffix('KXEPLGAME-26NOV29BREPAR'), out);
  assert.deepStrictEqual(out.unmatched, []); const pmFor = c => out.rows.find(r => r.k.ticker.endsWith('-' + c))?.pm.slug;
  assert.strictEqual(pmFor('BRE'), 'epl-bre-par-2026-11-29-brest'); assert.strictEqual(pmFor('PAR'), 'epl-bre-par-2026-11-29-parisfc'); assert.strictEqual(pmFor('TIE'), 'epl-bre-par-2026-11-29-draw');
});

// ================= nov29 (a): unclear Polymarket result -> ~10s re-read, then HALT (never unwind on one lagging read); breaker counts unclear unwinds =================
const pmPostFails = msg => { ACC._post = async p => { PM.posts.push(p); if (p === '/v1/order/preview') return {}; if (p === '/v1/orders') throw new Error(msg); throw new Error('unexpected pm post ' + p); }; };
const runUnclear = async (reads, { postErr = 'Polymarket timeout', order } = {}) => { reset(); mockKalshi(); mockPm({ reads, ...(order ? { order } : {}) }); if (postErr) pmPostFails(postErr);
  const delays = []; global.setTimeout = (fn, ms, ...a) => { delays.push(ms); return realTimeout(fn, 0, ...a); };
  try { return { rec: await LIVE.liveTrade(get, OPP, X, EXEC, null), delays }; } finally { realTimers(); } };
test('nov29-a1: Polymarket POST times out but the fill shows up ~4s later -> re-read, LOCKED, Kalshi NOT sold (was: unwound on one lagging read)', async () => {
  const { rec, delays } = await runUnclear([0, 0, 0, 0, 10]);
  assert.strictEqual(rec.status, 'locked', rec.steps.join(' | ')); assert.strictEqual(kSells(), 0); assert.strictEqual(rd('arb-halt.json'), null);
  assert.ok(rec.pmUnclear === true && rec.steps.some(s => /result unclear/.test(s))); assert.ok(delays.filter(d => LIVE.LAG_DELAYS.includes(d)).length >= 2);
});
test('nov29-a2: Polymarket POST errors and the account stays 0 for ~10s -> HALT (UNVERIFIED), Kalshi leg NOT unwound (was: unwound, no halt)', async () => {
  const { rec, delays } = await runUnclear([0]);
  assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); const h = rd('arb-halt.json'); assert.ok(h && /unclear result/.test(h.reason), JSON.stringify(h));
  assert.ok(rec.steps.some(s => /Kalshi leg NOT unwound/.test(s))); assert.ok(delays.filter(d => LIVE.LAG_DELAYS.includes(d)).reduce((a, b) => a + b, 0) >= 10000);
  assert.strictEqual(rd('arb-live.json')[0].status, 'UNVERIFIED');
});
test('nov29-a3: Polymarket 429 on the order POST, account shows 0 then only 4 of 10 -> HALT, no Kalshi sell (was: unwound on the first 0)', async () => {
  const { rec } = await runUnclear([0, 0, 0, 4], { postErr: 'Polymarket 429: rate limited' });
  assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('nov29-a4: order accepted but never reaches a final state (no FILLED/CANCELED) and account shows 0 -> HALT, no Kalshi sell', async () => {
  const { rec } = await runUnclear([0], { postErr: null, order: { state: 'ORDER_STATE_NEW', cumQuantity: 0 } });
  assert.strictEqual(rec.status, 'UNVERIFIED'); assert.strictEqual(kSells(), 0); assert.ok(rd('arb-halt.json'));
});
test('nov29-a5: breaker counts a Kalshi unwind with an unclear Polymarket result (older step text, or pmUnclear) as a failed trade', async () => {
  const BOT = require(path.join(SB, 'arb-bot.js'));
  reset(); wr('arb-live.json', [lock({ status: 'unwound', loss: -0.3, profit: 0, steps: ['Kalshi yes 10/10 @0.42', 'Polymarket short 0/10 @0.5 POST_ERROR: timeout', 'Polymarket answer unclear: no retry, reading the account', 'Unwound Kalshi 10/10 near 0.41'] })]);
  assert.match(String(BOT.breaker()), /safety breaker: 1 failed live trade/); assert.ok(rd('arb-halt.json'));
  reset(); wr('arb-live.json', [lock({ status: 'unwound', loss: -0.3, profit: 0, pmUnclear: true })]); assert.match(String(BOT.breaker()), /1 failed live trade/);
});
test('nov29-a6 (guard): a CLEAN unwind (order EXPIRED/0, account agrees) still does not trip the breaker', async () => {
  const BOT = require(path.join(SB, 'arb-bot.js'));
  reset(); wr('arb-live.json', [lock({ status: 'unwound', loss: -0.3, profit: 0, steps: ['Kalshi yes 10/10 @0.42', 'Polymarket short 0/10 @0.5 ORDER_STATE_EXPIRED', 'Unwound Kalshi 10/10 near 0.41'] })]);
  assert.strictEqual(BOT.breaker(), null);
});

// ---------- fake-data group (made-up tickers/slugs/ids): two Kalshi tickers glued to ONE Polymarket slug (MISPAIRED) ----------
// Kalshi AAA: 10 NO @0.30 (fee 0.10), result yes -> −3.10. Kalshi BBB: 10 NO @0.40 (fee 0.12), result no -> −4.12 + 10 = +5.88.
// Polymarket (shared slug, counted ONCE): bought 20, sold in two lots −3.00 and +1.00 -> −2.00, split by contracts −1.00 / −1.00. Group total −3.10 + 5.88 − 2.00 = +0.78.
const FK = { a: 'KXFAKE-26DEC01AAABBB-AAA', b: 'KXFAKE-26DEC01AAABBB-BBB', slug: 'fake-cbb-aaa-zzz-2026-12-02' };
const fakeMis = (t0 = Date.now() - 2 * 864e5) => [
  { t: t0, day: 'x', mode: 'live', key: 'FAKE|AAA', label: 'AAA to win', contracts: 10, yesOn: 'Polymarket', noOn: 'Kalshi', kalshi: { side: 'no', ticker: FK.a, px: 0.3, orderId: 'fk-a' }, pm: { side: 'short', slug: FK.slug, px: 0.65, orderId: 'fp-a' }, status: 'MISPAIRED', steps: [], loss: 0.5 },
  { t: t0 + 60e3, day: 'x', mode: 'live', key: 'FAKE|BBB', label: 'BBB to win', contracts: 10, yesOn: 'Polymarket', noOn: 'Kalshi', kalshi: { side: 'no', ticker: FK.b, px: 0.4, orderId: 'fk-b' }, pm: { side: 'short', slug: FK.slug, px: 0.55, orderId: 'fp-b' }, status: 'MISPAIRED', steps: [], loss: 0.5 }];
const fakeTax = (t0 = Date.now() - 2 * 864e5) => [
  { id: 'fx1', t: t0 + 100, exchange: 'Kalshi', type: 'fill (sell no)', market: FK.a, side: 'no', qty: 10, price: 0.3, fee: 0.1, orderId: 'fk-a' },
  { id: 'fx2', t: t0 + 60e3 + 100, exchange: 'Kalshi', type: 'fill (sell no)', market: FK.b, side: 'no', qty: 10, price: 0.4, fee: 0.12, orderId: 'fk-b' },
  { id: 'fp1', t: t0 + 200, exchange: 'Polymarket', type: 'trade', market: FK.slug, qty: 10, price: 0.35, fee: null, pnl: null, owner: 'Artie' },
  { id: 'fp2', t: t0 + 60e3 + 200, exchange: 'Polymarket', type: 'trade', market: FK.slug, qty: 10, price: 0.45, fee: null, pnl: null, owner: 'Artie' },
  { id: 'fp3', t: t0 + 3600e3, exchange: 'Polymarket', type: 'trade', market: FK.slug, qty: 10, price: 0.05, fee: null, amount: 0.5, pnl: -3, owner: 'Artie' },
  { id: 'fp4', t: t0 + 3600e3, exchange: 'Polymarket', type: 'trade', market: FK.slug, qty: 10, price: 0.55, fee: null, amount: 5.5, pnl: 1, owner: 'Artie' },
  { id: 'fs1', t: t0 + 864e5, exchange: 'Kalshi', type: 'settlement', market: FK.a, side: 'yes', qty: 10, fee: 0, amount: 0, pnl: -3 },
  { id: 'fs2', t: t0 + 864e5, exchange: 'Kalshi', type: 'settlement', market: FK.b, side: 'no', qty: 10, fee: 0, amount: 10, pnl: 6 }];
const FAKE_RES = { [FK.a]: 'yes', [FK.b]: 'no' };
const settleFake = async (ledger, tax = fakeTax()) => { reset(); wr('arb-live.json', ledger); wr('taxlog.json', tax); mockKalshi({ results: FAKE_RES }); mockPm({ reads: [0] }); fastTimers(); try { await LIVE.settleLocks(); } finally { realTimers(); } return rd('arb-live.json'); };
test('nov29-s1 (fake data): one Polymarket slug shared by two Kalshi tickers is ONE group and its P&L is counted ONCE (pure + full settle pass + board)', async () => {
  const L = fakeMis(), T = fakeTax(), g = LIVE.groupRows(L); assert.strictEqual(g.length, 1); assert.strictEqual(g[0].length, 2);
  const rc = LIVE.reconcileLegs(T, L); assert.strictEqual(+rc.pm.pnl.toFixed(2), -2); assert.strictEqual(+rc.byTicker[0].pnl.toFixed(2), -3.1); assert.strictEqual(+rc.byTicker[1].pnl.toFixed(2), 5.88); assert.strictEqual(rc.total, 0.78); assert.ok(rc.done);
  const A = await settleFake(L); assert.ok(A.every(r => r.settled && r.reconciled?.source === 'taxlog'), JSON.stringify(A.map(r => r.reconciled)));
  assert.deepStrictEqual(A.map(r => r.realized), [-4.1, 4.88]); assert.deepStrictEqual(A.map(r => r.reconciled.pmPnl), [-1, -1]); assert.strictEqual(+(A[0].reconciled.pmPnl + A[1].reconciled.pmPnl).toFixed(2), -2);
  assert.strictEqual(LIVE.liveSummary().allTime.profit, 0.78);
});
test('nov29-s2 (fake data): YES + NO held together on one ticker net to $1 a pair (the netting credit), on a "fill (sell no)" unwind', async () => {
  const t = Date.now() - 2 * 864e5, rec = { t, day: 'x', mode: 'live', key: 'FAKE|NET', label: 'N', contracts: 10, yesOn: 'Kalshi', noOn: 'Polymarket', kalshi: { side: 'yes', ticker: 'KXFAKE-NET', px: 0.4, orderId: 'fn-1', unwindOrderId: 'fn-2' }, pm: { side: 'short', slug: 'fake-net', px: 0.55, filled: 0 }, status: 'unwound', steps: ['Kalshi yes 10/10 @0.40', 'Polymarket short 0/10', 'Unwound Kalshi: sold 10/10'], loss: 1.5 };
  const tax = [{ id: 'n1', t: t + 100, exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXFAKE-NET', side: 'yes', qty: 10, price: 0.4, fee: 0.1, orderId: 'fn-1' },
    { id: 'n2', t: t + 5000, exchange: 'Kalshi', type: 'fill (sell no)', market: 'KXFAKE-NET', side: 'no', qty: 10, price: 0.55, fee: 0.1, orderId: 'fn-2' }];
  const k = LIVE.reconcileLegs(tax, rec).kalshi; assert.strictEqual(k.netting, 10); assert.strictEqual(k.held, 0); assert.ok(k.done);
  assert.strictEqual(+k.pnl.toFixed(2), 0.3, '10×$1 credit − 4.00 − 5.50 − 0.20 fees = +0.30 (no credit would be −9.70)');
  const half = LIVE.reconcileLegs([tax[0], { ...tax[1], qty: 4 }], { ...rec, contracts: 10 }).kalshi; assert.strictEqual(half.netting, 4); // credit = $1 × min(YES, NO)
  reset(); wr('arb-live.json', [rec]); wr('taxlog.json', tax); mockKalshi({ result: 'yes' }); mockPm({ reads: [0] }); fastTimers(); try { await LIVE.settleLocks(); } finally { realTimers(); }
  const r = rd('arb-live.json')[0]; assert.strictEqual(r.realized, 0.3, JSON.stringify(r.reconciled)); assert.strictEqual(r.reconciled.source, 'taxlog');
});
test('nov29-b4 (guard, fake data): MISPAIRED rows WAIT when the taxlog has no Kalshi settlement yet (never assumed)', async () => {
  const A = await settleFake(fakeMis(), fakeTax().filter(x => x.type !== 'settlement')); assert.ok(A.every(r => !r.settled && r.realized == null), JSON.stringify(A));
});

// ================= nov29 (b): MISPAIRED rows settle from real records; ledger reconciled to actual fills + fees =================
// The repo is PUBLIC: real trade data is never committed. The real-data tests read a BOX-ONLY copy of the Mac's data/taxlog.json + data/arb-live.json
// (with the public Kalshi results and the audited expected totals) from ARB_REAL_FIXTURE, default /workspace/review/nov29/arb-nov29-real.json.
// If the file is missing, those tests print SKIP (the run exits 1 unless ARB_ALLOW_SKIP=1); if it is present but malformed or not the pinned file, they FAIL. Times are shifted so the newest record is 1h old (7-day backfill window stays valid).
const REAL_PATH = process.env.ARB_REAL_FIXTURE || '/workspace/review/nov29/arb-nov29-real.json';
// Only the fixture's sha256 is committed (no data): an edited fixture (or edited expected totals) can't pass itself.
const REAL_SHA256 = '6d8a367fe4c8376511cab17f1e60828bf7e9b372cf4f73b783b1f7310fef0214';
let REAL = null, REAL_ERR = null, REAL_MISSING = false;
try {
  const buf = fs.readFileSync(REAL_PATH), h = require('crypto').createHash('sha256').update(buf).digest('hex');
  if (h !== REAL_SHA256) throw new Error(`real fixture sha256 ${h.slice(0, 16)}… != pinned ${REAL_SHA256.slice(0, 16)}… (edited or wrong file)`);
  const j = JSON.parse(buf.toString('utf8'));
  if (!(j && Array.isArray(j.taxlog) && j.taxlog.length && Array.isArray(j.live) && j.live.length && j.results && typeof j.results === 'object' && j.expected && typeof j.expected === 'object' && j.expected.match)) throw new Error('real fixture malformed: needs taxlog[], live[], results{}, expected{match}');
  REAL = j;
} catch (e) { if (e.code === 'ENOENT') REAL_MISSING = true; else REAL_ERR = e; } // missing = SKIP (exit 1 unless ARB_ALLOW_SKIP=1); present but bad = FAIL
const testReal = (name, fn) => tests.push({ name: name + ' [real fixture]', fn: REAL_ERR ? () => { throw REAL_ERR; } : fn, skip: REAL_MISSING ? `real fixture not found at ${REAL_PATH} (box-only; never committed)` : null });
const E = REAL ? REAL.expected : {}, M = REAL ? Object.fromEntries(Object.entries(E.match).map(([k, v]) => [k, k === 'cliffSlug' ? v : new RegExp(v)])) : {};
const SHIFT = REAL ? Date.now() - 3600e3 - Math.max(...REAL.taxlog.map(x => x.t), ...REAL.live.map(x => x.t)) : 0;
const shiftRow = x => { const y = JSON.parse(JSON.stringify(x)); for (const k of ['t', 'settledAt']) if (y[k]) y[k] += SHIFT; if (y.exited?.t) y.exited.t += SHIFT; return y; };
const realTax = () => REAL.taxlog.map(shiftRow), realLive = () => REAL.live.map(shiftRow);
const misRows = () => realLive().filter(r => r.status === 'MISPAIRED');
const settleReal = async (ledger, tax = realTax()) => { reset(); wr('arb-live.json', ledger); wr('taxlog.json', tax); mockKalshi({ results: REAL.results }); mockPm({ reads: [0] }); fastTimers(); try { await LIVE.settleLocks(); } finally { realTimers(); } return rd('arb-live.json'); };
const byTicker = (A, re) => A.filter(r => re.test(r.kalshi.ticker));
const sum2 = xs => +xs.reduce((t, x) => t + x, 0).toFixed(2);
testReal('nov29-b1: MISPAIRED group books its exchange truth = Kalshi per ticker + the shared Polymarket leg counted once (was: never settled)', async () => {
  const A = await settleReal(realLive()), Mi = A.filter(r => r.status === 'MISPAIRED');
  assert.ok(Mi.length > 0 && Mi.every(r => r.settled && r.realized != null), JSON.stringify(Mi.map(r => [r.settled, r.realized])));
  assert.strictEqual(sum2(Mi.map(r => r.realized)), E.mispaired);
  const U = byTicker(Mi, M.uncw), P = byTicker(Mi, M.prin);
  assert.strictEqual(U[0].reconciled.kalshiPnl, E.uncwKalshi); assert.strictEqual(P[0].reconciled.kalshiPnl, E.prinKalshi); assert.strictEqual(+(U[0].reconciled.pmPnl + P[0].reconciled.pmPnl).toFixed(2), E.princetonPm);
});
testReal('nov29-b2: must-fix 1: NO buys logged as "fill (sell no)" are buys; a buy-YES + "sell no" unwind nets to $1 a pair; multi-row early exits reconcile', () => {
  const L = realLive(), T = realTax();
  assert.strictEqual(+LIVE.reconcileLegs(T, byTicker(L, M.uncw)).kalshi.pnl.toFixed(2), E.uncwKalshi);
  const mem = LIVE.reconcileLegs(T, byTicker(L, M.memphis)).kalshi; assert.strictEqual(+mem.pnl.toFixed(2), E.memphis); assert.strictEqual(mem.netting, E.memphisNetting); assert.strictEqual(mem.held, 0); assert.ok(mem.done);
  const par = LIVE.reconcileLegs(T, byTicker(L, M.paris)); assert.strictEqual(+par.kalshi.pnl.toFixed(2), E.parisKalshi); assert.strictEqual(+par.pm.pnl.toFixed(2), E.parisPm); assert.strictEqual(par.total, E.paris);
  const chi = LIVE.reconcileLegs(T, byTicker(L, M.chicago)); assert.strictEqual(chi.pmNeeded, false); assert.strictEqual(chi.total, E.chicago); // one-leg trade: Kalshi only
});
testReal('nov29-b3: the booked MISPAIRED loss trips the breaker although the trades are days old and the breaker was cleared after them', async () => {
  const BOT = require(path.join(SB, 'arb-bot.js'));
  reset(); wr('arb-live.json', misRows().map(r => ({ ...r, t: r.t - 3 * 864e5 }))); wr('arb-breaker.json', { t: Date.now() - 864e5 }); assert.strictEqual(BOT.breaker(), null, 'quiet before booking');
  const A = await settleReal(misRows()); try { fs.unlinkSync(F('arb-halt.json')); } catch {}
  wr('arb-breaker.json', { t: Date.now() - 1000 }); wr('arb-live.json', A.map(r => ({ ...r, settledAt: Date.now() })));
  assert.match(String(BOT.breaker()), /safety breaker: \d+ failed live trade/); assert.ok(rd('arb-halt.json'));
});
testReal('nov29-b5: the whole real ledger in one settle pass: every closed trade computes its exchange truth (Paris, MISPAIRED, Memphis, Chicago), board week = closed sum; + the open lock\'s Polymarket sale cash = audited week', async () => {
  const A = await settleReal(realLive());
  assert.strictEqual(sum2(byTicker(A, M.paris).map(r => r.realized)), E.paris); assert.ok(byTicker(A, M.paris).every(r => r.reconciled.bookedAtLimits > 0));
  assert.strictEqual(sum2(byTicker(A, M.memphis).map(r => r.realized)), E.memphis);
  const chi = byTicker(A, M.chicago); assert.ok(chi.length && chi.every(r => r.realized != null && r.reconciled.source === 'taxlog'), 'Chicago re-booked from the taxlog'); assert.strictEqual(sum2(chi.map(r => r.realized)), E.chicago);
  const s = LIVE.liveSummary(); assert.strictEqual(s.week.profit, E.closedWeek); assert.strictEqual(s.allTime.profit, E.closedWeek);
  const cliffCash = sum2(realTax().filter(x => x.exchange === 'Polymarket' && x.market === M.cliffSlug && x.owner === 'Artie' && x.pnl != null).map(x => +x.pnl)); // still-open lock: Polymarket leg sold, cash realized
  assert.strictEqual(cliffCash, E.cliffCash); assert.strictEqual(+(s.week.profit + cliffCash).toFixed(2), E.week);
});
testReal('nov29-b6: must-fix 2+3: a Polymarket slug shared by two Kalshi tickers is ONE group, counted once; realized P&L rows get no modeled fee', () => {
  const Mi = misRows(), g = LIVE.groupRows(Mi); assert.strictEqual(g.length, 1); assert.strictEqual(g[0].length, Mi.length);
  const rc = LIVE.reconcileLegs(realTax(), Mi); assert.strictEqual(+rc.pm.pnl.toFixed(2), E.princetonPm); assert.strictEqual(rc.pm.feesModeled, false); assert.strictEqual(rc.total, E.mispaired);
});
test('nov29-b7: must-fix 4: Amos\'s manual fill on the same ticker inside the time window is capped out (row bought 10, Amos 50)', () => {
  const t = Date.now() - 864e5, rec = lock({ t, contracts: 10, kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.4 } });
  const rows = [{ exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 10, price: 0.4, fee: 0.17, t: t + 100 }, { exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 50, price: 0.45, fee: 0.87, t: t + 5 * 60e3 }];
  const k = LIVE.reconcileLegs(rows, rec).kalshi; assert.strictEqual(k.held, 10); assert.strictEqual(+k.cost.toFixed(2), 4); assert.strictEqual(+k.fees.toFixed(2), 0.17);
  const short = LIVE.reconcileLegs(rows.slice(1).map(x => ({ ...x, qty: 6 })), rec).kalshi; assert.strictEqual(short.complete, false); assert.strictEqual(short.done, false); // fewer than the row bought: fail closed
});
test('nov29-b8: a verified lock is re-booked at ACTUAL fills + fees (order-id match; another order on the ticker excluded)', async () => {
  const rec = lock({ kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.45, orderId: 'kord-1' } });
  const tax = [{ id: 'f1', t: rec.t + 200, exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 10, price: 0.43, fee: 0.17, orderId: 'kord-1' },
    { id: 'f2', t: rec.t + 300, exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 7, price: 0.44, fee: 0.12, orderId: 'kord-OTHER' },
    { id: 's1', t: rec.t + 864e5, exchange: 'Kalshi', type: 'settlement', market: 'KXT-A', side: 'yes', qty: 17, fee: 0, amount: 17, pnl: 9.62 },
    { id: 'p1', t: rec.t + 400, exchange: 'Polymarket', type: 'trade', market: 'pm-slug', qty: 10, price: 0.48, fee: 0.17, pnl: null, owner: 'Artie' },
    { id: 'p2', t: rec.t + 864e5, exchange: 'Polymarket', type: 'settlement', market: 'pm-slug', fee: null, pnl: -4.8, owner: 'Artie' }];
  reset(); wr('arb-live.json', [rec]); wr('taxlog.json', tax); mockKalshi({ result: 'yes' }); mockPm({ snapshot: [resolution(-4.8)] }); await LIVE.settleLocks(); const r = rd('arb-live.json')[0];
  // Kalshi: −10×0.43 − 0.17 + 10 (net YES, result yes) = 5.53; Polymarket: −4.80 − 0.17 recorded buy fee = −4.97; total +0.56 (limit prices said +0.15)
  assert.strictEqual(r.settled, true); assert.strictEqual(r.realized, 0.56, JSON.stringify(r.reconciled)); assert.strictEqual(r.reconciled.bookedAtLimits, 0.15);
});
test('nov29-b9: lock settles when the taxlog has not synced yet (reconcilePending), then reconciles on a later pass', async () => {
  const rec = lock({ kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.45, orderId: 'kord-1' } });
  reset(); wr('arb-live.json', [rec]); mockKalshi({ result: 'yes' }); mockPm({ snapshot: [resolution(-4.8)] }); await LIVE.settleLocks(); let r = rd('arb-live.json')[0];
  assert.ok(r.settled && r.realized == null && r.reconcilePending === true); assert.strictEqual(LIVE.liveSummary().allTime.profit, 0.15);
  wr('taxlog.json', [{ id: 'f1', t: rec.t + 200, exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 10, price: 0.45, fee: 0.17, orderId: 'kord-1' }, { id: 's1', t: rec.t + 864e5, exchange: 'Kalshi', type: 'settlement', market: 'KXT-A', side: 'yes', qty: 10, amount: 10 },
    { id: 'p1', t: rec.t + 400, exchange: 'Polymarket', type: 'trade', market: 'pm-slug', qty: 10, price: 0.5, fee: 0.18, pnl: null, owner: 'Artie' }, { id: 'p2', t: rec.t + 864e5, exchange: 'Polymarket', type: 'settlement', market: 'pm-slug', pnl: -5, owner: 'Artie' }]);
  await LIVE.settleLocks(); r = rd('arb-live.json')[0]; assert.strictEqual(r.realized, +(-4.5 - 0.17 + 10 - 5 - 0.18).toFixed(2)); assert.ok(!r.reconcilePending);
});
test('nov29-b10: taxlog.js stores the raw Kalshi action and side (and order id) on every fill', async () => {
  reset(); const TAX = require(path.join(SB, 'taxlog.js'));
  global.fetch = async url => { const u = String(url); const ok = j => ({ ok: true, status: 200, text: async () => JSON.stringify(j), json: async () => j });
    if (u.includes('/portfolio/fills')) return ok({ fills: [{ fill_id: 'f1', ticker: 'KXT-A', action: 'sell', side: 'no', no_price_dollars: '0.27', count_fp: '9', fee_cost: '0.12', order_id: 'ord-9', created_time: '2026-11-27T12:00:00Z' }] });
    if (u.includes('/portfolio/settlements')) return ok({ settlements: [] }); throw new Error('unexpected ' + u); };
  await TAX.sync({}); const row = rd('taxlog.json').find(x => x.exchange === 'Kalshi');
  assert.strictEqual(row.action, 'sell'); assert.strictEqual(row.rawSide, 'no'); assert.strictEqual(row.orderId, 'ord-9'); assert.strictEqual(row.price, 0.27); assert.strictEqual(row.qty, 9);
});
test('nov29-b11: round 2 #1: a fill carrying a DIFFERENT order id inside the entry window is someone else\'s (excluded); fills with no id still match by window', () => {
  const t = Date.now() - 864e5, rec = lock({ t, contracts: 10, kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.4, orderId: 'kord-1' } });
  const amos = { exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 10, price: 0.3, fee: 0.1, t: t - 60e3, orderId: 'amos-1' };
  const mine = { exchange: 'Kalshi', type: 'fill (buy yes)', market: 'KXT-A', side: 'yes', qty: 10, price: 0.4, fee: 0.17, t: t + 100, orderId: 'kord-1' };
  let k = LIVE.reconcileLegs([amos, mine], rec).kalshi; assert.strictEqual(k.held, 10); assert.strictEqual(+k.cost.toFixed(2), 4); assert.strictEqual(+k.fees.toFixed(2), 0.17);
  k = LIVE.reconcileLegs([amos], rec).kalshi; assert.strictEqual(k.held, 0); assert.strictEqual(k.complete, false); assert.strictEqual(k.done, false); // only a foreign fill: incomplete, never done
  const old = { ...mine, orderId: undefined }; k = LIVE.reconcileLegs([amos, old], rec).kalshi; assert.strictEqual(+k.cost.toFixed(2), 4); // id-less (pre-sync) fill: window match
  const legacy = lock({ t, contracts: 10, kalshi: { side: 'yes', ticker: 'KXT-A', px: 0.4 } }); k = LIVE.reconcileLegs([mine], legacy).kalshi; assert.strictEqual(k.held, 10); // row with no ids: window match
});
test('nov29-b12: round 2 #2: a settled UNHEDGED row (one-leg loss booked at limit prices) is re-booked from the taxlog; unsettled UNHEDGED waits', async () => {
  const t = Date.now() - 2 * 864e5, row = { key: 'KXT-U|U', t, status: 'UNHEDGED', contracts: 10, kalshi: { side: 'no', ticker: 'KXT-U', px: 0.4 }, pm: { status: 'EXPIRED', filled: 0 }, settled: true, loss: 4, profit: 0 };
  const tax = [{ id: 'u1', t: t + 100, exchange: 'Kalshi', type: 'fill (sell no)', market: 'KXT-U', side: 'no', qty: 10, price: 0.4, fee: 0.17 },
    { id: 'u2', t: t + 864e5, exchange: 'Kalshi', type: 'settlement', market: 'KXT-U', side: 'yes', qty: 10, fee: 0, amount: 0, pnl: -4 }];
  reset(); wr('arb-live.json', [row, { ...row, key: 'KXT-V|V', settled: false, kalshi: { ...row.kalshi, ticker: 'KXT-V' } }]); wr('taxlog.json', tax); mockKalshi({ result: 'yes' }); mockPm({ reads: [0] });
  await LIVE.settleLocks(); const [a, b] = rd('arb-live.json');
  assert.strictEqual(a.realized, -4.17, JSON.stringify(a.reconciled)); assert.strictEqual(a.reconciled.source, 'taxlog'); assert.strictEqual(b.realized, undefined);
});
test('nov29-b13: should-fix: Kalshi\'s canonical outcome_side is stored and wins over the raw side when picking the side and price', async () => {
  reset(); const TAX = require(path.join(SB, 'taxlog.js'));
  global.fetch = async url => { const u = String(url); const ok = j => ({ ok: true, status: 200, text: async () => JSON.stringify(j), json: async () => j });
    if (u.includes('/portfolio/fills')) return ok({ fills: [{ fill_id: 'f1', ticker: 'KXT-A', action: 'sell', side: 'yes', outcome_side: 'no', yes_price_dollars: '0.73', no_price_dollars: '0.27', count_fp: '9', fee_cost: '0.12', order_id: 'ord-9', created_time: '2026-11-27T12:00:00Z' }] });
    if (u.includes('/portfolio/settlements')) return ok({ settlements: [] }); throw new Error('unexpected ' + u); };
  await TAX.sync({}); const row = rd('taxlog.json').find(x => x.exchange === 'Kalshi');
  assert.strictEqual(row.outcomeSide, 'no'); assert.strictEqual(row.rawSide, 'yes'); assert.strictEqual(row.side, 'no'); assert.strictEqual(row.price, 0.27);
  const rec = lock({ t: Date.parse('2026-11-27T12:00:00Z') - 1000, contracts: 9, kalshi: { side: 'no', ticker: 'KXT-A', px: 0.27, orderId: 'ord-9' } });
  const k = LIVE.reconcileLegs([{ ...row, side: 'yes', type: 'fill (sell yes)' }], rec).kalshi; assert.strictEqual(k.held, 9); assert.strictEqual(+k.cost.toFixed(2), 2.43); // outcomeSide beats a misleading side
});

// ================= nov29 must-fix 8: fail closed (atomic merged ledger writes, corrupt ledger = breaker tripped, half-written halt = halted) =================
test('nov29-f1 (fake data): settleLocks merges: a row liveTrade writes while settle awaits the network survives; no temp file left', async () => {
  reset(); wr('arb-live.json', fakeMis()); wr('taxlog.json', fakeTax()); mockKalshi({ results: FAKE_RES }); mockPm({ reads: [0] });
  const inner = global.fetch; global.fetch = async (u, i) => { if (String(u).includes('/markets/')) await new Promise(r => realTimeout(r, 60)); return inner(u, i); };
  const p = LIVE.settleLocks(); await new Promise(r => realTimeout(r, 20));
  const cur = rd('arb-live.json'); cur.push(lock({ key: 'NEW', status: 'UNVERIFIED', steps: ['written mid-settle'] })); wr('arb-live.json', cur);
  await p; const A = rd('arb-live.json'); assert.ok(A.some(r => r.key === 'NEW')); assert.ok(A.filter(r => r.status === 'MISPAIRED').every(r => r.settled));
  assert.ok(!fs.readdirSync(F('')).some(f => f.endsWith('.tmp')));
});
test('nov29-f2: corrupt arb-live.json -> breaker trips (halt), settleLocks writes nothing, liveTrade refuses to trade', async () => {
  const BOT = require(path.join(SB, 'arb-bot.js'));
  reset(); wrRaw('arb-live.json', '[{"status":"UNVERIFIED","t":'); assert.match(String(BOT.breaker()), /ledger unreadable/); assert.ok(LIVE.halted());
  assert.strictEqual(await LIVE.settleLocks(), 0); assert.strictEqual(fs.readFileSync(F('arb-live.json'), 'utf8'), '[{"status":"UNVERIFIED","t":');
  LIVE.clearHalt(); mockKalshi(); mockPm({}); const r = await LIVE.liveTrade(get, OPP, X, EXEC, null); assert.match(String(r.skipped), /ledger unreadable/); assert.strictEqual(KAL.orders.length, 0);
});
test('nov29-f3: half-written / garbage halt file reads as HALTED; "null" and a missing file read as not halted', () => {
  reset(); wrRaw('arb-halt.json', '{"t": 1795, "reason": "Polymarket ord'); assert.ok(LIVE.halted()?.corrupt);
  wrRaw('arb-halt.json', ''); assert.ok(LIVE.halted()); wrRaw('arb-halt.json', '7'); assert.ok(LIVE.halted());
  wrRaw('arb-halt.json', 'null'); assert.strictEqual(LIVE.halted(), null); reset(); assert.strictEqual(LIVE.halted(), null);
});
test('nov29-f4: ARB HALTED alert names the ticker, contracts, $ at risk and game time; nothing is sold back', async () => {
  const sent = []; const NS = require(path.join(SB, 'notify-style.js')), orig = NS.send; NS.send = async m => { sent.push(m); };
  try {
    const { rec } = await runUnclear([0]); assert.strictEqual(kSells(), 0);
    const h = rd('arb-halt.json'); assert.ok(h.reason.includes('KXT-A') && /10 Kalshi yes contracts/.test(h.reason) && /\$4\.\d\d at risk/.test(h.reason), h.reason);
    const BOT = require(path.join(SB, 'arb-bot.js')); await BOT.notifyLive({ rec: { ...rec, start: '2026-11-29T18:00:00Z' }, halt: true });
    const m = sent.find(x => x.verb === 'ARB HALTED'); assert.ok(m, 'no alert');
    assert.match(m.line1, /KXT-A: 10 Kalshi yes contracts, \$4\.\d\d at risk, game Sun, Nov 29, 12:00 PM CT\. Nothing was sold back automatically\./);
    assert.match(LIVE.haltDetail(lock({ kalshi: { side: 'no', ticker: 'KXNCAAMBGAME-26DEC05AAABBB-BBB', px: 0.25 }, contracts: 12 })), /12 Kalshi no contracts, \$3\.\d\d at risk, game Dec 5, 2026/);
  } finally { NS.send = orig; }
});
test('nov29-f5: never auto-unwind: early-exit scan in AUTO mode places no order while halted', async () => {
  reset(); wr('arb-live.json', [lock()]); LIVE.halt('test halt', null); mockKalshi(); mockPm({});
  const out = await LIVE.earlyExitScan({ earlyExit: 'auto' }, get, null); assert.deepStrictEqual(out, []); assert.strictEqual(KAL.orders.length, 0); assert.strictEqual(PM.posts.length, 0);
});

// ================= nov29 (c): honest paper mode =================
const PC = { maxPerSideUsd: 5, dailyCapUsd: 500, minLockCents: 2, paperLegFailPct: 0.15, paperLatencyCents: 1, paperUnwindCents: 3 };
const paperOpp = k => ({ ...OPP, key: 'paper-' + k + '-' + Math.random() });
test('nov29-c1: a paper lock books NO profit at entry: summary profit 0, the modeled value is pending (was: quoted lock counted as profit at once)', async () => {
  reset(); const r = await EXEC.paperTrade(get, paperOpp('c1'), PC); assert.ok(r && !r.skipped, JSON.stringify(r));
  const s = EXEC.paperSummary(); assert.strictEqual(s.today.profit, 0); assert.ok(r.profit > 0);
  assert.ok(r.model && s.today.pending === r.model.expected && r.model.expected < r.profit, JSON.stringify(r.model));
});
test('nov29-c2: settlement verifies exactly one leg paid -> booked at the modeled value (second-leg-fail + latency), documented formula', async () => {
  reset(); const r = await EXEC.paperTrade(get, paperOpp('c2'), PC); const A = rd('arb-paper.json'); A[0].t -= 2 * 3600e3; wr('arb-paper.json', A);
  const n = r.contracts, lockNet = n - r.yCost - r.nCost - r.fees, kPx = r.avgYes, sell = kPx - 0.03, kf = p => 0.07 * p * (1 - p);
  const want = +((1 - 0.15) * (lockNet - n * 0.01) - 0.15 * (n * 0.03 + n * (kf(kPx) + kf(sell)))).toFixed(2);
  assert.strictEqual(await EXEC.settlePaper(get, PC, { kRes: async () => 'yes', pmRes: async () => true }), 1); // Kalshi YES won, Polymarket long won -> our short lost: exactly one leg paid
  const p = rd('arb-paper.json')[0]; assert.strictEqual(p.status, 'win'); assert.strictEqual(p.realized, want); assert.ok(p.realized < r.profit);
  assert.strictEqual(EXEC.paperSummary().today.profit, want); assert.strictEqual(EXEC.paperSummary().today.pending, 0);
});
test('nov29-c3: paper pair where both legs lost -> full cost booked as a loss; both paid / void -> not a win; unresolved -> stays open', async () => {
  const mk = async () => { reset(); const r = await EXEC.paperTrade(get, paperOpp('c3'), PC); const A = rd('arb-paper.json'); A[0].t -= 2 * 3600e3; wr('arb-paper.json', A); return r; };
  let r = await mk(); await EXEC.settlePaper(get, PC, { kRes: async () => 'no', pmRes: async () => true }); let p = rd('arb-paper.json')[0];
  assert.strictEqual(p.status, 'broken'); assert.strictEqual(p.realized, -+(r.yCost + r.nCost + r.fees).toFixed(2));
  await mk(); await EXEC.settlePaper(get, PC, { kRes: async () => 'yes', pmRes: async () => false }); p = rd('arb-paper.json')[0]; assert.strictEqual(p.status, 'unverified'); assert.strictEqual(p.realized, null); assert.strictEqual(EXEC.paperSummary().today.profit, 0);
  await mk(); await EXEC.settlePaper(get, PC, { kRes: async () => 'yes', pmRes: async () => 'void' }); p = rd('arb-paper.json')[0]; assert.strictEqual(p.status, 'void'); assert.strictEqual(EXEC.paperSummary().today.profit, 0);
  await mk(); assert.strictEqual(await EXEC.settlePaper(get, PC, { kRes: async () => 'yes', pmRes: async () => null }), 0); assert.ok(!rd('arb-paper.json')[0].settled);
});
test('nov29-c4: second-leg-fail rate is measured from the live ledger when not configured (10+ attempts), else 0.15 default', async () => {
  const rows = [...Array(7)].map(() => lock()).concat([lock({ status: 'unwound' }), lock({ status: 'UNHEDGED' }), lock({ status: 'UNVERIFIED' })]);
  assert.strictEqual(EXEC.measuredLegFail(rows), 0.3); assert.strictEqual(EXEC.measuredLegFail(rows.slice(0, 9)), null);
  const r = { contracts: 10, yesOn: 'Kalshi', avgYes: 0.42, avgNo: 0.5, yCost: 4.2, nCost: 5, fees: 0.35 };
  assert.strictEqual(EXEC.paperModel(r, {}, rows).legFailPct, 0.3); assert.strictEqual(EXEC.paperModel(r, {}, rows).legFailSource, 'measured');
  assert.strictEqual(EXEC.paperModel(r, {}, []).legFailPct, 0.15); assert.strictEqual(EXEC.paperModel(r, { paperLegFailPct: 0.05 }, rows).legFailPct, 0.05);
});
test('nov29-c5: Polymarket US public result parser: closed + long side price 1/0, 0.5 = void, open = not yet', async () => {
  const g = m => async () => ({ market: m }), side = (l, px) => ({ long: l, price: px });
  assert.strictEqual(await EXEC.pmLongResult(g({ closed: true, marketSides: [side(true, '1'), side(false, '0')] }), 's'), true);
  assert.strictEqual(await EXEC.pmLongResult(g({ closed: true, marketSides: [side(true, '0'), side(false, '1')] }), 's'), false);
  assert.strictEqual(await EXEC.pmLongResult(g({ closed: true, marketSides: [side(true, '0.5'), side(false, '0.5')] }), 's'), 'void');
  assert.strictEqual(await EXEC.pmLongResult(g({ closed: false, marketSides: [side(true, '0.97')] }), 's'), null);
});

test('nov29-c6: must-fix 7: markets that never resolve get a next-check time, so 25 dead older records cannot starve a newer resolvable one', async () => {
  reset(); EXEC.NEXT_CHECK.clear(); const now = Date.now(), old = Array.from({ length: 25 }, (_, i) => ({ t: now - 48 * 3600e3 + i, day: 'x', mode: 'paper', label: 'dead' + i, yesOn: 'Kalshi', noOn: 'Polymarket', kalshi: { side: 'yes', ticker: 'KXDEAD-' + i }, pm: { side: 'short', slug: 'dead-' + i }, contracts: 10, avgYes: 0.45, avgNo: 0.5, yCost: 4.5, nCost: 5, fees: 0.35, profit: 0.15, status: 'open', settled: false }));
  wr('arb-paper.json', [...old, { ...old[0], t: now - 2 * 3600e3, label: 'live', kalshi: { side: 'yes', ticker: 'KXLIVE' }, pm: { side: 'short', slug: 'live' } }]);
  let reads = 0; const g = async (w, p) => { reads++; return w === 'k' ? { market: /KXLIVE/.test(p) ? { result: 'yes' } : { status: 'open' } } : (/\/live$/.test(p) ? { market: { closed: true, marketSides: [{ long: true, price: '0' }] } } : null); };
  await EXEC.settlePaper(g, {}, { now }); assert.strictEqual(reads, 20); assert.ok(!rd('arb-paper.json').find(r => r.label === 'live').settled);
  await EXEC.settlePaper(g, {}, { now: now + 60e3 }); assert.ok(rd('arb-paper.json').find(r => r.label === 'live').settled, 'resolvable record reached on pass 2');
  reads = 0; await EXEC.settlePaper(g, {}, { now: now + 120e3 }); assert.strictEqual(reads, 0, 'dead markets wait for their next check');
  await EXEC.settlePaper(g, {}, { now: now + 31 * 60e3 }); assert.ok(reads > 0, 'checked again after 30 min');
});
test('nov29-c7: Kalshi market finalized with no result string -> paper record waits (never booked as void)', async () => {
  reset(); EXEC.NEXT_CHECK.clear(); wr('arb-paper.json', [{ t: Date.now() - 2 * 3600e3, day: 'x', mode: 'paper', label: 'P', yesOn: 'Kalshi', noOn: 'Polymarket', kalshi: { side: 'yes', ticker: 'KXP-9' }, pm: { side: 'short', slug: 'p-9' }, contracts: 10, avgYes: 0.45, avgNo: 0.5, yCost: 4.5, nCost: 5, fees: 0.35, profit: 0.15, status: 'open', settled: false }]);
  await EXEC.settlePaper(async w => w === 'k' ? { market: { status: 'finalized' } } : { market: { closed: true, marketSides: [{ long: true, price: '0' }] } }, {}); assert.ok(!rd('arb-paper.json')[0].settled);
});

// ---------- run ----------
(async () => {
  let pass = 0, fail = 0; const quiet = console.warn; console.warn = () => {};
  let skip = 0; for (const t of tests) { if (t.skip) { skip++; quiet(`SKIP  ${t.name}: ${t.skip}`); continue; } try { await t.fn(); pass++; quiet(`PASS  ${t.name}`); } catch (e) { fail++; quiet(`FAIL  ${t.name}\n      ${String(e.stack || e).split('\n').slice(0, 4).join('\n      ')}`); } finally { realTimers(); global.fetch = realFetch; } }
  quiet(`\n${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''} (${tests.length} tests)`);
  try { fs.rmSync(SB, { recursive: true, force: true }); } catch {}
  const allowSkip = process.env.ARB_ALLOW_SKIP === '1';
  if (skip && !allowSkip) quiet(`SKIPPED TESTS COUNT AS FAILURE: ${skip} skipped (set ARB_ALLOW_SKIP=1 to allow a run without the real fixture)`);
  process.exit(fail || (skip && !allowSkip) ? 1 : 0);
})();
