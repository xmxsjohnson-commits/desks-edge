'use strict';
// college-backtest.js: replay the college shadow rules over a LOGGED quote file (read-only) and grade with Kalshi's public market results.
// Usage: node college-backtest.js /path/to/arb-log.json     (reads the log; the only network use is public GET /markets/{ticker}; writes nothing)
// Uses college.js unchanged (record = first sighting per game, replaced only by a higher-scoring side), so it is the same rule the shadow list runs.
const fs = require('fs'), C = require('./college');
(async () => {
  const log = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).filter(r => C.isCollege(r) && r.t).sort((a, b) => a.t - b.t);
  const list = [];
  for (const r of log) C.record(list, C.candidates([r]), r.t);
  const K = 'https://api.elections.kalshi.com/trade-api/v2', cache = {};
  for (const p of list) {
    if (!(cache[p.ticker])) { try { const r = await fetch(K + '/markets/' + encodeURIComponent(p.ticker)); cache[p.ticker] = r.ok ? await r.json() : { status: 'http' + r.status }; } catch (e) { cache[p.ticker] = { status: 'err' }; } await new Promise(r => setTimeout(r, 250)); }
    const g = C.gradeOne(p, cache[p.ticker]); if (g) Object.assign(p, g);
  }
  const picks = list.filter(p => p.v2pick), s = C.summary(list);
  console.log(JSON.stringify({ logRows: log.length, games: new Set(log.map(r => r.game + r.start)).size, recorded: list.length, v2picks: picks.length, v2picksGraded: picks.filter(p => p.result).length, all: s, v2picksOnly: C.summary(picks) }, null, 1));
})();
