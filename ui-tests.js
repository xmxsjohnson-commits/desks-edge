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

//__MORE__
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
