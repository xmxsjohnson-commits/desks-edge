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
//__MORE__
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
