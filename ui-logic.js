'use strict';
// ui-logic.js: pure display logic for index.html (served at /ui-logic.js, also required by ui-tests.js). No DOM, no network.
(function (root) {
  const UI = {};

  // ---- 4) provisional grades ----
  // A win/loss is provisional when it came from the box score without proof the game was final (finalGame !== true).
  // Polymarket-resolved grades are never provisional. Old grades from before the final-game fix carry no finalGame flag, so they show as provisional.
  // Date rule: a box-score grade is final if finalGame is true OR its game date (p.date, else p.t) is before today in America/Chicago. Only today's (or undated) box-score grades without finalGame stay provisional.
  const chiDayOf = t => { const d = new Date(t); return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); };
  UI.isProvisional = (p, now = Date.now()) => {
    if (!p || (p.result !== 'win' && p.result !== 'loss')) return false;
    if (p.provisional === true) return true;
    if (p.gradeSource !== 'boxscore' || p.finalGame === true) return false;
    const gd = chiDayOf(p.date != null ? p.date : p.t); return gd == null || gd >= chiDayOf(now);
  };
  UI.resultLabel = (p, now) => !p ? '' : !p.result ? 'open' : UI.isProvisional(p, now) ? p.result + ' (provisional)' : p.result;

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

  // ---- 1) Artie tab: which locks to show, in what order ----
  const chiDay = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const MIN_LOCK = 0.02, LONG_DAYS = 7; // under 2 cents per $1 pair, or a future settling in more than 7 days (or no date): hidden by default
  UI.arbIsLongFuture = o => !!o && o.kind === 'future' && (o.days == null || o.days > LONG_DAYS);
  UI.arbIsThin = o => !o || !o.best || !(o.best.profit >= MIN_LOCK - 1e-9);
  UI.arbSameDay = (o, now = Date.now()) => { const t = o && o.start ? Date.parse(o.start) : NaN; return Number.isFinite(t) && chiDay(t) === chiDay(now) && t > now - 4 * 3600e3; };
  // contracts we could buy within the per-side cap, and the profit that locks (profit per $1 pair x contracts). null when no cap is set.
  UI.arbProfitAtCap = (o, capPerSide) => { if (!o || !o.best || !(+capPerSide > 0)) return null; const px = Math.max(+o.best.yes || 0, +o.best.no || 0); if (!(px > 0)) return null;
    const n = Math.floor(+capPerSide / px + 1e-9); return { contracts: n, profit: +(n * o.best.profit).toFixed(2) }; };
  UI.arbCountdown = (o, now = Date.now()) => { const t = o && o.start ? Date.parse(o.start) : NaN; if (!Number.isFinite(t)) return null; const m = Math.round((t - now) / 60000);
    if (m <= 0) return m > -240 ? `started ${Math.abs(m) < 60 ? Math.abs(m) + 'm' : Math.floor(Math.abs(m) / 60) + 'h ' + (Math.abs(m) % 60) + 'm'} ago` : 'started'; return m < 60 ? `starts in ${m}m` : m < 1440 ? `starts in ${Math.floor(m / 60)}h ${m % 60}m` : `starts in ${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`; };
  // Returns { shown, hidden, all } where shown = same-day first (soonest start first), then the rest by $ profit at the cap (or cents) desc.
  UI.arbView = (opps, o = {}) => { const now = o.now ?? Date.now(), cap = o.capPerSide, showAll = !!o.showAll;
    const decorated = (opps || []).filter(x => x && x.best).map(x => ({ ...x, _m: { sameDay: UI.arbSameDay(x, now), countdown: UI.arbCountdown(x, now), atCap: UI.arbProfitAtCap(x, cap), thin: UI.arbIsThin(x), longFuture: UI.arbIsLongFuture(x) } }));
    const rank = (a, b) => (b._m.sameDay - a._m.sameDay) || (a._m.sameDay && b._m.sameDay ? Date.parse(a.start) - Date.parse(b.start) : 0) || ((b._m.atCap ? b._m.atCap.profit : 0) - (a._m.atCap ? a._m.atCap.profit : 0)) || (b.best.profit - a.best.profit);
    const sorted = decorated.slice().sort(rank), hiddenSet = x => x._m.thin || x._m.longFuture;
    return { shown: showAll ? sorted : sorted.filter(x => !hiddenSet(x)), hidden: sorted.filter(hiddenSet), all: sorted }; };

  // ---- 5) ladder picks: one card per market + game + player + stat, rungs (lines) inside ----
  // Lead rung = biggest calibrated edge (edge2), else highest V1 score. Plays without a player id or stat are never merged.
  const better = (a, b) => { const ea = typeof a.edge2 === 'number' ? a.edge2 : -Infinity, eb = typeof b.edge2 === 'number' ? b.edge2 : -Infinity; return ea !== eb ? ea > eb : (a.score || 0) > (b.score || 0); };
  UI.ladderKey = t => (t && t.pid != null && t.stat && t.gid != null) ? [t.market || 'polymarket', t.gid, t.pid, t.stat].join('|') : null;
  UI.groupLadders = plays => {
    const out = [], idx = new Map();
    for (const t of plays || []) { const k = UI.ladderKey(t);
      if (k == null) { out.push({ ...t, _rungs: [t] }); continue; }
      let g = idx.get(k); if (!g) { g = { lead: t, rungs: [] }; idx.set(k, g); out.push(g); }
      g.rungs.push(t); if (better(t, g.lead)) g.lead = t; }
    return out.map(g => g.rungs ? { ...g.lead, _rungs: g.rungs.slice().sort((a, b) => (a.line - b.line) || String(a.side).localeCompare(String(b.side))) } : g);
  };

  // ---- 6) Results: ROI by V1 score bucket and by sport ----
  // Only graded win/loss picks that are NOT provisional. ROI = mean profit per $1 staked (p.profit is already per $1, net of fee). Rows with n < 30 are flagged small.
  UI.SCORE_BUCKETS = [['90+', 90, Infinity], ['85–89', 85, 90], ['80–84', 80, 85], ['75–79', 75, 80], ['65–74', 65, 75], ['under 65', -Infinity, 65]];
  UI.sportOf = p => p && (p.sport === 'nba' || p.sport === 'nfl' ? p.sport : /^nba/i.test(String(p.gid || p.slug || '')) ? 'nba' : 'nfl');
  const agg = xs => { const n = xs.length, w = xs.filter(p => p.result === 'win').length, units = xs.reduce((t, p) => t + (+p.profit || 0), 0);
    return { n, w, l: n - w, hit: n ? w / n : null, units: +units.toFixed(2), roi: n ? units / n : null, small: n < 30 }; };
  UI.roiBuckets = (picks, o = {}) => {
    const all = (picks || []).filter(p => p && (p.result === 'win' || p.result === 'loss') && Number.isFinite(+p.profit)), provisional = all.filter(p => UI.isProvisional(p)).length;
    const xs = all.filter(p => !UI.isProvisional(p)).filter(p => !o.sport || UI.sportOf(p) === o.sport);
    const byScore = UI.SCORE_BUCKETS.map(([label, lo, hi]) => ({ label, ...agg(xs.filter(p => p.score >= lo && p.score < hi)) })).filter(r => r.n);
    const bySport = ['nfl', 'nba'].map(sp => ({ label: sp.toUpperCase(), ...agg(xs.filter(p => UI.sportOf(p) === sp)) })).filter(r => r.n);
    return { byScore, bySport, total: agg(xs), provisional };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = UI; else root.UI = UI;
})(typeof window !== 'undefined' ? window : globalThis);
