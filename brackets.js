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
module.exports = { scan };
