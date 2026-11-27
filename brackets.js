'use strict';
// brackets.js: one-exchange locks on Kalshi events whose outcomes are mutually exclusive (at most one can be YES):
// temperature brackets, "who wins" lists, range markets. No second exchange, so no rule-mismatch risk between sites.
//   • ALL-NO lock: buy NO on every outcome. At most one outcome is YES, so at least (k − 1) NOs pay $1.
//     It's a lock when the k NO prices + fees cost less than k − 1. Needs only "mutually exclusive" (Kalshi's own flag).
//   • ALL-YES lock: buy YES on every outcome. Exactly one pays $1, but ONLY if the list covers every possible result.
//     Kalshi doesn't promise that, so these are flagged "check: does the list cover everything?" and never auto-traded.
// Scan only (alerts on the Artie tab). Places no orders.
const kFeeOrder = (n, p) => Math.ceil(0.07 * n * p * (1 - p) * 100 - 1e-9) / 100; // Kalshi rounds each order's fee up to the cent
const px = v => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 && n < 1 ? n : null; };

async function scan(get, { maxPages = 100, minProfitPerSet = 0.02 } = {}) {
  const out = [], t0 = Date.now(); let cursor = '', pages = 0, events = 0, me = 0;
  do {
    const r = await get('k', `/events?status=open&with_nested_markets=true&limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
    pages++; cursor = r.cursor || '';
    for (const ev of r.events || []) {
      events++;
      if (!ev.mutually_exclusive) continue;
      const ms = (ev.markets || []).filter(m => m.status === 'active' || m.status === 'open');
      if (ms.length < 2) continue; me++;
      const legs = ms.map(m => ({ ticker: m.ticker, title: m.yes_sub_title || m.subtitle || m.title, yesAsk: px(m.yes_ask_dollars), noAsk: px(m.yes_bid_dollars) != null ? +(1 - px(m.yes_bid_dollars)).toFixed(4) : px(m.no_ask_dollars) }));
      const k = legs.length;
      // ALL-NO: one set = one NO on every outcome; pays at least k − 1
      if (legs.every(l => l.noAsk != null)) {
        const cost = legs.reduce((s, l) => s + l.noAsk + kFeeOrder(1, l.noAsk), 0), pay = k - 1, profit = pay - cost;
        if (profit >= minProfitPerSet) out.push({ kind: 'all-no', event: ev.event_ticker, title: ev.title, category: ev.category || '', k, cost: +cost.toFixed(3), pays: pay, profit: +profit.toFixed(3), roi: +(profit / cost * 100).toFixed(1), sure: true, legs: legs.map(l => ({ ticker: l.ticker, title: l.title, price: l.noAsk })) });
      }
      // ALL-YES: one set = one YES on every outcome; pays exactly 1 only if the list is complete
      if (legs.every(l => l.yesAsk != null)) {
        const cost = legs.reduce((s, l) => s + l.yesAsk + kFeeOrder(1, l.yesAsk), 0), profit = 1 - cost;
        if (profit >= minProfitPerSet) out.push({ kind: 'all-yes', event: ev.event_ticker, title: ev.title, category: ev.category || '', k, cost: +cost.toFixed(3), pays: 1, profit: +profit.toFixed(3), roi: +(profit / cost * 100).toFixed(1), sure: false,
          note: 'Only a lock if these outcomes cover every possible result. Check the rules before buying.', legs: legs.map(l => ({ ticker: l.ticker, title: l.title, price: l.yesAsk })) });
      }
    }
  } while (cursor && pages < maxPages);
  out.sort((a, b) => (b.sure - a.sure) || b.roi - a.roi);
  return { t: Date.now(), secs: Math.round((Date.now() - t0) / 1000), pages, events, mutuallyExclusive: me, found: out.length, list: out.slice(0, 40) };
}

// ---------- Polymarket US crypto/commodity price ranges ----------
// Polymarket US has no "mutually exclusive" flag, but RANGE markets carry their exact bounds (assetPriceTerms.rangeLower/rangeUpper).
// We group one asset's buckets by settlement instant and PROVE the ladder is complete: one open-bottom tail, one open-top tail,
// and every bucket's top equals the next bucket's bottom (no gaps, no overlaps). Only proven ladders are priced.
// Still flagged "check", never auto-traded: Polymarket US doesn't document whether a price exactly on an edge counts low or high.
const amt = a => { const v = a && a.value != null ? parseFloat(a.value) : NaN; return Number.isFinite(v) ? v : null; };
const pmFee = (c, p) => c * p * (1 - p);
async function scanPmRanges(get, { minProfitPerSet = 0.02, maxOffset = 400000 } = {}) {
  const t0 = Date.now(), groups = new Map(), samples = [], seen = new Set(); let markets = 0, ranges = 0;
  for (let off = 0; off < maxOffset; off += 500) {
    const r = await get('p', `/v1/markets?limit=500&offset=${off}&active=true&closed=false`); const ms = (r?.markets || []).filter(m => m.slug && !seen.has(m.slug)); ms.forEach(m => seen.add(m.slug)); if (!ms.length) break;
    for (const m of ms) { markets++; const a = m.assetPriceTerms; if (!a || !/RANGE/.test(String(a.marketType || '')) || m.hidden || m.closed) continue; ranges++;
      const key = `${a.asset?.symbol || '?'}|${a.windowEnd || m.endDate || ''}|${a.contractMonth || ''}`;
      if (!groups.has(key)) groups.set(key, { asset: a.asset?.symbol || '?', name: a.assetName || (a.asset?.symbol || '').toUpperCase(), windowEnd: a.windowEnd || m.endDate || null, legs: [] });
      groups.get(key).legs.push({ slug: m.slug, title: m.title || m.question || m.slug, lo: amt(a.rangeLower), hi: amt(a.rangeUpper), kind: String(a.rangeKind || ''),
        yesAsk: (v => v > 0 && v < 1 ? v : null)(parseFloat(m.bestAskQuote?.value ?? m.bestAskQuote)), yesBid: (v => v > 0 && v < 1 ? v : null)(parseFloat(m.bestBidQuote?.value ?? m.bestBidQuote)),
        fee: Math.max(0.07, parseFloat(m.feeCoefficient) || 0), dec: Number.isInteger(a.priceDecimals) ? a.priceDecimals : null }); }
      }
  const out = []; let complete = 0;
  for (const g of groups.values()) {
    const L = g.legs, low = L.filter(l => l.lo == null), high = L.filter(l => l.hi == null);
    if (L.length < 2 || low.length !== 1 || high.length !== 1 || L.some(l => l.lo == null && l.hi == null)) continue;
    const mid = L.filter(l => l.lo != null && l.hi != null).sort((a, b) => a.lo - b.lo), chain = [low[0], ...mid, high[0]];
    const dec = chain[0].dec, tick = dec != null ? Math.pow(10, -dec) : null; let ok = tick != null && chain.every(l => l.dec === dec), exact = ok;
    for (let i = 1; ok && i < chain.length; i++) { const d = chain[i].lo - chain[i - 1].hi; if (Math.abs(d - tick) < tick / 10) continue; if (Math.abs(d) < tick / 10) { exact = false; continue; } ok = false; }
    if (!ok) continue; complete++;
    const k = chain.length, sure = exact, note = exact ? `Proven: buckets are written to the ${tick < 1 ? tick.toFixed(dec) : tick} and each starts one tick above the last, so every settlement price lands in exactly one bucket.` : 'Buckets touch at their edges and Polymarket US doesn\'t say which side an exact-edge price counts for. Check before trusting.';
    if (chain.every(l => l.yesAsk != null)) { const cost = chain.reduce((s, l) => s + l.yesAsk + pmFee(l.fee, l.yesAsk), 0), profit = 1 - cost; g.allYes = +profit.toFixed(3);
      if (profit >= minProfitPerSet) out.push({ exchange: 'Polymarket', kind: 'all-yes', event: g.asset + ' ' + (g.windowEnd || ''), title: `${g.name} price range · settles ${g.windowEnd ? new Date(g.windowEnd).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT' : '?'}`,
        k, cost: +cost.toFixed(3), pays: 1, profit: +profit.toFixed(3), roi: +(profit / cost * 100).toFixed(1), sure, note, legs: chain.map(l => ({ ticker: l.slug, title: l.title, price: l.yesAsk })) }); }
    if (chain.every(l => l.yesBid != null)) { const no = chain.map(l => +(1 - l.yesBid).toFixed(4)), cost = no.reduce((s, p, i) => s + p + pmFee(chain[i].fee, p), 0), profit = (k - 1) - cost; g.allNo = +profit.toFixed(3);
      if (profit >= minProfitPerSet) out.push({ exchange: 'Polymarket', kind: 'all-no', event: g.asset + ' ' + (g.windowEnd || ''), title: `${g.name} price range · settles ${g.windowEnd ? new Date(g.windowEnd).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT' : '?'}`,
        k, cost: +cost.toFixed(3), pays: k - 1, profit: +profit.toFixed(3), roi: +(profit / cost * 100).toFixed(1), sure, note, legs: chain.map((l, i) => ({ ticker: l.slug, title: l.title, price: no[i] })) }); }
  }
  out.sort((a, b) => b.roi - a.roi);
  return { t: Date.now(), secs: Math.round((Date.now() - t0) / 1000), markets, rangeMarkets: ranges, ladderList: [...groups.values()].map(g => ({ asset: g.asset, windowEnd: g.windowEnd, n: g.legs.length, allYes: g.allYes ?? null, allNo: g.allNo ?? null })), ladders: groups.size, complete, found: out.length, list: out.slice(0, 20) };
}
module.exports = { scan, scanPmRanges };
