'use strict';
// grading-tests.js: the box-score grading fix (gameFinal / finalGame) in picks.js and nba.js. Synthetic picks only, no network.
// Runs against copies of the modules in a temp dir (empty data/), so no real pick file is read or written.
// Usage: node grading-tests.js [--dir DIR_WITH_picks.js_AND_nba.js] [--pre DIR_WITH_PRE_PATCH_COPIES]
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const load = (src) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-')); fs.mkdirSync(path.join(d, 'data'));
  for (const f of ['picks.js', 'nba.js']) fs.copyFileSync(path.join(src, f), path.join(d, f)); return { dir: d, PK: require(path.join(d, 'picks.js')), NBA: require(path.join(d, 'nba.js')) }; };
const cur = load(arg('--dir') || __dirname), pre = arg('--pre') ? load(arg('--pre')) : null;
let n = 0, fail = 0; const q = [];
const T = (name, fn) => q.push([name, fn]);
const nflPick = o => ({ gid: '900001', slug: 'astatc-nfl-aaa-bbb-2099-01-01-recyd-tstpla-gte50', player: 'Test Player A', pid: '1001', stat: 'recYds', line: 50, side: 'yes', entry: 0.4, date: '2099-01-01T18:00Z', result: null, profit: null, final: null, ...o });
const nbaPick = o => ({ gid: 'nba-800001', slug: 'astatc-nba-ccc-aaa-2099-01-01-pts-tstgrd-gte20', player: 'Test Guard', pid: '2001', stat: 'pts', line: 20, side: 'no', entry: 0.6, date: '2099-01-02T01:00Z', result: null, profit: null, final: null, ...o });
const nflBox = v => ({ id: '1001', name: 'Test Player A', stats: { recYds: v } }), nbaBox = v => ({ id: '2001', name: 'Test Guard', stats: { pts: v } });

for (const [lab, M, pk, box, midV, finV] of [['NFL', 'PK', nflPick, nflBox, 12, 64], ['NBA', 'NBA', nbaPick, nbaBox, 2, 25]]) {
  T(`${lab} applyResolution: box score without gameFinal stays pending (fails closed), nothing stamped`, () => {
    const p = pk({}); const src = cur[M].applyResolution(p, null, box(midV));
    assert.strictEqual(src, 'pending'); assert.strictEqual(p.result, null); assert.strictEqual(p.final, null); assert.ok(!p.finalGame);
    const p2 = pk({}); assert.strictEqual(cur[M].applyResolution(p2, null, box(midV), { gameFinal: false }), 'pending'); assert.strictEqual(p2.result, null);
  });
  T(`${lab} applyResolution: final game grades from box score and stamps finalGame`, () => {
    const p = pk({}); assert.strictEqual(cur[M].applyResolution(p, null, box(finV), { gameFinal: true }), 'boxscore');
    assert.deepStrictEqual([p.gradeSource, p.finalGame, p.final], ['boxscore', true, finV]);
    assert.strictEqual(p.result, lab === 'NFL' ? 'win' : 'loss');
  });
  T(`${lab} applyResolution: Polymarket resolution grades without gameFinal; final stat only stamped when final`, () => {
    const p = pk({}); assert.strictEqual(cur[M].applyResolution(p, { state: 'resolved', winner: p.side }, box(midV)), 'polymarket');
    assert.deepStrictEqual([p.result, p.gradeSource, p.final], ['win', 'polymarket', null]);
    const v = pk({}); assert.strictEqual(cur[M].applyResolution(v, { state: 'void', status: 'MARKET_STATUS_VOIDED' }, null), 'polymarket-void'); assert.strictEqual(v.result, 'void');
  });
  T(`${lab} regradeSince: live game stays pending, final game graded with finalGame; box fetch error stays pending`, async () => {
    const live = pk({}), fin = pk({ gid: lab === 'NFL' ? '900002' : 'nba-800002' }), err = pk({ gid: lab === 'NFL' ? '900003' : 'nba-800003' });
    const fetchBoxGame = async gid => { if (/3$/.test(gid)) throw new Error('boom'); return /2$/.test(gid) ? { final: true, players: [box(finV)] } : { final: false, players: [box(midV)] }; };
    const s = await cur[M].regradeSince('2099-01-01', { picks: [live, fin, err], fetchBoxGame, fetchResolutions: async () => ({}), flush: false });
    assert.strictEqual(live.result, null); assert.strictEqual(err.result, null); assert.ok(fin.result === 'win' || fin.result === 'loss'); assert.strictEqual(fin.finalGame, true);
    assert.strictEqual(s.box, 1); assert.ok(s.pending >= 2);
  });
  T(`${lab} summaryIsFinal fails closed`, () => {
    const f = cur[M].summaryIsFinal; assert.strictEqual(f(null), false); assert.strictEqual(f({ header: { competitions: [{ status: { type: { state: 'in' } } }] } }), false);
    assert.strictEqual(f({ header: { competitions: [{ status: { type: { state: 'post' } } }] } }), true); assert.strictEqual(f({ header: { competitions: [{ status: { type: { completed: true } } }] } }), true);
  });
  if (pre) {
    T(`${lab} fee/profit math unchanged vs the pre-patch module`, () => {
      for (const e of [0.12, 0.4, 0.77]) for (const won of [true, false]) { const a = pk({ entry: e }), b = pk({ entry: e }); cur[M].setWinLoss(a, won); pre[M].setWinLoss(b, won); assert.strictEqual(a.profit, b.profit); assert.strictEqual(a.result, b.result); }
    });
    T(`${lab} pre-patch module DID grade a live box score (documents the bug the patch removes)`, () => {
      const p = pk({}); assert.strictEqual(pre[M].applyResolution(p, null, box(midV)), 'boxscore'); assert.ok(p.result);
    });
  }
}
T('exports unchanged for existing callers (superset)', () => {
  if (!pre) return; for (const M of ['PK', 'NBA']) for (const k of Object.keys(pre[M])) assert.ok(k in cur[M], `${M}.${k} missing`);
});
(async () => {
  for (const [name, fn] of q) { n++; try { await fn(); console.log('ok', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e.message); } }
  for (const x of [cur, pre]) if (x) fs.rmSync(x.dir, { recursive: true, force: true });
  console.log(`grading-tests: ${n - fail}/${n} passed${pre ? ' (with pre-patch comparison)' : ''}`); process.exit(fail ? 1 : 0);
})();
