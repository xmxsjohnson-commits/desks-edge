'use strict';
// ui-tests.js: light tests for the pure display logic in ui-logic.js. Run: node ui-tests.js
const assert = require('assert'), UI = require('./ui-logic');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); } };
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} !~ ${b}`);

T('provisional: box-score grade without finalGame is provisional', () => { assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'boxscore' }), true); assert.strictEqual(UI.resultLabel({ result: 'win', gradeSource: 'boxscore' }), 'win (provisional)'); });
T('not provisional: box-score grade of a final game, Polymarket grades, open picks, voids', () => {
  assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'boxscore', finalGame: true }), false);
  assert.strictEqual(UI.isProvisional({ result: 'loss', gradeSource: 'polymarket' }), false);
  assert.strictEqual(UI.isProvisional({ result: null, gradeSource: 'boxscore' }), false);
  assert.strictEqual(UI.isProvisional({ result: 'void', gradeSource: 'boxscore' }), false);
  assert.strictEqual(UI.isProvisional(null), false); assert.strictEqual(UI.resultLabel({ result: null }), 'open'); assert.strictEqual(UI.resultLabel({ result: 'loss', gradeSource: 'polymarket' }), 'loss'); });
T('explicit provisional flag wins', () => assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'polymarket', provisional: true }), true));

T('edge: cents from the V2 edge, signed label, tone', () => {
  assert.strictEqual(UI.edgeCents({ edge2: 0.174 }), 17); assert.strictEqual(UI.edgeLabel({ edge2: 0.174 }), '+17¢ edge'); assert.strictEqual(UI.edgeLabel({ edge2: -0.031 }), '−3¢ edge');
  assert.strictEqual(UI.edgeLabel({ edge2: 0 }), '+0¢ edge'); assert.strictEqual(UI.edgeTone({ edge2: 0.15 }), 'g'); assert.strictEqual(UI.edgeTone({ edge2: 0.06 }), 'm'); assert.strictEqual(UI.edgeTone({ edge2: -0.02 }), 'z'); });
T('edge: missing / non-numeric edge2 gives null (card falls back to the score ring)', () => { for (const t of [{}, { edge2: null }, { edge2: 'x' }, { edge2: NaN }, null]) { assert.strictEqual(UI.edgeCents(t), null); assert.strictEqual(UI.edgeLabel(t), null); } });
const NOW = 1e12;
T('arbStrip: paper mode, spend vs default $500 cap, open is n/a', () => { const z = UI.arbStrip({ exec: { mode: 'paper' }, paper: { today: { deployed: 120 } } }, NOW); assert.strictEqual(z.state, 'paper'); assert.strictEqual(z.spent, 120); assert.strictEqual(z.dailyCap, 500); assert.strictEqual(z.openUsd, null); assert.strictEqual(z.capHit, null); });
T('arbStrip: live mode uses the live ledger and caps; breaker time passes through', () => { const z = UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 100, maxOpenUsd: 200 }, live: { today: { deployed: 40 }, openUsd: 90 }, breaker: { resetAt: 123 } }, NOW);
  assert.deepStrictEqual([z.state, z.spent, z.dailyCap, z.openUsd, z.openCap, z.breakerResetAt, z.capHit], ['live', 40, 100, 90, 200, 123, null]); });
T('arbStrip: halted beats live and carries the reason; off mode', () => { const z = UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 1 }, live: { halted: { reason: 'Kalshi leg alone' } } }, NOW); assert.strictEqual(z.state, 'halted'); assert.strictEqual(z.haltReason, 'Kalshi leg alone'); assert.strictEqual(UI.arbStrip({ exec: { mode: 'off' } }).state, 'off'); });
T('arbStrip: cap hit from a recent skip (daily / open), ignored when older than 1h', () => {
  assert.strictEqual(UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 100 }, skips: [{ why: 'daily cap', t: NOW - 60e3, label: 'X' }] }, NOW).capHit, 'Daily cap hit');
  assert.strictEqual(UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 100, maxOpenUsd: 50 }, skips: [{ why: 'open cap', t: NOW - 60e3 }] }, NOW).capHit, 'Open cap hit');
  assert.strictEqual(UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 100 }, skips: [{ why: 'daily cap', t: NOW - 2 * 3600e3 }] }, NOW).capHit, null); });
T('arbStrip: cap hit when spend/open reach the cap; empty input is safe', () => {
  assert.strictEqual(UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 50 }, live: { today: { deployed: 50 } } }, NOW).capHit, 'Daily cap hit');
  assert.strictEqual(UI.arbStrip({ exec: { mode: 'live', dailyCapUsd: 50, maxOpenUsd: 20 }, live: { today: { deployed: 1 }, openUsd: 20 } }, NOW).capHit, 'Open cap hit');
  assert.strictEqual(UI.arbStrip(null).state, 'paper'); });
const op = (label, o) => ({ label, kind: 'game', best: { profit: 0.05, yes: 0.4, no: 0.5 }, ...o });
const N1 = Date.parse('2026-11-28T12:00:00-06:00'), at = h => new Date(N1 + h * 3600e3).toISOString();
T('arb filters: long-dated futures and sub-2c locks are hidden unless showAll', () => {
  const L = [op('today', { start: at(2) }), op('fut', { kind: 'future', days: 40 }), op('fut-near', { kind: 'future', days: 3 }), op('thin', { start: at(1), best: { profit: 0.015, yes: 0.4, no: 0.5 } }), op('exact2', { start: at(3), best: { profit: 0.02, yes: 0.4, no: 0.5 } }), op('future-nodays', { kind: 'future' })];
  const v = UI.arbView(L, { now: N1, capPerSide: 50 }); assert.deepStrictEqual(v.shown.map(x => x.label).sort(), ['exact2', 'fut-near', 'today']); assert.deepStrictEqual(v.hidden.map(x => x.label).sort(), ['fut', 'future-nodays', 'thin']);
  assert.strictEqual(UI.arbView(L, { now: N1, showAll: true }).shown.length, 6); });
T('arb order: same-day first (soonest start), then by $ profit at the cap', () => {
  const L = [op('tomorrow-big', { start: at(30), best: { profit: 0.09, yes: 0.4, no: 0.5 } }), op('today-late', { start: at(5) }), op('today-soon', { start: at(1) }), op('later-small', { start: at(48), best: { profit: 0.03, yes: 0.4, no: 0.5 } })];
  assert.deepStrictEqual(UI.arbView(L, { now: N1, capPerSide: 50 }).shown.map(x => x.label), ['today-soon', 'today-late', 'tomorrow-big', 'later-small']); });
T('arb $ profit at the cap: contracts = floor(cap / dearer leg) x profit per pair', () => {
  assert.deepStrictEqual(UI.arbProfitAtCap({ best: { profit: 0.05, yes: 0.4, no: 0.5 } }, 50), { contracts: 100, profit: 5 }); assert.deepStrictEqual(UI.arbProfitAtCap({ best: { profit: 0.034, yes: 0.3, no: 0.6 } }, 50), { contracts: 83, profit: 2.82 });
  assert.strictEqual(UI.arbProfitAtCap({ best: { profit: 0.05, yes: 0.4, no: 0.5 } }, 0), null); assert.strictEqual(UI.arbProfitAtCap({ best: { profit: 0.05 } }, 50), null); });
T('arb countdown: minutes, hours, days, started, no start', () => {
  const c = m => UI.arbCountdown({ start: new Date(N1 + m * 60000).toISOString() }, N1);
  assert.strictEqual(c(45), 'starts in 45m'); assert.strictEqual(c(135), 'starts in 2h 15m'); assert.strictEqual(c(1500), 'starts in 1d 1h'); assert.strictEqual(c(-20), 'started 20m ago'); assert.strictEqual(c(-90), 'started 1h 30m ago'); assert.strictEqual(c(-600), 'started');
  assert.strictEqual(UI.arbCountdown({}, N1), null); });
T('arb same-day uses Chicago date; a game that ended >4h ago is not "today"', () => { assert.strictEqual(UI.arbSameDay({ start: at(2) }, N1), true); assert.strictEqual(UI.arbSameDay({ start: at(20) }, N1), false); assert.strictEqual(UI.arbSameDay({ start: at(-6) }, N1), false); assert.strictEqual(UI.arbSameDay({}, N1), false); });
const P = (line, o) => ({ market: 'polymarket', gid: 'g1', pid: 'p1', stat: 'pts', line, side: 'yes', score: 70, slug: 's' + line, ...o });
T('ladders: rungs of one player+stat+game collapse into one card, sorted by line, lead = best edge', () => {
  const g = UI.groupLadders([P(20, { edge2: 0.05 }), P(25, { edge2: 0.17 }), P(30, { edge2: 0.02 }), P(20, { pid: 'p2', edge2: 0.9 })]);
  assert.strictEqual(g.length, 2); assert.strictEqual(g[0].line, 25); assert.deepStrictEqual(g[0]._rungs.map(r => r.line), [20, 25, 30]); assert.strictEqual(g[1]._rungs.length, 1); });
T('ladders: different stat, game or market never merge; no pid/stat/gid stays single; order of first appearance kept', () => {
  const g = UI.groupLadders([P(20), P(20, { stat: 'reb' }), P(20, { gid: 'g2' }), P(20, { market: 'kalshi' }), P(20, { pid: null }), P(25, { pid: null })]); assert.strictEqual(g.length, 6); assert.ok(g.every(x => x._rungs.length === 1));
  assert.strictEqual(UI.ladderKey({ pid: 'p1', stat: 'pts', gid: 'g1' }), 'polymarket|g1|p1|pts'); assert.strictEqual(UI.ladderKey({ pid: 'p1' }), null); });
T('ladders: lead falls back to V1 score without edge2; empty input is safe; input not mutated', () => {
  const inp = [P(20, { score: 70 }), P(25, { score: 88 })], copy = JSON.stringify(inp); const g = UI.groupLadders(inp); assert.strictEqual(g[0].line, 25); assert.strictEqual(JSON.stringify(inp), copy); assert.deepStrictEqual(UI.groupLadders(null), []); });
const R = (score, result, profit, o) => ({ score, result, profit, gradeSource: 'polymarket', sport: 'nba', ...o });
T('roi buckets: groups by V1 score, ROI = mean profit per $1, W-L and units', () => {
  const r = UI.roiBuckets([R(92, 'win', 1.0), R(95, 'loss', -1.0), R(81, 'win', 0.5), R(66, 'loss', -1.0), R(66, 'loss', -1.0), R(70, 'win', 1.5)]);
  const by = Object.fromEntries(r.byScore.map(x => [x.label, x])); assert.deepStrictEqual([by['90+'].n, by['90+'].w, by['90+'].l, by['90+'].units, by['90+'].roi], [2, 1, 1, 0, 0]);
  assert.strictEqual(by['80–84'].roi, 0.5); assert.strictEqual(by['65–74'].n, 3); near(by['65–74'].roi, -0.5 / 3); assert.strictEqual(by['65–74'].small, true); assert.strictEqual(r.total.n, 6); });
T('roi buckets: boundaries 65/75/80/85/90 land in the upper bucket; under-65 kept', () => {
  const r = UI.roiBuckets([65, 75, 80, 85, 90, 64.9].map(s => R(s, 'win', 1))); assert.deepStrictEqual(r.byScore.map(x => x.label), ['90+', '85–89', '80–84', '75–79', '65–74', 'under 65']); assert.ok(r.byScore.every(x => x.n === 1)); });
T('roi buckets: provisional, open, void and non-numeric profit are excluded (provisional counted separately)', () => {
  const r = UI.roiBuckets([R(90, 'win', 1), R(90, 'win', 1, { gradeSource: 'boxscore' }), R(90, 'win', 1, { gradeSource: 'boxscore', finalGame: true }), R(90, null, null), R(90, 'void', 0), R(90, 'win', NaN), null]);
  assert.strictEqual(r.total.n, 2); assert.strictEqual(r.provisional, 1); });
T('roi by sport: explicit sport, else inferred from gid/slug; sport filter option', () => {
  const xs = [R(80, 'win', 1, { sport: 'nba' }), R(80, 'loss', -1, { sport: 'nfl' }), R(80, 'win', 0.4, { sport: undefined, gid: 'nba-401' }), R(80, 'loss', -1, { sport: undefined, gid: '401547', slug: 'nfl-x' })];
  const r = UI.roiBuckets(xs); const sp = Object.fromEntries(r.bySport.map(x => [x.label, x])); assert.strictEqual(sp.NBA.n, 2); assert.strictEqual(sp.NFL.n, 2); near(sp.NBA.roi, 0.7); assert.strictEqual(UI.roiBuckets(xs, { sport: 'nba' }).total.n, 2); });
T('roi buckets: empty/undefined input is safe', () => { const r = UI.roiBuckets(undefined); assert.strictEqual(r.total.n, 0); assert.deepStrictEqual(r.byScore, []); assert.strictEqual(r.total.roi, null); });
const CH = (d, h, m) => Date.parse(`${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00-06:00`); // Chicago is UTC-6 on these Nov dates
const NOWC = CH('2026-11-28', 14, 0), bx = (date, o) => ({ result: 'win', gradeSource: 'boxscore', date, ...o });
T('provisional (no date rule): an old box-score grade without finalGame stays provisional on later days', () => { assert.strictEqual(UI.isProvisional(bx('2026-11-27T19:00:00-06:00'), NOWC), true); assert.strictEqual(UI.resultLabel(bx('2026-11-27T19:00:00-06:00'), NOWC), 'win (provisional)'); assert.strictEqual(UI.isProvisional(bx('2026-11-01T19:00:00-06:00'), NOWC), true); });
T('provisional: today without finalGame is provisional; any day with finalGame is final', () => { assert.strictEqual(UI.isProvisional(bx('2026-11-28T12:00:00-06:00'), NOWC), true); assert.strictEqual(UI.isProvisional(bx('2026-11-28T12:00:00-06:00', { finalGame: true }), NOWC), false); assert.strictEqual(UI.isProvisional(bx('2026-11-20T12:00:00-06:00', { finalGame: true }), NOWC), false); });
T('provisional: the Chicago midnight boundary no longer matters for unflagged box-score grades', () => {
  for (const [d, h, m] of [['2026-11-27', 23, 59], ['2026-11-28', 0, 0], ['2026-11-27', 20, 0]]) assert.strictEqual(UI.isProvisional(bx(new Date(CH(d, h, m)).toISOString()), CH('2026-11-28', 0, 0)), true); });
T('provisional: Polymarket never provisional; undated or p.t-only box-score stays provisional', () => {
  assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'polymarket', date: '2026-11-28T12:00:00-06:00' }, NOWC), false); assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'boxscore' }, NOWC), true);
  assert.strictEqual(UI.isProvisional({ result: 'win', gradeSource: 'boxscore', t: CH('2026-11-26', 12, 0) }, NOWC), true); });
T('roi counts only finalGame box-score grades; unflagged ones (any day) are excluded and counted as provisional', () => {
  const r = UI.roiBuckets([{ ...bx('2026-11-20T19:00:00-06:00'), score: 80, profit: 1 }, { ...bx(new Date().toISOString()), score: 80, profit: 1 }, { ...bx(new Date().toISOString(), { finalGame: true }), score: 80, profit: 1 }, { ...bx('2026-11-20T19:00:00-06:00', { finalGame: true }), score: 80, profit: 1 }]);
  assert.strictEqual(r.total.n, 2); assert.strictEqual(r.provisional, 2); });
T('roi summary payload (what /api/roi-summary returns) is JSON-safe and flags small at 30', () => {
  const mk = n => Array.from({ length: n }, (_, i) => ({ score: 82, result: i % 2 ? 'loss' : 'win', profit: i % 2 ? -1 : 1, gradeSource: 'polymarket', sport: 'nba' }));
  const a = UI.roiBuckets(mk(29)), b = UI.roiBuckets(mk(30)); assert.strictEqual(a.byScore[0].small, true); assert.strictEqual(b.byScore[0].small, false); assert.deepStrictEqual(JSON.parse(JSON.stringify(b)), b);
  assert.deepStrictEqual(Object.keys(b).sort(), ['bySport', 'byScore', 'provisional', 'total'].sort()); });
T('wiring: server has a read-only GET /api/roi-summary built on roiBuckets; Results tab uses it, not /api/picks?limit=all', () => {
  const fs = require('fs'), srv = fs.readFileSync(__dirname + '/server.js', 'utf8'), idx = fs.readFileSync(__dirname + '/index.html', 'utf8');
  const route = srv.slice(srv.indexOf("u.pathname === '/api/roi-summary'"), srv.indexOf("u.pathname === '/api/roi-summary'") + 700);
  assert.ok(route.includes("require('./ui-logic').roiBuckets") && !/writeFile|POST|savePicks/.test(route));
  assert.ok(idx.includes("api('/api/roi-summary')") && !idx.includes('roiPicks') && !/loadRoiPicks[^\n]*limit=all/.test(idx)); });
const GS = { ok: false, url: 'http://example.invalid/api/gary-orders', error: 'x' }, T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
T('fallback label: viewer with no source (Mac local log) shows the exact label and the data age', () => {
  const z = UI.fallbackInfo({ picks: [{ t: T0 - 3 * 3600e3 - 5 * 60e3 }, { t: T0 - 9 * 3600e3 }] }, GS, T0);
  assert.strictEqual(z.kind, 'fallback'); assert.ok(z.text.startsWith('Fallback: Mac local log, incomplete, not the official book')); assert.ok(z.text.includes('3 h 5 min')); });
T('fallback label: age falls back to the pick date, and says unknown with no picks', () => {
  assert.ok(UI.fallbackInfo({ picks: [{ date: new Date(T0 - 2 * 60e3).toISOString() }] }, GS, T0).text.includes('2 min'));
  assert.ok(UI.fallbackInfo({ picks: [] }, GS, T0).text.includes('data age unknown')); assert.ok(UI.fallbackInfo({}, GS, T0).text.includes('data age unknown')); });
T('fallback label: none when the official book (source prod) loaded fresh', () => assert.strictEqual(UI.fallbackInfo({ source: 'prod', picks: [{ t: T0 }] }, GS, T0), null));
T('fallback label: stale copy of prod gets a different, honest Stale label with age', () => {
  const z = UI.fallbackInfo({ source: 'prod', stale: true, picks: [{ t: T0 - 90 * 60e3 }] }, GS, T0); assert.strictEqual(z.kind, 'stale'); assert.ok(/^Stale: /.test(z.text) && z.text.includes('1 h 30 min')); assert.ok(!z.text.includes('Fallback')); });
T('fallback label: never on the logger (Gary box has no gary-sync url) or when gary-sync is unknown', () => {
  for (const g of [null, undefined, {}, { ok: null, note: 'no sync attempted' }, { url: '' }, 'x']) { assert.strictEqual(UI.fallbackInfo({ picks: [] }, g, T0), null); assert.strictEqual(UI.roiLocalInfo({ picks: [] }, g, T0), null); } });
T('fallback label: ROI box on a viewer is always labelled (roi-summary reads the Mac log)', () => assert.ok(UI.roiLocalInfo({ source: 'prod', picks: [{ t: T0 }] }, GS, T0).text.startsWith(UI.fallbackText)));
T('ageText edge cases', () => { assert.strictEqual(UI.ageText(10e3), 'under a minute'); assert.strictEqual(UI.ageText(59 * 60e3), '59 min'); assert.strictEqual(UI.ageText(60 * 60e3), '1 h'); assert.strictEqual(UI.ageText(50 * 3600e3), '2 d 2 h'); assert.strictEqual(UI.ageText(-1), null); assert.strictEqual(UI.ageText(NaN), null); });
T('wiring: Results tab fetches /api/gary-sync read-only and renders the banner above the account and in the ROI box; no server change', () => {
  const fs = require('fs'), idx = fs.readFileSync(__dirname + '/index.html', 'utf8');
  assert.ok(idx.includes("api('/api/gary-sync')") && idx.includes('fbBanner(UI.fallbackInfo(S.res, S.gsync)) + acct') && idx.includes('fbBanner(UI.roiLocalInfo(S.res, S.gsync))')); });
//__MORE__
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
