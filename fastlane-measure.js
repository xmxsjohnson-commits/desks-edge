'use strict';
// fastlane-measure.js: READ-ONLY timing run for the fast lane. Public GETs only; places no orders and sends no alerts.
// Runs from a temp copy of the code with exec mode 'off' (autoTrade returns at once) and the fire hook stubbed.
// Measures: one slow discovery pass, then N fast-lane re-quotes of the tight list, and lock->fire on a replayed lock quote.
// Run: node fastlane-measure.js [fastCycles=5]
const fs = require('fs'), os = require('os'), path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fastmeasure-'));
for (const f of fs.readdirSync(__dirname)) if (f.endsWith('.js')) fs.copyFileSync(path.join(__dirname, f), path.join(TMP, f));
fs.mkdirSync(path.join(TMP, 'data'));
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ arb: { notify: false, futures: false, brackets: false, exec: { mode: 'off' } } }));
// count every response status per exchange (429s especially); read-only GETs only
const CNT = { k: { n: 0, r429: 0 }, p: { n: 0, r429: 0 } }, _fetch = globalThis.fetch;
globalThis.fetch = async (u, o) => { const w = String(u).includes('kalshi') ? 'k' : 'p', r = await _fetch(u, o); CNT[w].n++; if (r.status === 429) CNT[w].r429++; return r; };
const BOT = require(path.join(TMP, 'arb-bot.js')), FAST = require(path.join(TMP, 'arb-fast.js'));
const N = +process.argv[2] || 5;
(async () => {
  let t = Date.now(); await BOT.cycle(); const slow = Date.now() - t, st = BOT._state().games;
  console.log(`slow pass: ${(slow / 1000).toFixed(1)}s, ${st.games} games, ${st.compared} pairs, leagues ${JSON.stringify(st.leagues)}`);
  const times = [];
  for (let i = 0; i < N; i++) { t = Date.now(); const r = await BOT.fastCycle(); times.push(Date.now() - t);
    console.log(`fast re-quote ${i + 1}: ${times[i]}ms for ${r.list} pairs (${r.quoted} quoted, Kalshi ${r.stats?.kReqs} req, Polymarket ${r.stats?.pReqs} req), ${r.locks} locks`); await new Promise(r => setTimeout(r, 1000)); }
  // lock->fire: replay the best live pair with a quote forced into a lock, time from quote receipt to fire() call (hrtime)
  const pairs = FAST.tightList(BOT._state().games.opps?.length ? BOT._state().games.opps : [], 1);
  const lat = []; for (let i = 0; i < 20; i++) { let recv = 0, firedAt = 0;
    const get = async w => { const m = w === 'k' ? { markets: [{ ticker: 'KXNBAGAME-26NOV29BOSNYK-BOS', status: 'active', yes_ask_dollars: '0.45', yes_bid_dollars: '0.44', no_ask_dollars: '0.56', no_bid_dollars: '0.55' }] } : { markets: [{ slug: 'nba-bos-ny-2026-11-29', bestBidQuote: { value: '0.53' }, bestAskQuote: { value: '0.55' } }] }; recv = Math.max(recv, Number(process.hrtime.bigint()) / 1e6); return m; };
    const row = BOT.compare('KXNBAGAME-26NOV29BOSNYK|BOS', 'Boston to win', BOT.kQuote({ ticker: 'KXNBAGAME-26NOV29BOSNYK-BOS', yes_ask_dollars: '0.5', yes_bid_dollars: '0.49', no_ask_dollars: '0.51', no_bid_dollars: '0.5' }), BOT.pmQuote({ slug: 'nba-bos-ny-2026-11-29', bestBidQuote: { value: '0.48' }, bestAskQuote: { value: '0.5' } }), { game: 'x', league: 'NBA', kind: 'winner', note: '', start: null });
    await FAST.fastCycle({ cfg: { minLockCents: 2 }, get, kQuote: BOT.kQuote, pmQuote: BOT.pmQuote, compare: BOT.compare, pairs: () => [row, ...pairs], breaker: () => null, halted: () => null, fire: async () => { firedAt = Number(process.hrtime.bigint()) / 1e6; } });
    if (firedAt) lat.push(firedAt - recv); }
  lat.sort((a, b) => a - b);
  console.log(`fast re-quote: median ${times.sort((a, b) => a - b)[Math.floor(times.length / 2)]}ms, max ${Math.max(...times)}ms`);
  console.log(`lock->fire (quote received -> execution call), ${lat.length} replays: median ${lat[Math.floor(lat.length / 2)].toFixed(3)}ms, max ${lat[lat.length - 1].toFixed(3)}ms`);
  console.log(`limiter peaks (req in any 1s): Kalshi ${FAST.maxPerWindow(BOT.LIM.k.log)}, Polymarket ${FAST.maxPerWindow(BOT.LIM.p.log)}`);
  console.log(`requests / 429s: Kalshi ${CNT.k.n} / ${CNT.k.r429}, Polymarket ${CNT.p.n} / ${CNT.p.r429}; unmatched in slow pass: ${(st.unmatched || []).length}`);
  fs.rmSync(TMP, { recursive: true, force: true }); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
