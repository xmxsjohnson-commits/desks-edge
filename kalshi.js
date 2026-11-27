'use strict';
// kalshi.js: read-only Kalshi public market data (no key needed). The arb scanner itself lives in arb-bot.js.
const K = 'https://api.elections.kalshi.com/trade-api/v2';
async function kget(p) {
  const r = await fetch(K + p, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Kalshi ${r.status} ${p.split('?')[0]}`);
  return r.json();
}
module.exports = { kget };
