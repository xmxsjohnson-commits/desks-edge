'use strict';
// fastlane-tests.js: offline tests for Artie's fast lane (arb-fast.js + its wiring in arb-bot.js). Run: node fastlane-tests.js
// Every network call is mocked. The bot runs from a temp copy of the repo with a throwaway test config and test key, so nothing
// here reads the real config.json, touches data/, or can reach an exchange.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const FAST = require('./arb-fast');
let pass = 0, fail = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).split('\n').slice(0, 12).join('\n       ')); } };

// ---------- sandbox: temp copy of the code, test config, throwaway Ed25519 key ----------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fastlane-'));
for (const f of fs.readdirSync(__dirname)) if (f.endsWith('.js')) fs.copyFileSync(path.join(__dirname, f), path.join(TMP, f));
fs.mkdirSync(path.join(TMP, 'data'));
fs.writeFileSync(path.join(TMP, 'kalshi.pem'), crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
const setCfg = arb => fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ arb: { kalshiKeyId: 'TEST-ONLY', notify: false, ...arb } }));
const resetData = () => { for (const f of fs.readdirSync(path.join(TMP, 'data'))) fs.unlinkSync(path.join(TMP, 'data', f)); };
setCfg({ exec: { mode: 'paper' } });
const realFetch = globalThis.fetch; globalThis.fetch = async u => { throw new Error('unmocked network call: ' + u); };
const BOT = require(path.join(TMP, 'arb-bot.js')), LIVE = require(path.join(TMP, 'arb-live.js')), EXEC = require(path.join(TMP, 'arb-exec.js')), ACC = require(path.join(TMP, 'account.js'));

// ---------- helpers ----------
const fakeClock = (t = 1e12) => { const c = { t, now: () => c.t, sleep: async ms => { c.t += ms; } }; return c; };
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });
// an NBA winner pair (no rule note, so it is eligible to trade) in the shape the slow scan caches
const TK = 'KXNBAGAME-26NOV29BOSNYK-BOS', SLUG = 'aec-nba-bos-ny-2026-11-29';
const kMkt = (yesAsk, noAsk) => ({ ticker: TK, status: 'active', yes_ask_dollars: String(yesAsk), yes_bid_dollars: String(+(1 - noAsk).toFixed(2)), no_ask_dollars: String(noAsk), no_bid_dollars: String(+(1 - yesAsk).toFixed(2)), title: 'Boston' });
const pMkt = (bid, ask) => ({ slug: SLUG, active: true, closed: false, bestBidQuote: { value: String(bid) }, bestAskQuote: { value: String(ask) }, question: 'Boston vs. New York' });
const pairRow = () => BOT.compare(TK.split('-').slice(0, 2).join('-') + '|BOS', 'Boston to win', BOT.kQuote(kMkt(0.50, 0.52)), BOT.pmQuote(pMkt(0.47, 0.49), false), { game: 'NBA: Boston at New York', league: 'NBA', kind: 'winner', note: '', start: null });
// mocked public GET: Kalshi batch + Polymarket batch; quotes chosen so Kalshi YES 0.45 + Polymarket NO 0.40 is a lock
function mockGet({ kYes = 0.45, kNo = 0.57, pBid = 0.60, pAsk = 0.62, clock, pDelayMs = 0, calls = [] } = {}) {
  return async (which, p) => { calls.push([which, p]);
    if (which === 'k' && p.startsWith('/markets?tickers=')) return { markets: [kMkt(kYes, kNo)] };
    if (which === 'p' && p.startsWith('/v1/markets?slug=')) { if (clock && pDelayMs) { await new Promise(r => setImmediate(r)); clock.t += pDelayMs; } return { markets: [pMkt(pBid, pAsk)] }; }
    throw new Error('unexpected GET ' + which + ' ' + p); };
}
const baseDeps = over => ({ cfg: { minLockCents: 2, fastMaxQuoteMs: 1500, fastPairs: 50 }, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, pairs: () => [pairRow()], breaker: () => null, halted: () => null, ...over });

