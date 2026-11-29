'use strict';
// college-tests.js: offline tests for the college SHADOW picks (college.js + its wiring in server.js). Run: node college-tests.js
// No network, no real config, no data/: everything runs on a temp dir with mocked market lookups.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const C = require('./college'), S2 = require('./score2');
let pass = 0, fail = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n       ')); } };
globalThis.fetch = async u => { throw new Error('unmocked network call: ' + u); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'college-')), FILE = path.join(TMP, 'college-shadow.json'), STATE = path.join(TMP, 'arb-state.json');
const NOW = Date.parse('2026-11-29T12:00:00Z'), START = '2026-11-29T20:00:00Z';
// a matched college winner row in the shape arb-state.json stores (yes = the label's team)
const row = (o = {}) => ({ key: 'KXNCAAMBGAME-26NOV29AAABBB|AAA', label: 'AAA to win', game: 'College BB: AAA vs BBB', league: 'College BB', kind: 'winner', start: START,
  k: { ticker: 'KXNCAAMBGAME-26NOV29AAABBB-AAA', yesAsk: 0.62, noAsk: 0.42, mid: 0.60 }, pm: { slug: 'aec-cbb-aaa-bbb-2026-11-29', yesAsk: 0.40, noAsk: 0.62 }, ...o });
const on = { collegePicks: { enabled: true } }, onTop = { collegePicks: { enabled: true, showInTop: true } };
const reset = () => { for (const f of [FILE, STATE]) try { fs.unlinkSync(f); } catch {} };

