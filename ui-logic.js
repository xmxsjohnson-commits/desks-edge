'use strict';
// ui-logic.js: pure display logic for index.html (served at /ui-logic.js, also required by ui-tests.js). No DOM, no network.
(function (root) {
  const UI = {};

  // ---- 4) provisional grades ----
  // A win/loss is provisional when it came from the box score without proof the game was final (finalGame !== true).
  // Polymarket-resolved grades are never provisional. Old grades from before the final-game fix carry no finalGame flag, so they show as provisional.
  UI.isProvisional = p => !!p && (p.result === 'win' || p.result === 'loss') && (p.provisional === true || (p.gradeSource === 'boxscore' && p.finalGame !== true));
  UI.resultLabel = p => !p ? '' : !p.result ? 'open' : UI.isProvisional(p) ? p.result + ' (provisional)' : p.result;

  // ---- 3) top-play cards lead with the calibrated (V2) edge in cents ----
  // edge2 = calibrated chance - price - fee, from score2.js (a fraction, 0.17 = 17 cents per $1 contract).
  UI.edgeCents = t => { const e = t && t.edge2; return typeof e === 'number' && Number.isFinite(e) ? Math.round(e * 100) : null; };
  UI.edgeLabel = t => { const c = UI.edgeCents(t); return c == null ? null : (c < 0 ? '−' : '+') + Math.abs(c) + '¢ edge'; };
  UI.edgeTone = t => { const c = UI.edgeCents(t); return c == null ? 'z' : c >= 15 ? 'g' : c > 0 ? 'm' : 'z'; };

  // ---- 2) Artie status strip (read-only; inputs are the existing /api/arb fields plus breaker.resetAt) ----
  // state: halted (a halt file exists, any mode) > off > live > paper. Spend/open come from the live ledger in live mode, the paper log in paper mode.
  UI.arbStrip = (a, now = Date.now()) => {
    a = a || {}; const X = a.exec || {}, mode = X.mode || 'paper', live = a.live || {}, paper = a.paper || {};
    const haltObj = live.halted || null, state = haltObj ? 'halted' : mode === 'off' ? 'off' : mode === 'live' ? 'live' : 'paper';
    const num = v => (Number.isFinite(+v) && v != null && v !== '') ? +v : null;
    const spent = num(mode === 'live' ? live.today?.deployed : paper.today?.deployed) ?? 0;
    const dailyCap = num(X.dailyCapUsd) > 0 ? +X.dailyCapUsd : (mode === 'paper' ? 500 : null); // arb-exec.js paper default is $500/day when unset
    const openUsd = mode === 'live' ? (num(live.openUsd) ?? 0) : null, openCap = num(X.maxOpenUsd) > 0 ? +X.maxOpenUsd : null;
    const hit = (a.skips || []).filter(k => /daily cap|open cap/i.test(k.why || '') && now - k.t < 60 * 60e3).sort((x, y) => y.t - x.t)[0];
    let capHit = null;
    if (hit) capHit = /open cap/i.test(hit.why) ? 'Open cap hit' : 'Daily cap hit';
    else if (dailyCap != null && spent >= dailyCap - 0.005) capHit = 'Daily cap hit';
    else if (openCap != null && openUsd != null && openUsd >= openCap - 0.005) capHit = 'Open cap hit';
    return { state, stateLabel: { halted: 'HALTED', off: 'OFF', live: 'LIVE', paper: 'PAPER' }[state], haltReason: haltObj ? (haltObj.reason || '') : null, spent, dailyCap, openUsd, openCap,
      breakerResetAt: num(a.breaker?.resetAt), capHit, capHitSkip: hit ? { label: hit.label, why: hit.why, t: hit.t } : null };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = UI; else root.UI = UI;
})(typeof window !== 'undefined' ? window : globalThis);
