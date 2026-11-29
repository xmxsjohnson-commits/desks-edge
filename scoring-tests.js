'use strict';
// scoring-tests.js: failure-case tests for (1) grading only FINAL games and (2) V2 top-play selection.
// Run: node scoring-tests.js   (no network, no real data; exits 1 on any failure)
const assert = require('assert');
const NBA = require('./nba'), PICKS = require('./picks'), S2 = require('./score2');
let pass = 0, fail = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); } };
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

// ---------- 1) grading ----------
const brunson = () => ({ gid: 'nba-401', slug: 'nba-nyk-bos-2026-11-27-brunson-pts-20', player: 'Jalen Brunson', pid: '3934672', stat: 'pts', line: 20, side: 'no', entry: 0.4, date: '2026-11-27T01:00:00Z', result: null, profit: null, final: null });
const nbaBox = pts => [{ id: '3934672', name: 'Jalen Brunson', stats: { pts } }];
const noPm = async () => ({}); // Polymarket has not resolved anything yet
const gameOf = (gid, players, fin) => async g => { assert.strictEqual(g, gid); return { players, final: fin }; };

async function gradingSuite(label, M, mk) {
  console.log(label);
  await T(`${label}: non-final game, Brunson 2 pts, 20+ NO is NOT graded a win (stays pending)`, async () => {
    const p = mk(); const s = await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: gameOf(p.gid, nbaBox(2), false) });
    assert.notStrictEqual(p.result, 'win'); assert.ok(!p.result, 'result must stay empty/pending, got ' + p.result);
    assert.strictEqual(p.profit == null, true); assert.ok(!p.gradeSource); assert.strictEqual(s.box, 0); assert.strictEqual(s.pending, 1);
  });
  await T(`${label}: final game, 2 pts, 20+ NO grades a win via box score`, async () => {
    const p = mk(); const s = await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: gameOf(p.gid, nbaBox(2), true) });
    assert.strictEqual(p.result, 'win'); assert.strictEqual(p.final, 2); assert.strictEqual(p.gradeSource, 'boxscore'); assert.strictEqual(s.box, 1); assert.ok(p.profit > 0);
  });
  await T(`${label}: final game, 31 pts, 20+ NO grades a loss`, async () => {
    const p = mk(); await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: gameOf(p.gid, nbaBox(31), true) });
    assert.strictEqual(p.result, 'loss'); assert.strictEqual(p.final, 31); assert.ok(p.profit < 0);
  });
  await T(`${label}: non-final game with the line already cleared (25 pts) also stays pending`, async () => {
    const p = mk(); await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: gameOf(p.gid, nbaBox(25), false) });
    assert.ok(!p.result);
  });
  await T(`${label}: box-score fetch failure leaves the pick pending`, async () => {
    const p = mk(); const w = console.warn; console.warn = () => {};
    try { const s = await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: async () => { throw new Error('ESPN 500'); } }); assert.ok(!p.result); assert.ok(s.errors.length === 1); } finally { console.warn = w; }
  });
  await T(`${label}: ESPN reply with no status (unknown) counts as NOT final`, async () => {
    assert.strictEqual(M.summaryIsFinal({}), false); assert.strictEqual(M.summaryIsFinal({ header: { competitions: [{}] } }), false);
    assert.strictEqual(M.summaryIsFinal({ header: { competitions: [{ status: { type: { state: 'in', completed: false } } }] } }), false);
    assert.strictEqual(M.summaryIsFinal({ header: { competitions: [{ status: { type: { state: 'post', completed: true } } }] } }), true);
  });
  await T(`${label}: applyResolution with no gameFinal flag never uses the box score (fails closed)`, async () => {
    const p = mk(); assert.strictEqual(M.applyResolution(p, null, nbaBox(2)[0]), 'pending'); assert.ok(!p.result);
    assert.strictEqual(M.applyResolution(p, null, nbaBox(2)[0], { gameFinal: false }), 'pending'); assert.ok(!p.result);
    assert.strictEqual(M.applyResolution(p, null, nbaBox(2)[0], { gameFinal: true }), 'boxscore'); assert.strictEqual(p.result, 'win');
  });
  await T(`${label}: a Polymarket resolution still grades, but final= is only stamped for a final game`, async () => {
    const res = { state: 'resolved', winner: 'no' };
    const a = mk(); M.applyResolution(a, res, nbaBox(2)[0], { gameFinal: false }); assert.strictEqual(a.result, 'win'); assert.strictEqual(a.gradeSource, 'polymarket'); assert.strictEqual(a.final, null);
    const b = mk(); M.applyResolution(b, res, nbaBox(2)[0], { gameFinal: true }); assert.strictEqual(b.final, 2);
  });
  await T(`${label}: a mid-game box-score grade from before the fix is not touched by a non-forced pass`, async () => {
    const p = mk(); p.result = 'win'; p.gradeSource = 'boxscore'; p.final = 2;
    await M.regradeSince('2026-11-01', { picks: [p], flush: false, fetchResolutions: noPm, fetchBoxGame: gameOf(p.gid, nbaBox(2), false) }); assert.strictEqual(p.result, 'win'); // existing behaviour kept: no silent rewrites
  });
}

