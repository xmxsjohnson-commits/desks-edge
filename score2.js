'use strict';
// score2.js: "Score v2", a shadow score that runs next to the old one and changes no bets.
// Built from the honest (Polymarket-resolution) grades:
//  1. Calibrated chance: the model has been ~11 pts too confident, so its chance is mapped to what actually hit
//     (straight line fitted on OLDER graded picks; refit automatically as more picks are graded).
//  2. Score = calibrated edge only (calibrated chance − price − fee). No long-shot bonus.
//  3. Prices under 30¢ and stats that have lost money (pass yds, rush yds, completions, TDs) score 0.
// backtest() fits on the older half of the log and grades the newer half, so the comparison isn't graded on its own homework.
const OFF_STATS = new Set(['passYds', 'rushYds', 'cmp', 'td']);
const MIN_PRICE = 0.30, FULL_EDGE = 0.15; // an edge of 15¢ per contract after calibration and fee = score 100
let FIT = { a: -0.11, b: 1, n: 0, src: 'default (−11 pts)' };

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
function fitLine(picks) {
  const xs = picks.filter(p => p.pWin != null && (p.result === 'win' || p.result === 'loss'));
  if (xs.length < 80) return null;
  const n = xs.length, mx = xs.reduce((s, p) => s + p.pWin, 0) / n, my = xs.reduce((s, p) => s + (p.result === 'win' ? 1 : 0), 0) / n;
  let sxy = 0, sxx = 0; for (const p of xs) { sxy += (p.pWin - mx) * ((p.result === 'win' ? 1 : 0) - my); sxx += (p.pWin - mx) ** 2; }
  const b = clamp(sxx ? sxy / sxx : 1, 0.3, 1.2), a = my - b * mx;
  return { a: +a.toFixed(4), b: +b.toFixed(4), n };
}
const cal = (pw, F = FIT) => clamp(F.a + F.b * pw, 0.01, 0.99);
const feeOf = (p, kalshi) => (kalshi ? 0.07 : 0.07) * p * (1 - p);
function score(play, F = FIT) {
  const price = +(play.cost ?? play.entry), pw = +play.pWin;
  if (!(price > 0 && price < 1) || !(pw > 0)) return { s2: null };
  const pc = cal(pw, F), edge = pc - price - feeOf(price, play.market === 'kalshi');
  if (OFF_STATS.has(play.stat)) return { s2: 0, s2why: 'stat switched off (has lost money)', pCal: +pc.toFixed(3), edge2: +edge.toFixed(3) };
  if (price < MIN_PRICE) return { s2: 0, s2why: 'under 30¢ (long shots have lost money)', pCal: +pc.toFixed(3), edge2: +edge.toFixed(3) };
  return { s2: edge <= 0 ? 0 : Math.round(clamp(edge / FULL_EDGE, 0, 1) * 100), s2why: edge <= 0 ? 'no edge after correcting the model' : '', pCal: +pc.toFixed(3), edge2: +edge.toFixed(3) };
}
function refit(picks) { const f = fitLine(picks); if (f) FIT = { ...f, src: `fitted on ${f.n} graded picks` }; return FIT; }

const band1 = s => s >= 95 ? '95+' : s >= 90 ? '90–94' : s >= 85 ? '85–89' : s >= 80 ? '80–84' : s >= 75 ? '75–79' : s >= 65 ? '65–74' : 'under 65';
const band2 = s => s == null ? 'n/a' : s >= 70 ? '70+' : s >= 40 ? '40–69' : s >= 1 ? '1–39' : '0 (skip)';
function roiTable(rows, key) {
  const m = {}; for (const r of rows) { const k = key(r); const a = m[k] || (m[k] = { n: 0, w: 0, pl: 0 }); a.n++; if (r.result === 'win') a.w++; a.pl += +r.profit || 0; }
  return Object.entries(m).map(([k, a]) => ({ band: k, n: a.n, w: a.w, l: a.n - a.w, hit: Math.round(a.w / a.n * 100), roi: Math.round(a.pl / a.n * 100) }));
}
// fit on the older half, test on the newer half
function backtest(picks) {
  const g = picks.filter(p => (p.result === 'win' || p.result === 'loss') && p.pWin != null && p.entry != null).sort((a, b) => a.t - b.t);
  if (g.length < 100) return { ready: false, graded: g.length };
  const cut = Math.floor(g.length / 2), train = g.slice(0, cut), test = g.slice(cut), F = fitLine(train) || FIT;
  const rows = test.map(p => ({ ...p, ...score({ ...p, cost: p.entry }, F) }));
  const order1 = ['95+', '90–94', '85–89', '80–84', '75–79', '65–74', 'under 65'], order2 = ['70+', '40–69', '1–39', '0 (skip)', 'n/a'];
  const sort = (t, o) => t.sort((a, b) => o.indexOf(a.band) - o.indexOf(b.band));
  const bets = (xs) => { const n = xs.length, pl = xs.reduce((s, r) => s + (+r.profit || 0), 0); return { n, roi: n ? Math.round(pl / n * 100) : null }; };
  return { ready: true, graded: g.length, train: train.length, test: test.length, fit: F,
    old: sort(roiTable(rows, r => band1(r.score)), order1), v2: sort(roiTable(rows, r => band2(r.s2)), order2),
    oldBets: bets(rows.filter(r => r.score >= 85)), v2Bets: bets(rows.filter(r => r.s2 >= 40)) };
}

