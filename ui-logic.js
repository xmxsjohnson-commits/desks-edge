'use strict';
// ui-logic.js: pure display logic for index.html (served at /ui-logic.js, also required by ui-tests.js). No DOM, no network.
(function (root) {
  const UI = {};

  // ---- 4) provisional grades ----
  // A win/loss is provisional when it came from the box score without proof the game was final (finalGame !== true).
  // Polymarket-resolved grades are never provisional. Old grades from before the final-game fix carry no finalGame flag, so they show as provisional.
  // No date rule: a box-score grade WITHOUT finalGame === true stays provisional on every day. The old "before today counts as final" rule let
  // mid-game box-score grades (graded before the final-game fix) into ROI the next day. Rows verified against finals get finalGame: true stamped
  // by picks-reconcile.js, which brings them back. (now is kept in the signature for callers.)
  UI.isProvisional = (p, now = Date.now()) => {
    if (!p || (p.result !== 'win' && p.result !== 'loss')) return false;
    if (p.provisional === true) return true;
    return p.gradeSource === 'boxscore' && p.finalGame !== true;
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

  // ---- 5) Results tab: label the Mac's fallback to its own local pick log ----
  // The Mac (viewerMode) normally shows the official book proxied from Gary's box (/api/picks has source:'prod').
  // When that proxy is down the server falls back to the Mac's own incomplete log (no source field). Only the viewer has
  // /api/gary-sync with a url, so the logger (Gary's box) is never labelled. /api/roi-summary is always the Mac's local log on a viewer.
  UI.fallbackText = 'Fallback: Mac local log, incomplete, not the official book';
  UI.newestPickT = picks => { let m = null; for (const p of picks || []) { const t = Number.isFinite(+p.t) && p.t != null ? +p.t : Date.parse(p.date); if (Number.isFinite(t) && (m == null || t > m)) m = t; } return m; };
  UI.ageText = ms => { if (!Number.isFinite(ms) || ms < 0) return null; const m = Math.floor(ms / 60e3); if (m < 1) return 'under a minute'; if (m < 60) return m + ' min'; const h = Math.floor(m / 60); if (h < 48) return h + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : ''); return Math.floor(h / 24) + ' d ' + (h % 24) + ' h'; };
  UI.isViewer = gsync => !!(gsync && typeof gsync === 'object' && typeof gsync.url === 'string' && gsync.url);
  UI.fallbackInfo = (res, gsync, now = Date.now()) => {
    if (!res || !UI.isViewer(gsync)) return null;
    const newest = UI.newestPickT(res.picks), age = newest == null ? null : UI.ageText(now - newest), tail = age ? ' · newest pick in this data is ' + age + ' old' : ' · data age unknown';
    if (res.source === 'prod') return res.stale ? { kind: 'stale', text: 'Stale: last copy of the official book, refresh from Gary failed' + tail } : null;
    return { kind: 'fallback', text: UI.fallbackText + tail };
  };
  // ROI box on a viewer is built from /api/roi-summary, which reads the Mac's own log whatever the picks proxy is doing.
  UI.roiLocalInfo = (res, gsync, now = Date.now()) => {
    if (!UI.isViewer(gsync)) return null; const newest = UI.newestPickT(res && res.picks), age = newest == null ? null : UI.ageText(now - newest);
    return { kind: 'fallback', text: UI.fallbackText + (age ? ' · newest pick in this data is ' + age + ' old' : ' · data age unknown') };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = UI; else root.UI = UI;
})(typeof window !== 'undefined' ? window : globalThis);
