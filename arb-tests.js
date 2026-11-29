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
const wr = (p, v) => fs.writeFileSync(F(p), JSON.stringify(v));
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
    if (u.startsWith('/markets/')) return ok({ market: { exchange_index: 0, ...(KAL.result ? { result: KAL.result, status: 'finalized' } : { status: 'open' }) } });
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

// ---------- run ----------
(async () => {
  let pass = 0, fail = 0; const quiet = console.warn; console.warn = () => {};
  for (const t of tests) { try { await t.fn(); pass++; quiet(`PASS  ${t.name}`); } catch (e) { fail++; quiet(`FAIL  ${t.name}\n      ${String(e.stack || e).split('\n').slice(0, 4).join('\n      ')}`); } finally { realTimers(); global.fetch = realFetch; } }
  quiet(`\n${pass} passed, ${fail} failed (${tests.length} tests)`);
  try { fs.rmSync(SB, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})();