// ---- V2 top-plays selection (2026-11-27 score review: /workspace/score-review, REPORT.md + backtest.js) ----
// x = the model's chance that the PICKED side wins (play.pWin; the same pWin the pick log stores). Calibrated chance = a + b*x per sport
// (full-sample lines from the graded log: NBA n=1101, NFL n=855). edge = calibrated chance - price paid (play.cost = the ask the bet pays) - fee,
// fee = 0.07*price*(1-price) (the review's fee). A play is a V2 top play when edge >= 15c AND the price is inside the 20-80c band.
// Note: this is stricter than the review's "raw edge >= 15c" rows, which used the UNcalibrated pWin - price - fee.
const CAL = { nba: { a: -0.066, b: 0.947 }, nfl: { a: -0.082, b: 0.937 } };
const TOP_MIN_EDGE = 0.15, TOP_BAND = { lo: 0.20, hi: 0.80 };
const EPS = 1e-9;
function calEdge(play, sport) {
  const F = CAL[sport]; if (!F) return null;
  const price = +(play.cost ?? play.entry), x = +play.pWin;
  if (!(price > 0 && price < 1) || !(x > 0)) return null;
  const pCal = clamp(F.a + F.b * x, 0.01, 0.99), fee = feeOf(price), edge = pCal - price - fee;
  const inBand = price >= TOP_BAND.lo - EPS && price <= TOP_BAND.hi + EPS;
  return { pCal: +pCal.toFixed(4), edge: +edge.toFixed(4), fee: +fee.toFixed(4), inBand, pick: inBand && edge >= TOP_MIN_EDGE - EPS };
}
// Annotate plays with the V2 numbers (V1 fields untouched). s2 = calibrated edge / 15c, 0-100 (0 outside the band or with no edge).
function annotateV2(plays, sport) {
  return (plays || []).map(t => { const c = calEdge(t, sport); if (!c) return { ...t, s2: null };
    const s2 = !c.inBand || c.edge <= 0 ? 0 : Math.round(clamp(c.edge / TOP_MIN_EDGE, 0, 1) * 100);
    return { ...t, s2, s2why: !c.inBand ? 'outside the 20–80¢ price band' : c.edge <= 0 ? 'no edge after correcting the model' : '', pCal: c.pCal, edge2: c.edge, v2pick: c.pick }; });
}
// Top plays by V2: calibrated edge >= 15c in the 20-80c band, biggest calibrated edge first (ties: higher V1 score). V1 list kept alongside for comparison.
function selectTopV2(plays, sport, limit = 30) {
  const all = annotateV2(plays, sport);
  const top = all.filter(t => t.v2pick).sort((a, b) => b.edge2 - a.edge2 || (b.score || 0) - (a.score || 0)).slice(0, limit);
  return { top, v1: all.slice().sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, limit), rule: { minEdge: TOP_MIN_EDGE, band: TOP_BAND, cal: CAL[sport] || null } };
}
module.exports = { score, refit, backtest, fit: () => FIT, OFF_STATS: [...OFF_STATS], MIN_PRICE, CAL, TOP_MIN_EDGE, TOP_BAND, calEdge, annotateV2, selectTopV2 };