(async () => {
  console.log('college-tests');
  await T('EV check uses fee 0.07*p*(1-p): cost .40, pWin .60 -> fee .0168, edge .1832, pick, s2 100', () => {
    assert.strictEqual(C.FEE, 0.07);
    const c = C.check(0.40, 0.60); assert.strictEqual(c.fee, 0.0168); assert.strictEqual(c.edge, 0.1832); assert.ok(c.inBand && c.v2pick); assert.strictEqual(c.s2, 100);
    assert.strictEqual(C.feeOf(0.5), 0.07 * 0.25); assert.strictEqual(+C.feeOf(0.4).toFixed(4), S2.calEdge({ cost: 0.4, pWin: 0.6 }, 'nfl').fee); // same fee shape as score2.js
  });
  await T('the fee decides the edge threshold: raw gap .15 is NOT a pick once the fee is paid; edge exactly 15c is', () => {
    const c = C.check(0.40, 0.55); assert.strictEqual(c.v2pick, false); assert.ok(c.edge < 0.15 && c.edge > 0.13);
    const p = 0.40, fee = 0.07 * p * (1 - p); assert.strictEqual(C.check(p, p + fee + 0.15).v2pick, true);
  });
  await T('20-80c band: a 15c+ edge outside the band scores 0 and is no pick', () => {
    for (const cost of [0.15, 0.19, 0.81]) { const c = C.check(cost, Math.min(0.99, cost + 0.30)); assert.strictEqual(c.inBand, false); assert.strictEqual(c.v2pick, false); assert.strictEqual(c.s2, 0); }
    assert.strictEqual(C.check(0.20, 0.50).inBand, true); assert.strictEqual(C.check(0.80, 0.99).inBand, true);
    assert.strictEqual(C.check(0, 0.5), null); assert.strictEqual(C.check(0.5, 1), null); assert.strictEqual(C.check('x', 0.5), null);
  });
  await T('raw edge, no calibration: score2 CAL has no college entry and college.js never touches CAL', () => {
    assert.ok(!('cfb' in S2.CAL) && !('cbb' in S2.CAL) && !('college' in S2.CAL)); assert.strictEqual(S2.calEdge({ cost: 0.4, pWin: 0.6 }, 'cbb'), null);
    assert.ok(!/S2\.CAL|calEdge|annotateV2/.test(fs.readFileSync(path.join(__dirname, 'college.js'), 'utf8').replace(/\/\/.*$/gm, '')));
    assert.strictEqual(C.check(0.40, 0.60).pWin, 0.60); // pWin is used as given
  });
  await T('both-sides dedupe: one pick per game, the higher score, both team markets and both sides', () => {
    const a = row(), b = row({ key: 'KXNCAAMBGAME-26NOV29AAABBB|BBB', label: 'BBB to win', k: { ticker: 'KXNCAAMBGAME-26NOV29AAABBB-BBB', mid: 0.40 }, pm: { slug: 's2', yesAsk: 0.62, noAsk: 0.45 } });
    const cands = C.candidates([a, b]); assert.strictEqual(cands.length, 1);
    assert.strictEqual(cands[0].id, a.key + '|yes'); assert.strictEqual(cands[0].s2, 100);
    const lo = C.dedupe([{ gameKey: 'g', s2: 20, edge: 0.03, id: 'x' }, { gameKey: 'g', s2: 60, edge: 0.09, id: 'y' }, { gameKey: 'h', s2: 5, edge: 0.01, id: 'z' }]);
    assert.deepStrictEqual(lo.map(p => p.id).sort(), ['y', 'z']);
    assert.strictEqual(C.dedupe([{ gameKey: 'g', s2: 0, edge: -0.1, id: 'a' }, { gameKey: 'g', s2: 0, edge: -0.02, id: 'b' }])[0].id, 'b'); // ties: bigger edge
    const rec = []; C.record(rec, C.candidates([a, b]), NOW); C.record(rec, C.candidates([a, b]), NOW + 1000); assert.strictEqual(rec.length, 1); // re-sighting never adds a second side
  });
  await T('non-college rows, non-winner rows and rows without a Kalshi mid are ignored', () => {
    const nba = row({ key: 'KXNBAGAME-26NOV29BOSNYK|BOS', league: 'NBA', game: 'NBA: BOS vs NYK' });
    assert.strictEqual(C.candidates([nba, row({ kind: 'spread' }), row({ k: { ticker: 't' } }), row({ pm: null })]).length, 0);
    assert.strictEqual(C.candidates([row({ key: 'x', league: 'Women\'s CBB' }), row({ key: 'y', league: 'College FB', game: 'College FB: C vs D' })]).length, 2);
  });
  await T('flag off (the default): tick records nothing, makes no call, writes no file; view is empty; topPlays is null', async () => {
    reset(); fs.writeFileSync(STATE, JSON.stringify({ opps: [row()], gaps: [] }));
    let calls = 0; for (const cfg of [{}, { collegePicks: {} }, { collegePicks: { enabled: false, showInTop: true } }, null]) {
      const r = await C.tick({ cfg, file: FILE, stateFile: STATE, fetchMarket: async () => { calls++; return {}; }, now: NOW });
      assert.deepStrictEqual(r, { skipped: 'off' }); assert.ok(!fs.existsSync(FILE)); assert.strictEqual(C.topPlays(cfg, FILE), null);
      const v = C.view(cfg, FILE); assert.strictEqual(v.enabled, false); assert.strictEqual(v.picks.length, 0); }
    assert.strictEqual(calls, 0); assert.deepStrictEqual(C.flags({}), { enabled: false, showInTop: false });
  });
  await T('flag on: tick records the shadow pick to its own file only; second tick does not duplicate', async () => {
    reset(); fs.writeFileSync(STATE, JSON.stringify({ opps: [row()], gaps: [] }));
    const r = await C.tick({ cfg: on, file: FILE, stateFile: STATE, fetchMarket: async () => ({}), now: NOW }); assert.strictEqual(r.added, 1);
    await C.tick({ cfg: on, file: FILE, stateFile: STATE, fetchMarket: async () => ({}), now: NOW + 5000 });
    const l = JSON.parse(fs.readFileSync(FILE, 'utf8')); assert.strictEqual(l.length, 1); assert.strictEqual(l[0].result, null); assert.strictEqual(l[0].v2pick, true);
    assert.deepStrictEqual(fs.readdirSync(TMP).sort(), ['arb-state.json', 'college-shadow.json']); // nothing else written
  });
  await T('shadow list never reaches Top Plays: showInTop off -> topPlays null even with picks; on -> only open v2 picks', async () => {
    reset(); fs.writeFileSync(STATE, JSON.stringify({ opps: [row(), row({ key: 'KXNCAAMBGAME-26NOV29CCCDDD|CCC', game: 'College BB: CCC vs DDD', pm: { slug: 'q', yesAsk: 0.55, noAsk: 0.5 } })], gaps: [] }));
    await C.tick({ cfg: on, file: FILE, stateFile: STATE, fetchMarket: async () => ({}), now: NOW });
    assert.strictEqual(C.topPlays(on, FILE), null); assert.strictEqual(C.topPlays({ collegePicks: { enabled: false, showInTop: true } }, FILE), null);
    const l = JSON.parse(fs.readFileSync(FILE, 'utf8')); assert.strictEqual(l.length, 2);
    const top = C.topPlays(onTop, FILE); assert.strictEqual(top.length, 1); assert.ok(top[0].v2pick); // the non-pick (s2 > 0 but edge < 15c, or no edge) is shadow-only
  });
  await T('never fed to autobet/buying: no production module requires college.js or reads college-shadow.json; /api/top only diverts when both flags are on', () => {
    for (const f of fs.readdirSync(__dirname).filter(f => f.endsWith('.js') && !/^(college|college-tests|server)\.js$/.test(f))) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8'); assert.ok(!/require\(['"]\.\/college['"]\)|college-shadow/.test(src), f + ' must not touch the college shadow list'); }
    const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    assert.ok(/const tp = COLLEGE\.topPlays\(B\.config\(\), COLLEGE_FILE\); if \(tp\) return send/.test(srv));
    assert.strictEqual((srv.match(/COLLEGE\./g) || []).length, 3); // view, topPlays, tick: nothing that returns picks to autobet/orders
    assert.ok(!/COLLEGE[^;\n]*(autobet|placeOrder|liveTrade|order)/i.test(srv.split('\n').filter(l => /COLLEGE\./.test(l)).join('\n').replace(/\/\/.*$/gm, '')));
  });
  await T('grading: only FINAL games; open/unknown/void stay ungraded; win/loss and profit use the 0.07 fee', async () => {
    const p = { side: 'yes', cost: 0.40 }, fee = 0.07 * 0.4 * 0.6;
    for (const m of [null, {}, { status: 'active', result: '' }, { status: 'active', result: 'yes' }, { status: 'closed', result: '' }, { status: 'finalized', result: '' }, { status: 'finalized', result: 'scalar' }]) assert.strictEqual(C.gradeOne(p, m), null);
    const w = C.gradeOne(p, { market: { status: 'finalized', result: 'yes' } }); assert.strictEqual(w.result, 'win'); assert.strictEqual(w.profit, +(1 - 0.4 - fee).toFixed(4));
    const l = C.gradeOne(p, { status: 'settled', result: 'no' }); assert.strictEqual(l.result, 'loss'); assert.strictEqual(l.profit, +(-0.4 - fee).toFixed(4));
    assert.strictEqual(C.gradeOne({ side: 'no', cost: 0.4 }, { status: 'finalized', result: 'no' }).result, 'win');
  });
  await T('grading pass: skips games that have not started / are too fresh, asks only for ungraded ones, rate-limits itself, survives lookup errors', async () => {
    const mk = (id, start, o = {}) => ({ id, ticker: 'T-' + id, side: 'yes', cost: 0.4, start, s2: 50, result: null, ...o });
    const list = [mk('future', '2026-11-30T20:00:00Z'), mk('justStarted', '2026-11-29T11:00:00Z'), mk('done', '2026-11-28T20:00:00Z', { result: 'win', profit: 0.5 }), mk('over', '2026-11-28T20:00:00Z'), mk('open', '2026-11-28T21:00:00Z'), mk('boom', '2026-11-28T22:00:00Z')];
    const asked = []; const fm = async t => { asked.push(t); if (t === 'T-boom') throw new Error('net'); return { status: t === 'T-over' ? 'finalized' : 'active', result: t === 'T-over' ? 'no' : '' }; };
    const r = await C.grade(list, fm, { now: NOW }); assert.deepStrictEqual(asked.sort(), ['T-boom', 'T-open', 'T-over']); assert.strictEqual(r.graded, 1);
    assert.strictEqual(list.find(p => p.id === 'over').result, 'loss'); assert.strictEqual(list.find(p => p.id === 'open').result, null); assert.strictEqual(list.find(p => p.id === 'done').profit, 0.5);
    asked.length = 0; await C.grade(list, fm, { now: NOW + 60e3 }); assert.deepStrictEqual(asked, []); // re-checked no sooner than 10 min
    asked.length = 0; await C.grade(list, fm, { now: NOW + 11 * 60e3 }); assert.deepStrictEqual(asked.sort(), ['T-boom', 'T-open']);
    const many = Array.from({ length: 30 }, (_, i) => mk('m' + i, '2026-11-28T20:00:00Z')); asked.length = 0; await C.grade(many, async t => { asked.push(t); return {}; }, { now: NOW }); assert.strictEqual(asked.length, 10);
  });
  await T('picks already started are not recorded (pre-game quotes only); picks with no edge (s2 0) are not recorded', () => {
    const l = []; C.record(l, [{ ...C.candidates([row()])[0], start: '2026-11-29T11:00:00Z' }], NOW); assert.strictEqual(l.length, 0);
    C.record(l, [{ ...C.candidates([row({ pm: { slug: 's', yesAsk: 0.7, noAsk: 0.7 } })])[0] }], NOW); assert.strictEqual(l.length, 0);
  });
  await T('a higher-scoring side replaces an ungraded pick for the same game; a graded pick is never replaced', () => {
    const lo = row({ pm: { slug: 's', yesAsk: 0.50, noAsk: 0.62 } }), hi = row({ k: { ticker: 'KXNCAAMBGAME-26NOV29AAABBB-AAA', mid: 0.40 }, pm: { slug: 's', yesAsk: 0.62, noAsk: 0.40 } }); // the other side, now cheaper
    const l = []; C.record(l, C.candidates([lo]), NOW); const before = l[0].s2; C.record(l, C.candidates([hi]), NOW + 1); assert.strictEqual(l.length, 1); assert.ok(l[0].s2 > before);
    l[0].result = 'win'; const keep = l[0].id; C.record(l, C.candidates([row({ pm: { slug: 's', yesAsk: 0.25, noAsk: 0.62 } })]), NOW + 2); assert.strictEqual(l[0].id, keep); assert.strictEqual(l[0].result, 'win');
  });
  await T('summary + read-only view: ROI by score bucket from graded picks only (no invented numbers when none)', async () => {
    assert.deepStrictEqual(C.summary([]), { picks: 0, graded: 0, open: 0, roi: null, byScore: [] });
    const l = [{ s2: 100, result: 'win', profit: 0.5 }, { s2: 95, result: 'loss', profit: -0.4 }, { s2: 50, result: 'win', profit: 0.6 }, { s2: 50, result: null, profit: null }];
    const s = C.summary(l); assert.strictEqual(s.graded, 3); assert.strictEqual(s.open, 1); assert.deepStrictEqual(s.byScore.find(b => b.band === '90-100'), { band: '90-100', n: 2, w: 1, l: 1, roi: 5 });
    reset(); fs.writeFileSync(FILE, JSON.stringify(l)); const before = fs.readFileSync(FILE, 'utf8'); const v = C.view(onTop, FILE); assert.strictEqual(v.enabled, true); assert.strictEqual(v.calibration, 'none (raw edge)'); assert.strictEqual(fs.readFileSync(FILE, 'utf8'), before);
  });
  console.log(`\ncollege-tests: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