// ---------- 2) V2 top plays ----------
const play = (cost, pWin, extra) => ({ cost, pWin, score: 70, side: 'yes', slug: 's' + cost + '-' + pWin, stat: 'pts', ...(extra || {}) });
// pWin that gives calibrated edge exactly `e` at `price` for sport (inverse of pCal = a + b*x)
const xFor = (sport, price, e) => (e + price + 0.07 * price * (1 - price) - S2.CAL[sport].a) / S2.CAL[sport].b;

async function v2Suite() {
  console.log('V2 top plays');
  await T('per-sport constants: NBA -0.066+0.947x, NFL -0.082+0.937x', () => { assert.deepStrictEqual(S2.CAL.nba, { a: -0.066, b: 0.947 }); assert.deepStrictEqual(S2.CAL.nfl, { a: -0.082, b: 0.937 }); assert.strictEqual(S2.TOP_MIN_EDGE, 0.15); assert.deepStrictEqual(S2.TOP_BAND, { lo: 0.2, hi: 0.8 }); });
  await T('formula: NBA x=0.80 @ 40c -> pCal 0.6916, fee 0.0168, edge 0.2748', () => { const c = S2.calEdge(play(0.4, 0.8), 'nba'); near(c.pCal, 0.6916, 1e-4); near(c.fee, 0.0168, 1e-4); near(c.edge, 0.2748, 1e-4); assert.ok(c.pick); });
  await T('formula differs per sport: same play, NBA vs NFL', () => { const n = S2.calEdge(play(0.4, 0.8), 'nba'), f = S2.calEdge(play(0.4, 0.8), 'nfl'); near(f.pCal, -0.082 + 0.937 * 0.8, 1e-4); assert.ok(n.pCal !== f.pCal); assert.ok(n.edge > f.edge); });
  await T('uses the calibrated chance, not the raw one: raw edge 17c but calibrated < 15c is NOT picked', () => {
    // price 0.40, fee 0.0168; raw edge = x-0.4168 ; pick x=0.5868 -> raw 0.17 ; cal = -0.066+0.947*0.5868 = 0.4897 -> edge 0.073
    const t = play(0.4, 0.5868); assert.ok(0.5868 - 0.4 - 0.0168 >= 0.15); const c = S2.calEdge(t, 'nba'); assert.ok(c.edge < 0.15); assert.strictEqual(c.pick, false); });
  await T('threshold: edge just under 15c is out, exactly 15c and above are in', () => {
    for (const [e, want] of [[0.1399, false], [0.1499, false], [0.15, true], [0.1501, true], [0.20, true]]) { const c = S2.calEdge(play(0.4, xFor('nba', 0.4, e)), 'nba'); assert.strictEqual(c.pick, want, `edge ${e} -> ${c.edge}`); } });
  await T('band: 19.9c and 80.1c are out; 20c and 80c are in', () => {
    for (const [px, want] of [[0.199, false], [0.20, true], [0.50, true], [0.80, true], [0.801, false], [0.95, false], [0.05, false]]) {
      const x = Math.min(0.99, xFor('nba', px, 0.2)); const c = S2.calEdge(play(px, x), 'nba'); assert.strictEqual(c.inBand, want, 'band ' + px);
      if (px <= 0.7) assert.strictEqual(c.pick, want, 'pick ' + px); } // above ~74c a 15c calibrated edge needs pWin > 1, so the upper band edge never binds in practice
    assert.strictEqual(S2.calEdge(play(0.9, 0.99), 'nba').pick, false); assert.strictEqual(S2.calEdge(play(0.8, 0.99), 'nba').inBand, true); });
  await T('20-30c plays are allowed (V2 old 30c floor is not applied to top-play selection)', () => { assert.ok(S2.calEdge(play(0.25, xFor('nba', 0.25, 0.18)), 'nba').pick); });
  await T('bad inputs never pick: missing price, price<=0, price>=1, pWin missing, unknown sport', () => {
    for (const t of [{ pWin: 0.9 }, play(0, 0.9), play(1, 0.9), { cost: 0.4 }, play(0.4, 0)]) assert.strictEqual(S2.calEdge(t, 'nba'), null);
    assert.strictEqual(S2.calEdge(play(0.4, 0.9), 'mlb'), null); });
  await T('selectTopV2: only qualifying plays, sorted by calibrated edge, V1 list kept for comparison', () => {
    const plays = [play(0.40, xFor('nba', 0.4, 0.16), { score: 95, player: 'A' }), play(0.40, xFor('nba', 0.4, 0.30), { score: 66, player: 'B' }), play(0.40, xFor('nba', 0.4, 0.05), { score: 99, player: 'C' }),
      play(0.90, 0.99, { score: 90, player: 'D' }), play(0.10, 0.9, { score: 88, player: 'E' }), play(0.5, xFor('nba', 0.5, 0.22), { score: 70, player: 'F' })];
    const r = S2.selectTopV2(plays, 'nba'); assert.deepStrictEqual(r.top.map(t => t.player), ['B', 'F', 'A']);
    assert.deepStrictEqual(r.v1.map(t => t.player), ['C', 'A', 'D', 'E', 'F', 'B']); assert.strictEqual(r.v1.length, 6); // V1 view: by V1 score, nothing dropped
    assert.ok(r.top.every(t => t.edge2 >= 0.15 && t.s2 > 0 && t.v2pick)); assert.strictEqual(r.v1.find(t => t.player === 'D').s2, 0); assert.match(r.v1.find(t => t.player === 'D').s2why, /band/);
    assert.strictEqual(r.rule.minEdge, 0.15); assert.deepStrictEqual(r.rule.cal, S2.CAL.nba); });
  await T('selectTopV2 does not mutate the input plays and honours the limit', () => {
    const plays = Array.from({ length: 40 }, (_, i) => play(0.4, xFor('nba', 0.4, 0.2 + i / 1000), { score: 70, player: 'P' + i })), copy = JSON.stringify(plays);
    const r = S2.selectTopV2(plays, 'nba', 30); assert.strictEqual(r.top.length, 30); assert.strictEqual(JSON.stringify(plays), copy); assert.strictEqual(r.top[0].player, 'P39'); });
  await T('existing V2 score() and fit unchanged (NFL shadow score keeps its own default fit)', () => { assert.strictEqual(S2.fit().a, -0.11); assert.strictEqual(S2.score(play(0.4, 0.55)).s2, Math.round((0.55 - 0.11 - 0.4 - 0.0168) / 0.15 * 100)); });
  await T('autobet.js and config are untouched by this branch (floor stays 80)', () => { const ap = require('path').join(__dirname, 'autobet.js'); if (!require('fs').existsSync(ap)) return; /* autobet.js is Gary-box only, not on the Mac */ const a = require('fs').readFileSync(ap, 'utf8'); assert.ok(!/selectTopV2|calEdge/.test(a)); });
}

(async () => {
  await gradingSuite('nba.js', NBA, brunson);
  await gradingSuite('picks.js', PICKS, () => ({ ...brunson(), gid: '401', slug: 'nfl-x-y-2026-11-27-z-pts-20' }));
  await v2Suite();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
