'use strict';
// fastlane-latency.js: lock -> FIRST ORDER POST, end to end through the real code path, fully mocked (no network, no orders, no real account).
//   timer starts: the moment the response that completes a locking quote is delivered to the fast loop (last of the Kalshi + Polymarket batch GETs)
//   timer stops : the moment the mocked Kalshi order endpoint (POST /portfolio/events/orders) receives the first order from arb-live's liveTrade
//   in between  : the fast loop's compare + stale/breaker/cooldown gates, alertLocks -> autoTrade -> liveSafety -> liveTrade: both ladder re-reads
//                 (live limiter), lock re-size, 2x Polymarket depth check, caps, Kalshi shard + cash, Polymarket cash, order preview, both account reads.
// Runs from a temp copy of the code with a throwaway config + key; arb.fastPaperOnly=false ONLY inside that sandbox so the real liveTrade runs against the mock.
// Usage: node fastlane-latency.js [runs=5]      (exported run({ runs, latency }) is used by fastlane-tests.js)
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const hr = () => Number(process.hrtime.bigint()) / 1e6;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PROFILE = { kPublicGet: 60, kSignedGet: 80, pPublicGet: 50, pAccountGet: 70, pPost: 90 }; // ms, a plausible round trip for each endpoint class

async function run({ runs = 5, latency = true, verbose = false } = {}) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fastlat-'));
  for (const f of fs.readdirSync(__dirname)) if (f.endsWith('.js')) fs.copyFileSync(path.join(__dirname, f), path.join(TMP, f));
  fs.mkdirSync(path.join(TMP, 'data'));
  fs.writeFileSync(path.join(TMP, 'kalshi.pem'), crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ arb: { kalshiKeyId: 'TEST-ONLY', notify: false, fastPaperOnly: false, exec: { mode: 'live', dailyCapUsd: 20, maxPerSideUsd: 3 } } }));
  const realFetch = globalThis.fetch;
  const BOT = require(path.join(TMP, 'arb-bot.js')), LIVE = require(path.join(TMP, 'arb-live.js')), ACC = require(path.join(TMP, 'account.js'));
  const L = latency ? PROFILE : { kPublicGet: 0, kSignedGet: 0, pPublicGet: 0, pAccountGet: 0, pPost: 0 };
  const TK = 'KXNBAGAME-26NOV29BOSNYK-BOS', out = [];
  const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });
  const kMkt = { ticker: TK, status: 'active', yes_ask_dollars: '0.45', yes_bid_dollars: '0.44', no_ask_dollars: '0.56', no_bid_dollars: '0.55', title: 'Boston' };
  const pMkt = slug => ({ slug, active: true, closed: false, bestBidQuote: { value: '0.53' }, bestAskQuote: { value: '0.55' }, question: 'Boston vs. New York' });
  for (let i = 0; i < runs; i++) {
    const slug = `nba-bos-ny-lat${i}-2026-11-29`, W = { kPos: 0, pHeld: 0, tRecv: 0, tFirst: 0, trace: [], quoteResp: 0 };
    const mark = what => { if (W.tRecv) W.trace.push([+(hr() - W.tRecv).toFixed(1), what]); };
    globalThis.fetch = async (u, o = {}) => {
      const ms = (() => { if (u.includes('/portfolio/events/orders')) return 0; if (/kalshi/.test(u)) return u.includes('/portfolio/') ? L.kSignedGet : L.kPublicGet; return L.pPublicGet; })();
      if (u.includes('/portfolio/events/orders')) { if (!W.tFirst) { W.tFirst = hr(); mark('FIRST ORDER POST (Kalshi buy)'); } const b = JSON.parse(o.body); await sleep(L.kSignedGet);
        if (b.reduce_only) { W.kPos -= +b.count; return res(200, { order: { order_id: 'k2', fill_count: b.count, remaining_count: '0', average_fill_price: '0.41' } }); } W.kPos += +b.count; return res(200, { order: { order_id: 'k1', fill_count: b.count, remaining_count: '0' } }); }
      await sleep(ms);
      if (u.includes('/markets?tickers=')) { if (++W.quoteResp === 2) { W.tRecv = hr(); } return res(200, { markets: [kMkt] }); }       // fast-loop quote responses (batch)
      if (u.includes('/v1/markets?slug=')) { if (++W.quoteResp === 2) { W.tRecv = hr(); } return res(200, { markets: [pMkt(slug)] }); }
      mark(u.replace(/^https?:\/\/[^/]+/, '').split('?')[0]);
      if (u.includes('/orderbook')) return res(200, { orderbook_fp: { no_dollars: [['0.55', '100']], yes_dollars: [['0.44', '100']] } });
      if (u.includes('/book')) return res(200, { marketData: { bids: [{ px: { value: '0.53' }, qty: '100' }], offers: [{ px: { value: '0.55' }, qty: '100' }] } });
      if (/\/markets\/KX[^/?]+$/.test(u)) return res(200, { market: { exchange_index: 0 } });
      if (u.includes('/portfolio/balance')) return res(200, { balance_breakdown: [{ exchange_index: 0, balance: 100 }] });
      if (u.includes('/portfolio/positions')) return res(200, { market_positions: W.kPos ? [{ ticker: TK, position_fp: String(W.kPos) }] : [] });
      return res(200, {});
    };
    ACC._get = async p => { await sleep(L.pAccountGet); mark('PM GET ' + p); return { balances: [{ buyingPower: { value: '100' } }] }; };
    ACC._post = async p => { await sleep(L.pPost); mark('PM POST ' + p); if (p === '/v1/orders') { W.pHeld = 6; return { id: 'p1' }; } return {}; };
    ACC.fetchOrder = async id => ({ id, state: 'ORDER_STATE_FILLED', cumQuantity: '6', quantity: '6' });
    ACC.qtyAvailable = async () => { await sleep(L.pAccountGet); mark('PM positions'); return { side: 'no', held: W.pHeld }; };
    const row = BOT.compare(`KXNBAGAME-26NOV29BOSNYK|BOS|${i}`, 'Boston to win', BOT.kQuote({ ...kMkt, yes_ask_dollars: '0.50', no_ask_dollars: '0.52', yes_bid_dollars: '0.48', no_bid_dollars: '0.50' }), BOT.pmQuote({ ...pMkt(slug), bestBidQuote: { value: '0.48' }, bestAskQuote: { value: '0.50' } }, false), { game: 'NBA: Boston at New York', league: 'NBA', kind: 'winner', note: '', start: null });
    BOT._setPairs([row]);
    const r = await BOT.fastCycle();
    if (!r.fired.length || !W.tFirst) { out.push({ error: 'no order reached the mocked endpoint', fast: r }); continue; }
    out.push({ ms: +(W.tFirst - W.tRecv).toFixed(1), trace: W.trace, liveBuys: W.kPos });
    if (verbose && i === 0) console.log(W.trace.map(([t, w]) => `    +${String(t).padStart(6)}ms  ${w}`).join('\n'));
  }
  globalThis.fetch = realFetch; fs.rmSync(TMP, { recursive: true, force: true });
  const ok = out.filter(x => x.ms != null).map(x => x.ms).sort((a, b) => a - b);
  return { latency, runs, ok: ok.length, median: ok[Math.floor(ok.length / 2)], max: ok[ok.length - 1], min: ok[0], all: ok, errors: out.filter(x => x.error).length };
}
if (require.main === module) (async () => {
  const n = +process.argv[2] || 5;
  for (const latency of [false, true]) { const r = await run({ runs: n, latency, verbose: latency });
    console.log(`lock -> FIRST order POST through liveTrade, ${latency ? 'realistic latency (Kalshi public GET 60ms, signed GET 80ms, Polymarket GET 50ms, account GET 70ms, preview POST 90ms)' : 'zero-latency mocks'}: ${r.ok}/${n} runs, median ${r.median}ms, min ${r.min}ms, max ${r.max}ms`); }
  process.exit(0);
})();
module.exports = { run, PROFILE };
