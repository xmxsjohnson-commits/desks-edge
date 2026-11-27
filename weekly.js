'use strict';
// weekly.js: Monday-morning report, built on the Mac and sent to Amos's phone (ntfy). No AI session needed.
// Covers the last 7 days: real money by bot, Artie, the honest pick log by score band, Score v2 vs the old score, and trade-vs-hold.
const fs = require('fs'), path = require('path'), { execFile } = require('child_process');
const D = path.join(__dirname, 'data'), STATE = path.join(D, 'weekly.json');
const $ = v => (v < 0 ? '−$' : '+$') + Math.abs(+v || 0).toFixed(2);
const readJ = f => { try { return JSON.parse(fs.readFileSync(path.join(D, f), 'utf8')); } catch { return null; } };

function runTradeTest() { // heavy (reads every recorded game), so it runs in its own process
  return new Promise(res => execFile(process.execPath, ['--max-old-space-size=4096', path.join(__dirname, 'tradetest.js')], { cwd: __dirname, timeout: 10 * 60e3, maxBuffer: 20e6 }, () => res(readJ('tradetest.json'))));
}
async function build({ picks = [], account = {}, s2 = null, withTradeTest = true } = {}) {
  const wk = Date.now() - 7 * 864e5, L = [];
  // real money by bot (Polymarket realized P/L in the last 7 days)
  const tm = x => typeof x.time === 'number' ? x.time : Date.parse(x.time);
  const pl = by => (account.trades || []).filter(x => x.pnl != null && tm(x) >= wk && (x.by || 'Amos') === by).reduce((s, x) => s + x.pnl, 0);
  const A = (readJ('arb-live.json') || []).filter(r => r.t >= wk), locks = A.filter(r => r.status === 'locked'), aLoss = A.reduce((s, r) => s + (r.loss || 0), 0);
  const artie = locks.reduce((s, r) => s + (+r.profit || 0), 0) + aLoss;
  L.push(`Money (7 days): You ${$(pl('Amos'))} · Gary ${$(pl('Gary'))} · Artie ${$(artie)} (${locks.length} locks${aLoss ? `, ${$(aLoss)} on failed legs` : ''})`);
  // honest pick log, last 7 days
  const g = picks.filter(p => (p.result === 'win' || p.result === 'loss') && p.t >= wk), band = s => s >= 90 ? '90+' : s >= 80 ? '80–89' : s >= 65 ? '65–79' : null;
  for (const sp of ['nfl', 'nba']) { const xs = g.filter(p => (p.sport || (/nba/.test(p.slug || '') ? 'nba' : 'nfl')) === sp); if (!xs.length) continue;
    const parts = ['65–79', '80–89', '90+'].map(b => { const y = xs.filter(p => band(p.score) === b); if (!y.length) return null; const w = y.filter(p => p.result === 'win').length, roi = y.reduce((s, p) => s + (+p.profit || 0), 0) / y.length * 100; const r0 = Math.round(roi) || 0; return `${b} ${w}–${y.length - w} (${r0 > 0 ? '+' : ''}${r0}%)`; }).filter(Boolean);
    L.push(`${sp.toUpperCase()} picks: ${parts.join(' · ') || 'none graded'}`); }
  if (s2?.backtest?.ready) { const B = s2.backtest; L.push(`Score v2 (unseen picks): v2 40+ ${B.v2Bets.n} bets ${B.v2Bets.roi >= 0 ? '+' : ''}${B.v2Bets.roi}% vs old 85+ ${B.oldBets.n} bets ${B.oldBets.roi >= 0 ? '+' : ''}${B.oldBets.roi}%`); }
  if (withTradeTest) { const T = await runTradeTest(); const G = T?.groups?.['All picks']; if (G) L.push(`Trade vs hold (${T.tested} NFL picks${T.realBidPoints ? `, ${T.realBidPoints} real-bid points` : ''}): hold ${G.hold}% · sell +15¢ ${G['sell +15¢']}% · free roll ${G['free roll + trail']}%`); }
  return L;
}
const weekKey = () => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' })); const m = new Date(d); m.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return m.toISOString().slice(0, 10); };
function due() { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' })), st = readJ('weekly.json') || {};
  return d.getDay() === 1 && d.getHours() >= 8 && st.sent !== weekKey(); }
function markSent(lines) { fs.writeFileSync(STATE, JSON.stringify({ sent: weekKey(), t: Date.now(), lines })); }
module.exports = { build, due, markSent, last: () => readJ('weekly.json') };
