'use strict';
// tradetest.js: "hold to the end" vs "sell at a gain", on every logged NFL pick the board has a price history for.
// Prices: the board's recorded mid prices. Selling assumes the bid = mid − 1¢ (spread). Polymarket fee 0.07·p·(1−p) on the buy AND the sell.
// Run: node tradetest.js   (reads data/full-picks.json + data/<gameId>.json; writes data/tradetest.json)
const fs = require('fs'), path = require('path');
const D = path.join(__dirname, 'data');
const S2 = require('./score2');
const fee = p => 0.07 * p * (1 - p);
const picks = JSON.parse(fs.readFileSync(path.join(D, 'full-picks.json'), 'utf8'))
  .filter(p => (p.sport ? p.sport === 'nfl' : !/nba/.test(p.slug || '')) && (p.result === 'win' || p.result === 'loss') && p.entry > 0 && p.entry < 1 && p.t);
try { S2.refit(picks); } catch {}
const byGame = {}; for (const p of picks) (byGame[p.gid] ||= []).push(p);

const STRATS = {
  hold: null,
  'sell +10¢': { add: 0.10 }, 'sell +15¢': { add: 0.15 }, 'sell +20¢': { add: 0.20 }, 'sell at 2×': { mult: 2 },
  'free roll + trail': { roll: true },
};
const res = []; let gamesUsed = 0, noPath = 0, realBids = 0;
for (const [gid, ps] of Object.entries(byGame)) {
  const f = path.join(D, gid + '.json'); if (!fs.existsSync(f)) { noPath += ps.length; continue; }
  let tr; try { tr = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { noPath += ps.length; continue; }
  gamesUsed++;
  const odds = (tr.odds || []).filter(o => o && o.p).sort((a, b) => a.t - b.t);
  for (const p of ps) {
    const path_ = []; for (const o of odds) { if (o.t <= p.t) continue; const m = o.p[p.slug]; if (m == null) continue; const yb = o.p[p.slug + '|b'], ya = o.p[p.slug + '|a'];
      // real bid when recorded (held side: YES bid, or 1 − YES ask for NO); else mid − 1¢; skip wide-spread mids (>10¢) that aren't real prices
      if (yb != null && ya != null) { if (ya - yb > 0.10) continue; path_.push(p.side === 'yes' ? +yb : 1 - +ya); realBids++; continue; }
      const held = p.side === 'yes' ? +m : 1 - +m; path_.push(Math.max(0.01, Math.min(0.99, held - 0.01))); }
    if (!path_.length) { noPath++; continue; }
    const e = +p.entry, buy = e + fee(e);
    const holdUsd = p.result === 'win' ? 1 - buy : -buy; // per contract
    const out = { slug: p.slug, gid, live: !!p.live, score: p.score, s2: S2.score({ ...p, cost: p.entry }).s2, entry: e, result: p.result, peak: Math.max(...path_) };
    for (const [name, S] of Object.entries(STRATS)) {
      let usd = holdUsd;
      if (S && !S.roll) { const tgt = S.mult ? e * S.mult : e + S.add; const K = +process.env.PERSIST || 1; let hit = null; for (let j = 0; j + K - 1 < path_.length; j++) { if (path_.slice(j, j + K).every(b => b >= tgt)) { hit = Math.min(...path_.slice(j, j + K)); break; } } if (hit != null) usd = hit - fee(hit) - buy; }
      if (S && S.roll) { // sell half at 2× entry, then the rest if it falls 25% from its peak (and is still above entry), else hold the rest
        const i = path_.findIndex(b => b - fee(b) >= 2 * e);
        if (i >= 0) { const first = path_[i]; let peak = first, rest = null;
          for (const b of path_.slice(i + 1)) { peak = Math.max(peak, b); if (b <= 0.75 * peak && b - fee(b) > e) { rest = b; break; } }
          const restUsd = rest != null ? rest - fee(rest) - buy : holdUsd;
          usd = 0.5 * (first - fee(first) - buy) + 0.5 * restUsd; }
      }
      out[name] = +(usd / e).toFixed(4); // per $1 staked
    }
    res.push(out);
  }
}
const summarize = xs => Object.fromEntries(Object.keys(STRATS).map(k => [k, xs.length ? +(xs.reduce((s, x) => s + x[k], 0) / xs.length * 100).toFixed(1) : null]));
const groups = { 'All picks': res, 'Old score 85+': res.filter(r => r.score >= 85), 'Score v2 40+': res.filter(r => r.s2 >= 40), 'Live': res.filter(r => r.live), 'Pre-game': res.filter(r => !r.live),
  'Losers only': res.filter(r => r.result === 'loss') };
const out = { t: Date.now(), picks: picks.length, tested: res.length, gamesUsed, noPath, realBidPoints: realBids, groups: Object.fromEntries(Object.entries(groups).map(([k, xs]) => [k, { n: xs.length, ...summarize(xs) }])),
  losersThatDoubled: res.filter(r => r.result === 'loss' && r.peak >= 2 * r.entry).length, losers: res.filter(r => r.result === 'loss').length };
fs.writeFileSync(path.join(D, 'tradetest.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