(async () => {
  console.log('limiter');
  await T('limiter: 200 concurrent requests at rate 10 never exceed 10 in any 1s window', async () => {
    const c = fakeClock(), L = FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep });
    await Promise.all(Array.from({ length: 200 }, () => L.take())); assert.ok(FAST.maxPerWindow(L.log) <= 10, 'max ' + FAST.maxPerWindow(L.log)); assert.strictEqual(L.log.length, 200); });
  await T('limiter: hard cap below 20/s whatever the config says (50 -> 19, junk -> 10)', async () => {
    const c = fakeClock(), L = FAST.makeLimiter({ rate: 50, now: c.now, sleep: c.sleep }); assert.strictEqual(Math.round(L.rate), 19);
    await Promise.all(Array.from({ length: 300 }, () => L.take())); assert.ok(FAST.maxPerWindow(L.log) < 20, 'max ' + FAST.maxPerWindow(L.log));
    L.setRate('junk'); assert.strictEqual(Math.round(L.rate), 10); L.setRate(1e9); assert.strictEqual(Math.round(L.rate), 19); });
  await T('limiter: the bot builds one limiter per exchange, Kalshi default 5/s, Polymarket 10/s, and config cannot push either to 20', async () => {
    assert.notStrictEqual(BOT.LIM.k, BOT.LIM.p); assert.strictEqual(Math.round(BOT.LIM.k.rate), 5); assert.strictEqual(Math.round(BOT.LIM.p.rate), 10);
    BOT.LIM.k.setRate(40); assert.ok(BOT.LIM.k.rate < 20); BOT.LIM.k.setRate(5); });
  await T('limiter: real clock, 25 requests at 19/s take >= 1.2s and stay under 20 per second', async () => {
    const L = FAST.makeLimiter({ rate: 19 }), t0 = Date.now(); await Promise.all(Array.from({ length: 25 }, () => L.take()));
    assert.ok(Date.now() - t0 >= 1200); assert.ok(FAST.maxPerWindow(L.log) < 20); });

  console.log('429');
  await T('429: get backs off (pauses the exchange 2.5s), retries, succeeds, and never exceeds the rate', async () => {
    const c = fakeClock(), L = { k: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }) };
    const hits = []; let n = 0;
    const get = FAST.makeGet({ bases: { k: 'K', p: 'P' }, limiters: L, fetchFn: async u => { hits.push(c.t); return ++n <= 2 ? res(429, {}) : res(200, { ok: u }); } });
    const out = await get('k', '/x'); assert.deepStrictEqual(out, { ok: 'K/x' }); assert.strictEqual(hits.length, 3);
    assert.ok(hits[1] - hits[0] >= 2500 && hits[2] - hits[1] >= 2500, 'backoff gaps ' + hits); assert.ok(FAST.maxPerWindow(L.k.log) <= 10); });
  await T('429: gives up after 3 tries with a clear error; other callers on that exchange wait out the pause too', async () => {
    const c = fakeClock(), L = { k: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }) };
    const get = FAST.makeGet({ bases: { k: 'K', p: 'P' }, limiters: L, fetchFn: async () => res(429, {}) });
    await assert.rejects(get('k', '/x?a=1'), /Kalshi 429 \/x$/); const t = c.t; L.k.backoff(2500); const slot = await L.k.take(); assert.ok(slot >= t + 2500); });
  await T('Kalshi batch fails (500): falls back per ticker and still quotes', async () => {
    const c = fakeClock(), L = { k: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }) };
    const get = FAST.makeGet({ bases: { k: '', p: '' }, limiters: L, fetchFn: async u => u.startsWith('/markets?tickers=') ? res(500, {}) : u.startsWith('/markets/') ? res(200, { market: kMkt(0.45, 0.57) }) : res(200, { markets: [pMkt(0.60, 0.62)] }) });
    const r = await FAST.requote([pairRow()], { get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, now: c.now });
    assert.strictEqual(r.rows.length, 1); assert.ok(r.stats.kReqs >= 2); assert.ok(FAST.maxPerWindow(L.k.log) <= 10); });

  console.log('fast cycle');
  let lat = null;
  await T('lock found: fires into the execution path at once, paper-only flag on, lock->fire latency measured', async () => {
    const fired = []; const r = await FAST.fastCycle(baseDeps({ get: mockGet(), fire: async (locks, opts) => fired.push({ locks, opts, t: Date.now() }) }));
    assert.strictEqual(r.locks, 1); assert.strictEqual(fired.length, 1); assert.deepStrictEqual(fired[0].opts, { fast: true, paperOnly: true });
    assert.strictEqual(fired[0].locks[0].best.yesOn, 'Kalshi'); assert.ok(fired[0].locks[0].best.profit > 0.1); lat = r.fired[0].lockToFireMs; assert.ok(lat < 50, 'lock->fire ' + lat + 'ms'); });
  await T('no lock: nothing fires, near-miss rows still come back for the Artie tab', async () => {
    let n = 0; const r = await FAST.fastCycle(baseDeps({ get: mockGet({ kYes: 0.50, kNo: 0.52, pBid: 0.47, pAsk: 0.49 }), fire: async () => n++ }));
    assert.strictEqual(n, 0); assert.strictEqual(r.rows.length, 1); assert.ok(r.rows[0].best.profit <= 0); });
  await T('stale quote: Polymarket answer 3s after Kalshi (max 1.5s) is rejected, nothing fires', async () => {
    const c = fakeClock(); let n = 0;
    const r = await FAST.fastCycle(baseDeps({ now: c.now, get: mockGet({ clock: c, pDelayMs: 3000 }), fire: async () => n++ }));
    assert.strictEqual(n, 0); assert.strictEqual(r.rejected.length, 1); assert.match(r.rejected[0].why, /stale quote: 3000ms/); });
  await T('stale quote: just inside the max age still fires', async () => {
    const c = fakeClock(); let n = 0; await FAST.fastCycle(baseDeps({ now: c.now, get: mockGet({ clock: c, pDelayMs: 1400 }), fire: async () => n++ })); assert.strictEqual(n, 1); });
  await T('closed Polymarket market or inactive Kalshi market: pair dropped, no fire', async () => {
    let n = 0; const get = async (w, p) => w === 'k' ? { markets: [{ ...kMkt(0.45, 0.57), status: 'closed' }] } : { markets: [pMkt(0.60, 0.62)] };
    const r = await FAST.fastCycle(baseDeps({ get, fire: async () => n++ })); assert.strictEqual(n, 0); assert.strictEqual(r.quoted, 0); });
  await T('Polymarket batch leaves a quote null -> that slug is read from /bbo instead', async () => {
    const calls = []; const get = async (w, p) => { calls.push(p); if (w === 'k') return { markets: [kMkt(0.45, 0.57)] }; if (p.startsWith('/v1/markets?slug=')) return { markets: [{ ...pMkt(0.6, 0.62), bestBidQuote: null }] };
      return { marketData: { bestBid: { value: '0.60' }, bestAsk: { value: '0.62' }, state: 'MARKET_STATE_OPEN' } }; };
    const r = await FAST.requote([pairRow()], { get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare }); assert.strictEqual(r.rows.length, 1); assert.ok(calls.some(p => p.endsWith('/bbo'))); });
  await T('fallback: a market whose batch ask is null is skipped (no /bbo call); a null bid with a real ask still falls back', async () => {
    const calls = []; const get = async (w, p, tries) => { calls.push([w, p, tries]); if (w === 'k') return { markets: [kMkt(0.45, 0.57)] }; if (p.startsWith('/v1/markets?slug=')) return { markets: [{ ...pMkt(0.6, 0.62), bestAskQuote: null }] }; throw new Error('should not call ' + p); };
    const r = await FAST.requote([pairRow()], { get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare }); assert.strictEqual(r.rows.length, 0); assert.strictEqual(r.stats.noAskSkipped, 1); assert.strictEqual(r.stats.pFallbacks, 0); assert.ok(!calls.some(c => c[1].endsWith('/bbo'))); });
  await T('fallback: capped per cycle (default 5 per exchange, configurable), ranked order, tries=1 (no retries)', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ ...pairRow(), key: 'k' + i, k: { ...pairRow().k, ticker: TK + i }, pm: { ...pairRow().pm, slug: SLUG + i } }));
    const mk = () => { const calls = []; return { calls, get: async (w, p, tries) => { calls.push([w, p, tries]); if (w === 'k' && p.startsWith('/markets?tickers=')) return { markets: [] }; if (w === 'p' && p.startsWith('/v1/markets?slug=')) return { markets: [] }; if (w === 'k') return { market: { ...kMkt(0.45, 0.57), ticker: p.split('/').pop() } }; return { marketData: { bestBid: { value: '0.6' }, bestAsk: { value: '0.62' }, state: 'MARKET_STATE_OPEN' } }; } }; };
    let m = mk(); let r = await FAST.requote(rows, { get: m.get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare });
    assert.strictEqual(r.stats.pFallbacks, 5); assert.strictEqual(r.stats.kFallbacks, 5); const fb = m.calls.filter(c => /\/bbo$|\/markets\/KX/.test(c[1])); assert.strictEqual(fb.length, 10); assert.ok(fb.every(c => c[2] === 1), 'fallbacks use tries=1');
    assert.deepStrictEqual(m.calls.filter(c => c[1].endsWith('/bbo')).map(c => c[1].split('/')[3]).sort(), Array.from({ length: 5 }, (_, i) => SLUG + i).sort(), 'the 5 best-ranked slugs');
    m = mk(); r = await FAST.requote(rows, { get: m.get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, fallbackMax: 2 }); assert.strictEqual(r.stats.pFallbacks, 2);
    m = mk(); r = await FAST.requote(rows, { get: m.get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, fallbackMax: 0 }); assert.strictEqual(r.stats.pFallbacks + r.stats.kFallbacks, 0); });
  console.log('two lanes: a fast-lane 429 never slows the live lane');
  await T('lane budgets: defaults live k5/p10, fast k2/p5; fast p<=6 and k<=3; live never cut; combined per exchange <=18 (<20) for any config', async () => {
    let R = FAST.laneRates({}); assert.deepStrictEqual([R.live.k, R.live.p, R.fast.k, R.fast.p], [5, 10, 2, 5]);
    for (const C of [{ kalshiRps: 99, pmRps: 99, fastKalshiRps: 99, fastPmRps: 99 }, { kalshiRps: 19, pmRps: 19, fastKalshiRps: 3, fastPmRps: 6 }, { kalshiRps: 'x', pmRps: -1, fastPmRps: 'y' }, { kalshiRps: 5, pmRps: 10, fastPmRps: 6, fastKalshiRps: 3 }]) {
      R = FAST.laneRates(C); assert.ok(R.fast.p <= 6 && R.fast.k <= 3, JSON.stringify(R)); assert.ok(R.live.k + R.fast.k <= 18 && R.live.p + R.fast.p <= 18, JSON.stringify(R)); assert.ok(R.live.k <= 17 && R.live.p <= 17); }
    R = FAST.laneRates({ kalshiRps: 7, pmRps: 12 }); assert.deepStrictEqual([R.live.k, R.live.p], [7, 12]); });
  await T('lane budgets: both lanes at their max, hammered concurrently, merged request times never reach 20 in any 1s window (either exchange)', async () => {
    for (const C of [{ kalshiRps: 99, pmRps: 99, fastKalshiRps: 99, fastPmRps: 99 }, {}]) { const R = FAST.laneRates(C), c = fakeClock();
      for (const w of ['k', 'p']) { const A = FAST.makeLimiter({ rate: R.live[w], now: c.now, sleep: c.sleep }), B = FAST.makeLimiter({ rate: R.fast[w], now: c.now, sleep: c.sleep });
        await Promise.all([...Array.from({ length: 150 }, () => A.take()), ...Array.from({ length: 150 }, () => B.take())]); const peak = FAST.maxPerWindow([...A.log, ...B.log]); assert.ok(peak < 20, w + ' merged peak ' + peak); } } });
  await T('fast-lane 429 pauses only the fast limiter: the live limiter slot is still immediate (fake clock)', async () => {
    const c = fakeClock(), live = { k: FAST.makeLimiter({ rate: 5, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }) }, fast = { k: FAST.makeLimiter({ rate: 2, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 5, now: c.now, sleep: c.sleep }) };
    const gf = FAST.makeGet({ bases: { k: '', p: '' }, limiters: fast, defaultTries: 1, fetchFn: async () => res(429, {}) }); const tries = [];
    for (const w of ['k', 'p']) await assert.rejects(gf(w, '/x'), /429/);
    assert.ok(fast.k.pausedMs() >= 2500 && fast.p.pausedMs() >= 2500); assert.strictEqual(live.k.pausedMs(), 0); assert.strictEqual(live.p.pausedMs(), 0);
    const t = c.now(); for (const w of ['k', 'p']) { const slot = await live[w].take(); assert.ok(slot - t < 5, w + ' live slot delayed ' + (slot - t) + 'ms'); } });
  await T('fast get uses tries=1: one request per call even on 429 (no retries)', async () => {
    let n = 0; const c = fakeClock(), L = { k: FAST.makeLimiter({ rate: 2, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 5, now: c.now, sleep: c.sleep }) };
    await assert.rejects(FAST.makeGet({ bases: { k: '', p: '' }, limiters: L, defaultTries: 1, fetchFn: async () => { n++; return res(429, {}); } })('k', '/x'), /429/); assert.strictEqual(n, 1); });
  await T('fast lane in its own 429 backoff: a batch 429 skips the fallbacks, and the next cycles sit out while paused (no calls queued behind the pause)', async () => {
    const calls = []; const get = async (w, p) => { calls.push(p); throw new Error((w === 'k' ? 'Kalshi' : 'Polymarket') + ' 429 /x'); };
    const r = await FAST.requote([pairRow()], { get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare }); assert.strictEqual(calls.length, 2); assert.strictEqual(r.stats.kFallbacks + r.stats.pFallbacks, 0);
    calls.length = 0; const c = await FAST.fastCycle(baseDeps({ get, paused: w => 1500, fire: async () => { throw new Error('no'); } })); assert.strictEqual(c.paused, true); assert.strictEqual(calls.length, 0); });
  await T('tight list: top 50 by best.profit, futures and long-over games excluded', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ ...pairRow(), key: 'k' + i, best: { profit: i / 1000 } }));
    rows.push({ ...pairRow(), key: 'fut', kind: 'future', best: { profit: 1 } }, { ...pairRow(), key: 'old', start: new Date(Date.now() - 5 * 3600e3).toISOString(), best: { profit: 1 } });
    const L = FAST.tightList(rows, 50); assert.strictEqual(L.length, 50); assert.strictEqual(L[0].key, 'k79'); assert.ok(!L.some(r => r.key === 'fut' || r.key === 'old')); });

  console.log('breaker');
  await T('breaker trips: fires before the trip, none after', async () => {
    let tripped = false, n = 0; const deps = baseDeps({ get: mockGet(), breaker: () => tripped ? 'safety breaker: 1 failed live trade(s) in the last 24h' : null, fire: async () => n++ });
    await FAST.fastCycle(deps); assert.strictEqual(n, 1); tripped = true;
    for (let i = 0; i < 3; i++) { const r = await FAST.fastCycle(deps); assert.match(r.rejected[0].why, /safety breaker/); } assert.strictEqual(n, 1); });
  await T('halted: no fires while Artie is halted', async () => {
    let n = 0; const r = await FAST.fastCycle(baseDeps({ get: mockGet(), halted: () => ({ reason: 'x' }), fire: async () => n++ })); assert.strictEqual(n, 0); assert.strictEqual(r.rejected[0].why, 'halted'); });

  console.log('paper-only flag (arb-bot autoTrade, sandbox config)');
  const spy = () => { const s = { live: 0, paper: 0 }; LIVE.liveTrade = async () => { s.live++; return { status: 'missed', steps: [] }; }; EXEC.paperTrade = async () => { s.paper++; return { label: 'x', contracts: 5, profit: 0.5 }; }; return s; };
  let oppN = 0; const opp = () => { const o = BOT.compare('KXNBAGAME-26NOV29BOSNYK|BOS', 'Boston to win', BOT.kQuote(kMkt(0.45, 0.56)), BOT.pmQuote({ ...pMkt(0.53, 0.55), slug: `nba-bos-ny${++oppN}-2026-11-29` }, false), { game: 'NBA: Boston at New York', league: 'NBA', kind: 'winner', note: '', start: null }); o.k.ticker = TK; assert.ok(o.best.profit > 0.02 && Math.abs(o.gap) <= 0.10); return o; };
  const origLive = LIVE.liveTrade, origPaper = EXEC.paperTrade;
  await T('paper-only (default): mode live + fast lock -> neither liveTrade nor paperTrade (only would-fire)', async () => {
    resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const s = spy();
    await BOT.autoTrade([opp()], null, { fast: true, paperOnly: true }); assert.deepStrictEqual(s, { live: 0, paper: 0 }); });
  await T('paper-only: even if the caller says paperOnly:false, config default (flag unset = on) keeps it paper', async () => {
    resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const s = spy();
    await BOT.autoTrade([opp()], null, { fast: true, paperOnly: false }); assert.deepStrictEqual(s, { live: 0, paper: 0 }); });
  await T('paper-only: config fastPaperOnly:false alone is not enough while the fast cycle passes paperOnly:true', async () => {
    resetData(); setCfg({ fastPaperOnly: false, exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const s = spy();
    await BOT.autoTrade([opp()], null, { fast: true, paperOnly: true }); assert.deepStrictEqual(s, { live: 0, paper: 0 }); });
  await T('paper-only: only both off reach liveTrade; the slow pass (no fast opts) is unchanged', async () => {
    resetData(); setCfg({ fastPaperOnly: false, exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); let s = spy();
    await BOT.autoTrade([opp()], null, { fast: true, paperOnly: false }); assert.deepStrictEqual(s, { live: 1, paper: 0 });
    resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); s = spy(); await BOT.autoTrade([opp()]); assert.deepStrictEqual(s, { live: 1, paper: 0 }); });
  await T('paper-only: end to end through the bot fast cycle with mode live -> no order, no paper fill, recorded as would-fire', async () => {
    resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const s = spy();
    BOT._setPairs([pairRow()]); globalThis.fetch = async u => u.includes('/markets?tickers=') ? res(200, { markets: [kMkt(0.45, 0.57)] }) : u.includes('/v1/markets?slug=') ? res(200, { markets: [pMkt(0.60, 0.62)] }) : res(500, {});
    const r = await BOT.fastCycle(); assert.strictEqual(r.fired.length, 1); assert.deepStrictEqual(s, { live: 0, paper: 0 });
    assert.strictEqual(BOT._state().games.fast.paperOnly, true); assert.ok(BOT._state().games.fast.wouldFire.some(w => w.label === 'Boston to win')); assert.ok(BOT._state().games.opps.some(o => o.fast)); });
  LIVE.liveTrade = origLive; EXEC.paperTrade = origPaper;

  console.log('reviewer adversarial tests (A1, B2, G1, G2)');
  const fresh = () => { CUR = `nba-bos-ny-fresh${++oppN}-2026-11-29`; return CUR; }; let CUR = SLUG;
  const advOpp = () => { const o = BOT.compare('KXNBAGAME-26NOV29BOSNYK|BOS', 'Boston to win', BOT.kQuote(kMkt(0.45, 0.56)), BOT.pmQuote({ ...pMkt(0.53, 0.55), slug: CUR }, false), { game: 'NBA: Boston at New York', league: 'NBA', kind: 'winner', note: '', start: null }); assert.ok(o.best.profit > 0.02); return o; };
  const advWorld = () => { const W = { buys: 0, pmPosts: 0, kPos: 0 };
    globalThis.fetch = async (u, o = {}) => {
      if (u.includes('/orderbook')) return res(200, { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } });
      if (u.includes('/book')) return res(200, { marketData: { bids: [{ px: { value: '0.53' }, qty: '100' }], offers: [{ px: { value: '0.55' }, qty: '100' }] } });
      if (/\/markets\/KX[^/?]+$/.test(u)) return res(200, { market: { exchange_index: 0 } });
      if (u.includes('/portfolio/balance')) return res(200, { balance_breakdown: [{ exchange_index: 0, balance: 100 }] });
      if (u.includes('/portfolio/positions')) return res(200, { market_positions: W.kPos ? [{ ticker: TK, position_fp: String(W.kPos) }] : [] });
      if (u.includes('/portfolio/events/orders')) { const b = JSON.parse(o.body); if (b.reduce_only) { W.kPos -= +b.count; return res(200, { order: { order_id: 'k2', fill_count: b.count, remaining_count: '0', average_fill_price: '0.41' } }); } W.buys++; W.kPos += +b.count; return res(200, { order: { order_id: 'k1', fill_count: b.count, remaining_count: '0' } }); }
      if (u.includes('/markets?tickers=')) return res(200, { markets: [kMkt(0.45, 0.56)] });
      if (u.includes('/v1/markets?slug=')) return res(200, { markets: [{ ...pMkt(0.53, 0.55), slug: decodeURIComponent(u.split('slug=')[1].split('&')[0]) }] });
      throw new Error('unmocked ' + u); };
    ACC._get = async () => ({ balances: [{ buyingPower: { value: '100' } }] }); ACC._post = async p => { if (p === '/v1/orders') { W.pmPosts++; return { id: 'p' + W.pmPosts }; } return {}; };
    ACC.fetchOrder = async id => ({ id, state: 'ORDER_STATE_EXPIRED', cumQuantity: '0', quantity: '6' }); ACC.qtyAvailable = async () => ({ side: 'no', held: 0 }); return W; };
  await T('cooldown unit: same market blocked for 25s (clamped 20-30s), other markets and later cycles fire', async () => {
    assert.strictEqual(FAST.cooldownMs({}), 25000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 5 }), 20000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 99 }), 30000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 22 }), 22000);
    const c = fakeClock(), cd = new Map(); let n = 0; const deps = baseDeps({ now: c.now, cooldown: cd, get: mockGet(), fire: async () => n++ });
    await FAST.fastCycle(deps); c.t += 4000; const r2 = await FAST.fastCycle(deps); assert.strictEqual(n, 1); assert.strictEqual(r2.cooling, 1); c.t += 4000; await FAST.fastCycle(deps); assert.strictEqual(n, 1);
    c.t += 20000; await FAST.fastCycle(deps); assert.strictEqual(n, 2, 'fires again after 25s'); });
  await T('B2 cooldown: after a skipped lock the fast lane does not re-fire the same market every cycle', async () => {
    fresh(); resetData(); setCfg({ fastPaperOnly: false, exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); advWorld();
    let n = 0; LIVE.liveTrade = async () => { n++; return { skipped: 'Polymarket depth 3 < 2x 6 contracts' }; };
    BOT._setPairs([advOpp()]); for (let i = 0; i < 3; i++) await BOT.fastCycle(); LIVE.liveTrade = origLive; assert.strictEqual(n, 1, 'liveTrade re-attempted ' + n + ' times in 3 fast cycles'); });
  await T('A1 starvation: a fast lock (paper-only, live mode) leaves no paper fill and no slugHits, so the later slow LIVE trade on the same market still buys', async () => {
    fresh(); resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const W = advWorld(); EXEC.paperTrade = origPaper; LIVE.liveTrade = origLive;
    await BOT.autoTrade([advOpp()], null, { fast: true, paperOnly: true });
    assert.ok(!fs.existsSync(path.join(TMP, 'data', 'arb-paper.json')) || JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'arb-paper.json'), 'utf8')).length === 0, 'no paper fill recorded'); assert.strictEqual(W.buys, 0);
    await BOT.autoTrade([advOpp()]); assert.strictEqual(W.buys, 1, 'slow pass should place the live Kalshi buy, buys=' + W.buys); });

  console.log('one leg does not fill (existing arb-live.js path, fully mocked)');
  // Kalshi YES 0.45 fills 6; Polymarket NO fill-or-kill expires (twice: price and 1¢ retry); Artie unwinds Kalshi (or halts if it cannot).
  const world = ({ unwindFills }) => {
    const W = { kPos: 0, orders: [], pmPosts: 0 };
    globalThis.fetch = async (u, o = {}) => {
      if (/\/markets\/KX[^/?]+$/.test(u)) return res(200, { market: { exchange_index: 0 } });
      if (u.includes('/portfolio/balance')) return res(200, { balance_breakdown: [{ exchange_index: 0, balance: 100 }] });
      if (u.includes('/portfolio/positions')) return res(200, { market_positions: W.kPos ? [{ ticker: TK, position_fp: String(W.kPos) }] : [] });
      if (u.includes('/portfolio/events/orders')) { const b = JSON.parse(o.body); W.orders.push(b);
        if (b.reduce_only) { const f = unwindFills ? +b.count : 0; W.kPos -= f; return res(200, { order: { order_id: 'k2', fill_count: String(f), remaining_count: String(+b.count - f), average_fill_price: '0.41' } }); }
        W.kPos += +b.count; return res(200, { order: { order_id: 'k1', fill_count: b.count, remaining_count: '0' } }); }
      throw new Error('unmocked ' + u); };
    ACC._get = async () => ({ balances: [{ buyingPower: { value: '100' } }] });
    ACC._post = async p => { if (p === '/v1/orders') { W.pmPosts++; return { id: 'p' + W.pmPosts }; } return {}; };
    ACC.fetchOrder = async id => ({ id, state: 'ORDER_STATE_EXPIRED', cumQuantity: '0', quantity: '6' });
    ACC.qtyAvailable = async () => ({ side: 'no', held: 0 });
    return W;
  };
  const ladderGet = async (w, p) => { if (w === 'k' && p.endsWith('/orderbook')) return { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } };
    if (w === 'p' && p.endsWith('/book')) return { marketData: { bids: [{ px: { value: '0.60' }, qty: '100' }], offers: [{ px: { value: '0.62' }, qty: '100' }] } }; throw new Error('get ' + p); };
  const liveOpp = () => { const o = pairRow(); return Object.assign(BOT.compare(o.key, o.label, BOT.kQuote(kMkt(0.45, 0.57)), BOT.pmQuote(pMkt(0.60, 0.62), false), { game: o.game, league: 'NBA', kind: 'winner', note: '', start: null }), { fast: true }); };
  const X = { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3, minLockCents: 2 };
  await T('Polymarket leg fails after Kalshi fills -> Kalshi unwound (reduce-only IOC sell), no halt', async () => {
    resetData(); setCfg({ fastPaperOnly: false, exec: X }); const W = world({ unwindFills: true });
    const rec = await LIVE.liveTrade(ladderGet, liveOpp(), X, EXEC, async () => {});
    assert.strictEqual(rec.status, 'unwound', rec.steps.join(' | ')); assert.strictEqual(W.pmPosts, 2, 'FOK at price + one 1¢ retry');
    assert.strictEqual(W.orders.length, 2); assert.strictEqual(W.orders[1].reduce_only, true); assert.strictEqual(W.orders[1].time_in_force, 'immediate_or_cancel');
    assert.strictEqual(W.kPos, 0); assert.strictEqual(LIVE.halted(), null); });
  await T('Polymarket leg fails and the Kalshi unwind cannot sell -> UNHEDGED + HALT; breaker then stops every fast fire', async () => {
    resetData(); setCfg({ fastPaperOnly: false, exec: X }); const W = world({ unwindFills: false });
    const halts = []; const rec = await LIVE.liveTrade(ladderGet, liveOpp(), X, EXEC, async m => halts.push(m));
    assert.strictEqual(rec.status, 'UNHEDGED'); assert.ok(LIVE.halted(), 'halt file written'); assert.strictEqual(halts.length, 1); assert.strictEqual(W.kPos, 6);
    assert.match(BOT.breaker(), /safety breaker: 1 failed live trade/);
    let n = 0; const r = await FAST.fastCycle(baseDeps({ get: mockGet(), breaker: BOT.breaker, halted: () => LIVE.halted(), fire: async () => n++ }));
    assert.strictEqual(n, 0); assert.strictEqual(r.rejected[0].why, 'halted'); });
  await T('fast lock in live mode with paper-only on never reaches the Kalshi or Polymarket order endpoints', async () => {
    resetData(); setCfg({ exec: X }); const W = world({ unwindFills: true }); EXEC.paperTrade = async () => ({ label: 'x', contracts: 6, profit: 0.6 });
    await BOT.autoTrade([liveOpp()], null, { fast: true, paperOnly: true }); assert.strictEqual(W.orders.length, 0); assert.strictEqual(W.pmPosts, 0); EXEC.paperTrade = origPaper; });

  console.log('slug cache on disk');
  await T('slug cache: save -> load round trip, expired entries dropped', async () => {
    const f = path.join(TMP, 'data', 'slugs-test.json'), now = Date.now();
    const A = { slugCache: new Map([['EV1', { slug: 's1', t: now }], ['EV2', { slug: null, t: now - 7 * 3600e3 }], ['EV3', { slug: 's3', t: now - 49 * 3600e3 }]]), slugEvents: new Map([['s1', new Map([['EV1', now]])]]), fallback: new Set(['s1', 's3']) };
    assert.strictEqual(FAST.saveSlugCache(f, A, now), 1);
    const B = { slugCache: new Map(), slugEvents: new Map(), fallback: new Set() }; assert.strictEqual(FAST.loadSlugCache(f, B, now), 1);
    assert.deepStrictEqual(B.slugCache.get('EV1'), { slug: 's1', t: now }); assert.ok(!B.slugCache.has('EV2') && !B.slugCache.has('EV3')); assert.ok(B.fallback.has('s1') && !B.fallback.has('s3')); assert.ok(B.slugEvents.get('s1').has('EV1'));
    assert.strictEqual(FAST.loadSlugCache(path.join(TMP, 'nope.json'), B), 0); });
  await T('real bot: fast cycle gets 429 on Kalshi and Polymarket -> only the fast limiters pause; liveTrade through the shared live get still places its Kalshi buy immediately', async () => {
    resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); EXEC.paperTrade = origPaper; LIVE.liveTrade = origLive; const W = advWorld(); const inner = globalThis.fetch; let firstPost = 0;
    globalThis.fetch = async (u, o = {}) => { if (u.includes('/markets?tickers=') || u.includes('/v1/markets?slug=')) return res(429, {}); if (u.includes('/portfolio/events/orders') && !firstPost) firstPost = Date.now(); return inner(u, o); };
    fresh(); BOT._setPairs([advOpp()]); const fr = await BOT.fastCycle(); assert.strictEqual(fr.quoted, 0);
    assert.ok(BOT.LIMF.k.pausedMs() > 2000 && BOT.LIMF.p.pausedMs() > 2000, 'fast limiters paused'); assert.strictEqual(BOT.LIM.k.pausedMs(), 0); assert.strictEqual(BOT.LIM.p.pausedMs(), 0);
    const t0 = Date.now(); const rec = await LIVE.liveTrade(BOT._get, advOpp(), { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3, minLockCents: 2 }, EXEC, async () => {});
    assert.ok(rec && rec.steps.length, 'trade ran'); assert.strictEqual(W.buys, 1); assert.ok(firstPost - t0 < 1000, 'first order POST ' + (firstPost - t0) + 'ms after start while the fast lane was paused for 2.5s'); });
  await T('G1 teamsMatch: Miami (OH) at Ohio must NOT match Miami Hurricanes vs Ohio State', async () => { assert.strictEqual(BOT.teamsMatch('Miami (OH) at Ohio Winner?', 'Miami Hurricanes vs. Ohio State Buckeyes'), false); });
  await T('G2 teamsMatch: Michigan at Michigan State must NOT match Michigan vs Ohio State', async () => { assert.strictEqual(BOT.teamsMatch('Michigan at Michigan State', 'Michigan Wolverines vs. Ohio State Buckeyes'), false); });
  await T('college strict matching: same game in either order, St./State, (W) and apostrophes normalise; look-alike schools never match', async () => {
    const yes = [['UMass vs Bowling Green', 'UMass vs. Bowling Green'], ['Michigan at Michigan State', 'Michigan State vs. Michigan'], ['Miami (OH) at Ohio', 'Miami (OH) vs. Ohio'], ['Kansas vs Oklahoma St.', 'Kansas vs. Oklahoma State'], ['Harvard vs Pittsburgh', 'Harvard (W) vs. Pittsburgh (W)'], ["Columbia vs Hawai'i", 'Columbia (W) vs. Hawaii (W)']];
    const no = [['Michigan at Michigan State', 'Michigan vs. Ohio State'], ['Miami at Ohio State', 'Miami (OH) vs. Ohio State'], ['UMass Lowell vs American', 'UMass vs. American'], ['Princeton vs UNC Wilmington', 'Princeton vs. St. Thomas'], ['Michigan vs Michigan', 'Michigan vs. Michigan State']];
    for (const [a, b] of yes) assert.strictEqual(BOT.teamsMatch(a, b), true, a + ' | ' + b); for (const [a, b] of no) assert.strictEqual(BOT.teamsMatch(a, b), false, a + ' | ' + b); });
  await T('pro leagues keep the old any-word match (strict=false); only the three college leagues are strict', async () => {
    assert.strictEqual(BOT.teamsMatch('Boston at New York', 'Boston Celtics vs. New York Knicks', false), true);
    for (const s of ['KXNCAAFGAME', 'KXNCAAMBGAME', 'KXNCAAWBGAME']) assert.strictEqual(BOT.LEAGUES[s].college, true); assert.ok(!BOT.LEAGUES.KXNBAGAME.college); });
  await T('arb-paper.json: two concurrent paper trades on one lock record it once; atomic write leaves no temp file; a skip does not reserve the lock', async () => {
    resetData(); const lg = async (w, p) => w === 'k' ? { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } } : { marketData: { bids: [{ px: { value: '0.53' }, qty: '100' }], offers: [{ px: { value: '0.55' }, qty: '100' }] } };
    const o = () => { const x = BOT.compare('KXNBAGAME-26NOV29BOSNYK|BOS', 'Boston to win', BOT.kQuote(kMkt(0.45, 0.56)), BOT.pmQuote({ ...pMkt(0.53, 0.55), slug: 'nba-bos-ny-paperrace-2026-11-29' }, false), { game: 'NBA: Boston at New York', league: 'NBA', kind: 'winner', note: '', start: null }); return x; };
    const C = { maxPerSideUsd: 3, minLockCents: 2, dailyCapUsd: 500 };
    const [a, b] = await Promise.all([origPaper(lg, o(), C), origPaper(lg, o(), C)]);
    const log = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'arb-paper.json'), 'utf8')); assert.strictEqual(log.length, 1); assert.strictEqual([a, b].filter(x => x && !x.skipped).length, 1);
    assert.ok(!fs.existsSync(path.join(TMP, 'data', 'arb-paper.json.tmp')));
    const o2 = o(); o2.key += 'z'; const thin = async (w) => w === 'k' ? { orderbook_fp: { no_dollars: [['0.55', '1']], yes_dollars: [] } } : { marketData: { bids: [], offers: [{ px: { value: '0.55' }, qty: '1' }] } };
    assert.ok((await origPaper(thin, o2, C)).skipped); const again = await origPaper(lg, o2, C); assert.ok(again && !again.skipped, 'a skipped attempt must not block the next one'); });
  await T('college leagues present with verified codes, slug guesses off (strict name search)', async () => {
    for (const [s, lg] of [['KXNCAAFGAME', 'cfb'], ['KXNCAAMBGAME', 'cbb'], ['KXNCAAWBGAME', 'wcbb']]) { assert.strictEqual(BOT.LEAGUES[s].lg, lg); assert.strictEqual(BOT.LEAGUES[s].slugGuess, false); } });
  await T('sacred files: caps, 2x depth check, minimums and breaker text unchanged in arb-live.js / arb-exec.js', async () => {
    const live = fs.readFileSync(path.join(__dirname, 'arb-live.js'), 'utf8');
    for (const s of ['if (pDepth < 2 * n)', "(+X.minContracts || 5)", '(+X.minLockUsd || 0.10)', "if (spentToday + kCost + pCost > +X.dailyCapUsd) return { skipped: 'daily cap' };"]) assert.ok(live.includes(s), s);
    assert.ok(fs.readFileSync(path.join(__dirname, 'arb-bot.js'), 'utf8').includes("if (bad.length || lost >= 5)")); });

  console.log('lock -> first order POST through liveTrade (mocked exchange)');
  const LAT = require('./fastlane-latency'); let latZero, latReal;
  await T('lock-to-first-order, zero-latency mocks: the fast loop reaches liveTrade and the first Kalshi order POST (ladders, depth check, caps, cash, preview, account reads all run first)', async () => {
    latZero = await LAT.run({ runs: 2, latency: false }); assert.strictEqual(latZero.ok, 2, JSON.stringify(latZero)); assert.ok(latZero.max < 300, 'max ' + latZero.max + 'ms'); });
  await T('lock-to-first-order, realistic latency mocks (50-90ms per round trip): first order POST well under 1.5s', async () => {
    latReal = await LAT.run({ runs: 2, latency: true }); assert.strictEqual(latReal.ok, 2, JSON.stringify(latReal)); assert.ok(latReal.max < 1500, 'max ' + latReal.max + 'ms'); });

  console.log('reviewer round-2 tests R1-R6 (adv-tests.js)');
  EXEC.paperTrade = origPaper; LIVE.liveTrade = origLive;
  const opp2 = advOpp, world2 = advWorld;
  await T('R1 fast cooldown does not block the slow lane: fast fire (forced paper) then slow live trade on the same market still buys', async () => {
    fresh(); resetData(); setCfg({ exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } }); const W = world2(); BOT._setPairs([opp2()]);
    const r = await BOT.fastCycle(); assert.strictEqual(r.fired.length, 1); assert.strictEqual(W.buys, 0);
    await BOT.autoTrade([opp2()]); assert.strictEqual(W.buys, 1, 'slow live blocked, buys=' + W.buys); });
  await T('R2 cooldown: second fast cycle inside 25s fires nothing, after 25s fires again (fake clock); clamp 20-30s', async () => {
    assert.strictEqual(FAST.cooldownMs({}), 25000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 1 }), 20000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 999 }), 30000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 'x' }), 25000); assert.strictEqual(FAST.cooldownMs({ fastCooldownSec: 0 }), 25000);
    fresh(); let t = 1e12, n = 0; const cool = new Map(); const mk = () => ({ cfg: { minLockCents: 2 }, now: () => t, cooldown: cool, get: async (w) => w === 'k' ? { markets: [kMkt(0.45, 0.56)] } : { markets: [{ ...pMkt(0.53, 0.55), slug: CUR }] }, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, pairs: () => [opp2()], breaker: () => null, halted: () => null, fire: async () => n++ });
    await FAST.fastCycle(mk()); t += 4000; const r2 = await FAST.fastCycle(mk()); assert.strictEqual(n, 1); assert.strictEqual(r2.cooling, 1); t += 22000; await FAST.fastCycle(mk()); assert.strictEqual(n, 2); });
  await T('R3 cooldown does not hide a halt: halted cycle still reports rejected even while cooling', async () => {
    fresh(); let t = 1e12; const cool = new Map([[CUR, t]]); const r = await FAST.fastCycle({ cfg: { minLockCents: 2 }, now: () => t, cooldown: cool, get: async (w) => w === 'k' ? { markets: [kMkt(0.45, 0.56)] } : { markets: [{ ...pMkt(0.53, 0.55), slug: CUR }] }, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, pairs: () => [opp2()], breaker: () => null, halted: () => ({ x: 1 }), fire: async () => { throw new Error('fired'); } });
    assert.strictEqual(r.rejected[0].why, 'halted'); });
  await T('R4 paperTrade: two concurrent calls on one lock -> exactly one paper record; a skip releases the reservation', async () => {
    fresh(); resetData(); setCfg({ exec: { mode: 'paper', dailyCapUsd: 500, maxPerSideUsd: 3 } }); world2(); const X = { mode: 'paper', maxPerSideUsd: 3, dailyCapUsd: 500, minLockCents: 2 }; const o = { ...opp2(), key: 'r4-unique|BOS' }; // unique key: the paper 'recent' map is keyed by o.key and an earlier test in this shared process already holds the default key
    const get = async (w, p) => { if (w === 'k') return { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } }; return { marketData: { bids: [{ px: { value: '0.53' }, qty: '100' }], offers: [{ px: { value: '0.55' }, qty: '100' }] } }; };
    const rs = await Promise.all([EXEC.paperTrade(get, o, X), EXEC.paperTrade(get, o, X)]); assert.strictEqual(rs.filter(Boolean).length, 1); assert.strictEqual(JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'arb-paper.json'), 'utf8')).length, 1);
    const o2 = { ...opp2(), key: 'other|BOS' }; const r1 = await EXEC.paperTrade(get, o2, { ...X, dailyCapUsd: 0.5 }); assert.ok(r1.skipped); const r2 = await EXEC.paperTrade(get, o2, X); assert.ok(r2 && !r2.skipped, 'skip must not reserve'); });
  await T('R5 paperTrade: a throwing fetch releases the reservation (retry works)', async () => {
    fresh(); resetData(); const X = { mode: 'paper', maxPerSideUsd: 3, minLockCents: 2 }; const o = { ...opp2(), key: 'thr|BOS' }; let bad = true;
    const get = async (w) => { if (bad) throw new Error('boom'); if (w === 'k') return { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } }; return { marketData: { bids: [{ px: { value: '0.53' }, qty: '100' }], offers: [{ px: { value: '0.55' }, qty: '100' }] } }; };
    await EXEC.paperTrade(get, o, X).then(() => assert.fail('should throw'), e => assert.match(e.message, /boom/)); bad = false; const r = await EXEC.paperTrade(get, o, X); assert.ok(r && !r.skipped); });
  const M = (a, b) => BOT.teamsMatch(a, b);
  for (const [k, p, want, why] of [
    ['Michigan at Michigan State', 'Michigan Wolverines vs. Ohio State Buckeyes', false, 'shared word'], ['Miami (OH) at Ohio', 'Miami Hurricanes vs. Ohio State Buckeyes', false, 'Miami OH vs Miami'],
    ['Michigan at Michigan State', 'Michigan vs. Michigan State', true, 'same game, order differs'], ['Michigan State at Michigan', 'Michigan vs. Michigan State', true, 'reverse order'],
    ['Texas at Texas A&M', 'Texas vs. Texas A&M', true, 'ampersand'], ['Texas at Texas A&M', 'Texas vs. Texas Tech', false, 'Texas A&M vs Tech'],
    ["St. John's at Villanova", "St. John's vs. Villanova", true, 'saint'], ['Ohio at Ohio St.', 'Ohio vs. Ohio State', true, 'St. = State'], ['Ohio at Kent St.', 'Ohio State vs. Kent State', false, 'Ohio vs Ohio State'],
    ['Duke at Duke', 'Duke vs. Duke', false, 'identical teams'], ['Boise State at Utah State', 'Utah State vs. Boise State', true, 'state words'], ['Boise State at Utah', 'Utah State vs. Boise State', false, 'Utah vs Utah State'],
    ['A vs B vs C', 'A vs. B', false, '3 parts'], ['', '', false, 'empty'], ['UMass at Bowling Green Winner?', 'UMass vs. Bowling Green', true, 'Winner? suffix'], ['Alabama at Auburn Winner?', 'Alabama Crimson Tide vs. Auburn Tigers', false, 'nickname = drop (fail-safe)']])
    await T(`R6 strict college: "${k}" vs "${p}" -> ${want} (${why})`, async () => assert.strictEqual(M(k, p), want));

  console.log('per-lane 429 counter (status only)');
  await T('429 counter: counts every 429 per limiter (retries included); other statuses and a manual backoff do not count; pacing unchanged', async () => {
    const c = fakeClock(), L = { k: FAST.makeLimiter({ rate: 5, now: c.now, sleep: c.sleep }), p: FAST.makeLimiter({ rate: 10, now: c.now, sleep: c.sleep }) }; let n = 0;
    const get = FAST.makeGet({ bases: { k: 'K', p: 'P' }, limiters: L, fetchFn: async () => ++n <= 2 ? res(429, {}) : res(200, {}) });
    await get('k', '/a'); assert.strictEqual(L.k.n429, 2); assert.strictEqual(L.p.n429, 0); L.k.backoff(2500); assert.strictEqual(L.k.n429, 2);
    await get('p', '/b'); assert.strictEqual(L.p.n429, 0); assert.strictEqual(FAST.makeLimiter({ rate: 5 }).n429, 0);
    const g500 = FAST.makeGet({ bases: { k: '', p: '' }, limiters: L, fetchFn: async () => res(500, {}) }); await assert.rejects(g500('p', '/x'), /500/); assert.strictEqual(L.p.n429, 0); });
  await T('429 counter: fast-lane 429s land on the fast counters only, slow/live 429s on the live counters only, per exchange', async () => {
    const b0 = BOT.lane429(); const hits = { live: { k: 0, p: 0 }, fast: { k: 0, p: 0 } };
    globalThis.fetch = async () => res(429, {}); for (const l of [BOT.LIM, BOT.LIMF]) for (const w of ['k', 'p']) l[w].backoff = () => {}; // no real 2.5s pauses
    for (const w of ['k', 'p']) { await assert.rejects(BOT._getFast(w, '/x'), /429/); hits.fast[w]++; }
    await assert.rejects(BOT._get('k', '/x', 2), /429/); hits.live.k += 2; await assert.rejects(BOT._get('p', '/x', 1), /429/); hits.live.p += 1;
    const b1 = BOT.lane429(); for (const lane of ['live', 'fast']) for (const w of ['k', 'p']) assert.strictEqual(b1[lane][w] - b0[lane][w], hits[lane][w], lane + ' ' + w);
    assert.ok(b1.since > 0); globalThis.fetch = async u => { throw new Error('unmocked network call: ' + u); }; });
  await T('429 counter: exposed read-only in the arb status file the API returns (/api/arb spreads it), and /api/arb still reads, never writes', async () => {
    resetData(); BOT._save('games', { updated: Date.now(), opps: [] }); const st = JSON.parse(fs.readFileSync(path.join(TMP, 'data', 'arb-state.json'), 'utf8'));
    for (const lane of ['live', 'fast']) for (const w of ['k', 'p']) assert.strictEqual(typeof st.lane429[lane][w], 'number');
    const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8'), line = srv.split('\n').find(l => l.includes("u.pathname === '/api/arb')")); assert.ok(line.includes('...st')); assert.ok(!/writeFile/.test(line)); });

  globalThis.fetch = realFetch; fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed` + (lat != null ? `  (mocked lock->fire: ${lat}ms)` : '') + (latZero ? `  (lock->first order POST via liveTrade: zero-latency median ${latZero.median}ms, realistic-latency median ${latReal?.median}ms)` : ''));
  process.exit(fail ? 1 : 0);
})();
