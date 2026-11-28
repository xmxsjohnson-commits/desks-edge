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
//__MORE__
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
