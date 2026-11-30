'use strict';
// Tests for picks-reconcile.js. Synthetic fixtures only (fake teams AAA/BBB/CCC/DDD, fake players, year 2099). No network.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const R = require('./picks-reconcile');
let n = 0, fail = 0;
const t = (name, fn) => { n++; try { fn(); console.log('ok', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e.message); } };

const SLUG = (sp, stat, who, line) => `astatc-${sp}-aaa-bbb-2099-01-01-${stat}-${who}-gte${line}`;
const pick = (o) => ({ gid: '900001', game: 'AAA @ BBB', date: '2099-01-01T18:00Z', t: Date.parse('2099-01-01T17:00Z'), player: 'Test Player A', pid: '1001', stat: 'recYds', line: 50, side: 'yes', entry: 0.5, score: 70, result: null, profit: null, ...o });
const nflSummary = (state, rows) => ({ header: { competitions: [{ status: { type: { state, completed: state === 'post' } } }] },
  boxscore: { players: [{ team: { abbreviation: 'AAA' }, statistics: [{ name: 'receiving', labels: ['REC', 'YDS', 'TD', 'TGTS'], athletes: rows.map(r => ({ athlete: { id: r.id, displayName: r.name }, stats: [String(r.rec), String(r.yds), String(r.td || 0), '9'] })) },
    { name: 'passing', labels: ['C/ATT', 'YDS', 'TD', 'INT'], athletes: [{ athlete: { id: '1009', displayName: 'Test Passer' }, stats: ['21/33', '240', '2', '1'] }] }] }] } });
const nbaSummary = (state, rows) => ({ header: { competitions: [{ status: { type: { state } } }] },
  boxscore: { players: [{ team: { abbreviation: 'CCC' }, statistics: [{ keys: ['minutes', 'points', 'rebounds', 'assists', 'threePointFieldGoalsMade-threePointFieldGoalsAttempted', 'blocks', 'steals', 'fouls'],
    athletes: rows.map(r => ({ athlete: { id: r.id, displayName: r.name }, didNotPlay: !!r.dnp, stats: r.dnp ? [] : [String(r.min || 30), String(r.pts), String(r.reb), String(r.ast), `${r.fg3 || 0}-8`, '1', '2', '3'] })) }] }] } });
const pmMarket = (slug, yes, no, status = 'MARKET_STATUS_RESOLVED') => ({ slug, status, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([String(yes), String(no)]) });

t('profitFor matches picks.js (NFL) and nba.js (NBA) setWinLoss formulas', () => {
  for (const e of [0.2, 0.5, 0.83]) {
    const nflWin = (1 - e) / e - 0.07 * (1 - e), nflLoss = -1 - 0.07 * (1 - e);
    const fee = 0.07 * e * (1 - e), nbaWin = (1 - e - fee) / e, nbaLoss = -(1 + fee / e);
    assert(Math.abs(R.profitFor(e, true) - nflWin) < 1e-6 && Math.abs(R.profitFor(e, true) - nbaWin) < 1e-6);
    assert(Math.abs(R.profitFor(e, false) - nflLoss) < 1e-6 && Math.abs(R.profitFor(e, false) - nbaLoss) < 1e-6);
  }
  assert.strictEqual(R.profitFor(null, true), 0); assert.strictEqual(R.profitFor(1, true), 0);
});
t('setFee: --fee changes the rate, rejects nonsense, and 0.07 is the default', () => {
  const d = R.profitFor(0.5, false); R.setFee(0.095); assert.ok(Math.abs(R.profitFor(0.5, false) - (-1 - 0.095 * 0.5)) < 1e-9); R.setFee(0.07); assert.strictEqual(R.profitFor(0.5, false), d);
  assert.throws(() => R.setFee('x')); assert.throws(() => R.setFee(0.9)); });
t('parsePmResolution: yes, no, void, resolving, open, non-binary', () => {
  assert.deepStrictEqual(R.parsePmResolution(pmMarket('s', 1, 0)).winner, 'yes');
  assert.deepStrictEqual(R.parsePmResolution(pmMarket('s', 0, 1)).winner, 'no');
  assert.strictEqual(R.parsePmResolution({ status: 'MARKET_STATUS_VOIDED' }).state, 'void');
  assert.strictEqual(R.parsePmResolution({ status: 'MARKET_STATUS_RESOLVING' }).state, 'pending');
  assert.strictEqual(R.parsePmResolution({ status: 'MARKET_STATUS_OPEN' }).state, 'unresolved');
  assert.strictEqual(R.parsePmResolution(pmMarket('s', 0.5, 0.5)).state, 'void');
  assert.strictEqual(R.parsePmResolution(null).state, 'unknown');
});
t('eventSlugFromPick', () => {
  assert.strictEqual(R.eventSlugFromPick({ slug: SLUG('nfl', 'recyd', 'tstpla', 50) }), 'nfl-aaa-bbb-2099-01-01');
  assert.strictEqual(R.eventSlugFromPick({ slug: 'nothing-here' }), null);
});
t('summaryIsFinal fails closed; box parsers read stats', () => {
  assert.strictEqual(R.summaryIsFinal({}), false); assert.strictEqual(R.summaryIsFinal(nflSummary('in', [])), false); assert.strictEqual(R.summaryIsFinal(nflSummary('post', [])), true);
  const nb = R.parseNflBox(nflSummary('post', [{ id: '1001', name: 'Test Player A', rec: 6, yds: 71, td: 1 }]));
  assert.strictEqual(nb.get('1001').stats.recYds, 71); assert.strictEqual(nb.get('1001').stats.td, 1); assert.strictEqual(nb.get('1009').stats.cmp, 21); assert.strictEqual(nb.get('1009').stats.att, 33);
  const bb = R.parseNbaBox(nbaSummary('post', [{ id: '2001', name: 'Test Guard', pts: 20, reb: 5, ast: 7, fg3: 3 }, { id: '2002', name: 'Test Bench', dnp: true }]));
  assert.strictEqual(bb.get('2001').stats.pra, 32); assert.strictEqual(bb.get('2001').stats.fg3, 3); assert.strictEqual(bb.get('2002').dnp, true);
});
t('truthFor: PM resolution wins; ESPN only when FINAL; never from a live box score', () => {
  const p = pick({});
  const live = { final: false, players: R.parseNflBox(nflSummary('in', [{ id: '1001', name: 'Test Player A', rec: 1, yds: 12 }])) };
  const fin = { final: true, players: R.parseNflBox(nflSummary('post', [{ id: '1001', name: 'Test Player A', rec: 5, yds: 64 }])) };
  assert.strictEqual(R.truthFor(p, null, live).result, null, 'live game must stay unverified');
  assert.match(R.truthFor(p, { state: 'unresolved' }, live).why, /not final/);
  assert.deepStrictEqual([R.truthFor(p, null, fin).result, R.truthFor(p, null, fin).source, R.truthFor(p, null, fin).final], ['win', 'espn-final', 64]);
  const pm = R.truthFor(p, { state: 'resolved', winner: 'no' }, fin);
  assert.deepStrictEqual([pm.result, pm.source, pm.conflict], ['loss', 'polymarket', 'espn-final-disagrees']);
  assert.strictEqual(R.truthFor(pick({ side: 'no' }), { state: 'resolved', winner: 'no' }, live).result, 'win', 'PM resolution counts even mid-feed');
  assert.strictEqual(R.truthFor(p, { state: 'void' }, fin).result, 'void');
  const byName = { final: true, players: R.parseNflBox(nflSummary('post', [{ id: '7777', name: 'Test Player A', rec: 2, yds: 20 }])) };
  assert.strictEqual(R.truthFor(p, null, byName).result, 'loss', 'falls back to name match');
  const dnp = { final: true, players: R.parseNbaBox(nbaSummary('post', [{ id: '1001', name: 'Test Player A', dnp: true }])) };
  assert.strictEqual(R.truthFor(pick({ stat: 'pts', line: 10 }), null, dnp).result, null, 'DNP without PM stays unverified');
  assert.strictEqual(R.truthFor(p, null, null).result, null);
});
t('compareOne', () => {
  assert.strictEqual(R.compareOne('win', { result: 'win' }), 'match');
  assert.strictEqual(R.compareOne('loss', { result: 'win' }), 'book-wrong');
  assert.strictEqual(R.compareOne(null, { result: 'win' }), 'book-ungraded');
  assert.strictEqual(R.compareOne('loss', { result: null }), 'book-graded-unverified');
  assert.strictEqual(R.compareOne(null, { result: null }), 'both-open');
});
t('indexBook: day window in America/Chicago, sport tagging, keys', () => {
  const rows = [pick({ slug: 'a-nfl-x', date: '2099-01-02T03:00Z' }), pick({ slug: 'b-nfl-x', date: '2099-01-03T18:00Z' }), { result: 'win' }];
  const m = R.indexBook(rows, 'nfl', '2099-01-01', '2099-01-02');
  assert.deepStrictEqual([...m.keys()], ['nfl|900001|a-nfl-x|yes'], '9 PM CT on Jan 1 counts as Jan 1; Jan 3 dropped; no-slug row dropped');
  assert.strictEqual(R.indexBook([pick({ gid: 'nba-55', slug: 's' })], 'nba').values().next().value.sport, 'nba');
});

// A synthetic two-book world: box graded mid-game (wrong), Mac right, Mac missing a game, one live game.
function world() {
  const S = (stat, who, line) => SLUG('nfl', stat, who, line);
  const a = pick({ slug: S('recyd', 'tstpla', 50) });                                            // truth win (64 yds)
  const b = pick({ slug: S('rec', 'tstpla', 6), stat: 'rec', line: 6, side: 'no' });            // truth win (5 rec)
  const c = pick({ gid: '900002', game: 'CCC @ DDD', slug: 'astatc-nfl-ccc-ddd-2099-01-01-recyd-tstplb-gte40', player: 'Test Player B', pid: '1002', line: 40 }); // Mac lacks this game
  const d = pick({ gid: '900003', game: 'AAA @ DDD', slug: 'astatc-nfl-aaa-ddd-2099-01-01-recyd-tstplc-gte30', player: 'Test Player C', pid: '1003', line: 30 }); // live game
  const nb = pick({ gid: 'nba-800001', game: 'CCC @ AAA', slug: 'astatc-nba-ccc-aaa-2099-01-01-pts-tstgrd-gte20', player: 'Test Guard', pid: '2001', stat: 'pts', line: 20, score: 91 });
  const box = [{ ...a, result: 'loss', profit: -1.035, final: 12, gradeSource: 'boxscore' }, { ...b, result: 'loss', profit: -1.035, gradeSource: 'boxscore' }, { ...c, result: 'win', profit: 0.965, gradeSource: 'polymarket' }, { ...d, result: 'loss', profit: -1.035, gradeSource: 'boxscore' }];
  const mac = [{ ...a, result: 'win', profit: 0.965 }, { ...b, result: null }];
  const boxNba = [{ ...nb, result: 'loss', profit: -1.035, gradeSource: 'boxscore' }], macNba = [{ ...nb, result: 'win', profit: 0.965, gradeSource: 'polymarket' }];
  const books = { box: new Map([...R.indexBook(box, 'nfl'), ...R.indexBook(boxNba, 'nba')]), mac: new Map([...R.indexBook(mac, 'nfl'), ...R.indexBook(macNba, 'nba')]) };
  const truth = new Map([[R.keyOf(a, 'nfl'), { result: 'win', source: 'espn-final', final: 64 }], [R.keyOf(b, 'nfl'), { result: 'win', source: 'polymarket', final: 5 }],
    [R.keyOf(c, 'nfl'), { result: 'win', source: 'polymarket', final: 55 }], [R.keyOf(d, 'nfl'), { result: null, why: 'game not final; PM unresolved' }], [R.keyOf(nb, 'nba'), { result: 'win', source: 'polymarket', final: 24 }]]);
  return { books, truth, a, b, c, d, nb };
}
t('reconcile: who is right on each disagreement, unverified, missing-in-Mac', () => {
  const { books, truth } = world(); const r = R.reconcile(books, truth);
  assert.strictEqual(r.summary.overlap, 3); assert.strictEqual(r.summary.disagreements, 3);
  assert.deepStrictEqual(r.summary.mismatchWho, { nfl: { 'mac-right': 1, neither: 1 }, nba: { 'mac-right': 1 } });
  assert.strictEqual(r.summary.unverified, 1); assert.strictEqual(r.summary.unverifiedGradedByABook, 1);
  assert.strictEqual(r.summary.boxWrong, 3); assert.strictEqual(r.summary.macWrong, 0); assert.strictEqual(r.summary.macUngradedButFinal, 1);
  assert.deepStrictEqual(r.summary.missingInMac, { total: 2, nfl: 2, nba: 0 });
  assert.strictEqual(r.truthRecord.total.n, 4); assert.strictEqual(r.truthRecord.total.w, 4);
  assert.strictEqual(r.truthRecord.bySport.nba.units, +R.profitFor(0.5, true).toFixed(2));
  assert.ok(r.truthRecord.byScore['90+'] && r.truthRecord.byScore['65-74']);
  assert.strictEqual(r.boxRecord.total.w, 1, 'box record is what the box stored'); assert.strictEqual(r.macRecord.total.w, 2);
});
t('backfillNfl: adds only missing NFL picks, graded from truth, and regrades ungraded Mac picks; never invents a grade', () => {
  const { books, truth, c, d, b } = world(); const bf = R.backfillNfl(books, truth);
  assert.deepStrictEqual(bf.add.map(p => p.slug).sort(), [c.slug, d.slug].sort());
  const pc = bf.add.find(p => p.slug === c.slug), pd = bf.add.find(p => p.slug === d.slug);
  assert.deepStrictEqual([pc.result, pc.gradeSource, pc.finalGame, pc.pmWinner, pc.final, pc.reconciled], ['win', 'polymarket', true, 'yes', 55, true]);
  assert.strictEqual(pc.profit, R.profitFor(0.5, true)); assert.ok(!('sport' in pc), 'sport tag not written into picks.json rows');
  assert.deepStrictEqual([pd.result, pd.profit, pd.gradeSource], [null, null, undefined], 'live game stays ungraded');
  assert.deepStrictEqual(bf.regrade.map(p => [p.slug, p.result, p.pmWinner]), [[b.slug, 'win', 'no']]);
  assert.deepStrictEqual(R.backfillNfl(books, truth, { gids: ['900003'] }).add.map(p => p.slug), [d.slug], 'gid filter');
});
t('correctionsFor (dry run): fixes wrong grades, fills ungraded, stamps confirmed unflagged box-score grades, lists unverified; book untouched', () => {
  const { books, truth, a, b, d } = world(); const before = JSON.stringify([...books.box.values()]);
  const ok = pick({ gid: '900009', slug: 'astatc-nfl-aaa-bbb-2099-01-01-rec-tstplz-gte2', stat: 'rec', line: 2, result: 'win', profit: 0.9, gradeSource: 'boxscore' });
  books.box.set(R.keyOf(ok, 'nfl'), { ...ok, sport: 'nfl' }); truth.set(R.keyOf(ok, 'nfl'), { result: 'win', source: 'espn-final', final: 4 });
  const c = R.correctionsFor(books.box, truth);
  assert.deepStrictEqual(c.fix.map(x => [x.key, x.was, x.row.result]).sort(), [[R.keyOf(a, 'nfl'), 'loss', 'win'], [R.keyOf(b, 'nfl'), 'loss', 'win'], ['nba|nba-800001|astatc-nba-ccc-aaa-2099-01-01-pts-tstgrd-gte20|yes', 'loss', 'win']].sort());
  assert.ok(c.fix.every(x => x.row.finalGame === true && x.row.reconciled === true));
  assert.deepStrictEqual(c.stamp.map(x => [x.row.finalGame, x.row.final, x.row.result]), [[true, 4, 'win']]);
  assert.deepStrictEqual(c.unverifiedGraded.map(x => x.key), [R.keyOf(d, 'nfl')]); assert.strictEqual(c.fill.length, 0);
  books.box.delete(R.keyOf(ok, 'nfl')); assert.strictEqual(JSON.stringify([...books.box.values()]), before);
});
t('applyTruth: espn-final grades are stamped finalGame and boxscore; void -> 0 units', () => {
  const p = pick({ sport: 'nfl', result: 'loss', profit: -1, gradeSource: 'boxscore', gradedAt: 1 });
  const g = R.applyTruth(p, { result: 'win', source: 'espn-final', final: 70 });
  assert.deepStrictEqual([g.result, g.gradeSource, g.finalGame, g.final, 'gradedAt' in g, 'pmWinner' in g], ['win', 'boxscore', true, 70, false, false]);
  const v = R.applyTruth(p, { result: 'void', source: 'polymarket' }); assert.deepStrictEqual([v.result, v.profit], ['void', 0]);
});
t('record: voids are pushes; buckets by score', () => {
  const r = R.record([{ sport: 'nfl', score: 92, result: 'win', profit: 1 }, { sport: 'nfl', score: 66, result: 'loss', profit: -1 }, { sport: 'nba', score: 66, result: 'void', profit: 0 }]);
  assert.deepStrictEqual([r.total.w, r.total.l, r.total.p, r.total.units], [1, 1, 1, 0]);
  assert.strictEqual(r.byScore['90+'].w, 1); assert.strictEqual(r.byScore['65-74'].p, 1); assert.strictEqual(r.bySportScore.nba['65-74'].n, 0);
});
t('CLI end-to-end offline from a synthetic cache; writes only to --out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prc-')), cache = path.join(dir, 'cache'), out = path.join(dir, 'out'); fs.mkdirSync(cache);
  const S1 = SLUG('nfl', 'recyd', 'tstpla', 50), S2 = 'astatc-nfl-ccc-ddd-2099-01-01-recyd-tstplb-gte40';
  const box = [pick({ slug: S1, result: 'loss', profit: -1, final: 10, gradeSource: 'boxscore' }), pick({ gid: '900002', game: 'CCC @ DDD', slug: S2, player: 'Test Player B', pid: '1002', line: 40, result: null })];
  const mac = [pick({ slug: S1, result: 'win', profit: 0.965 })];
  fs.writeFileSync(path.join(dir, 'box.json'), JSON.stringify(box)); fs.writeFileSync(path.join(dir, 'mac.json'), JSON.stringify(mac)); fs.writeFileSync(path.join(dir, 'empty.json'), '[]');
  fs.writeFileSync(path.join(cache, 'espn-nfl-900001.json'), JSON.stringify(nflSummary('post', [{ id: '1001', name: 'Test Player A', rec: 5, yds: 64 }])));
  fs.writeFileSync(path.join(cache, 'espn-nfl-900002.json'), JSON.stringify(nflSummary('post', [{ id: '1002', name: 'Test Player B', rec: 3, yds: 22 }])));
  fs.writeFileSync(path.join(cache, 'pm-nfl-aaa-bbb-2099-01-01.json'), JSON.stringify({ event: { markets: [pmMarket(S1, 1, 0)] } }));
  fs.writeFileSync(path.join(cache, 'pm-nfl-ccc-ddd-2099-01-01.json'), JSON.stringify({ event: { markets: [pmMarket(S2, 0, 1, 'MARKET_STATUS_OPEN')] } }));
  const o = cp.execFileSync(process.execPath, [path.join(__dirname, 'picks-reconcile.js'), '--box-nfl', path.join(dir, 'box.json'), '--box-nba', path.join(dir, 'empty.json'), '--mac-nfl', path.join(dir, 'mac.json'),
    '--from', '2099-01-01', '--to', '2099-01-01', '--out', out, '--cache', cache, '--offline'], { encoding: 'utf8' });
  assert.match(o, /Truth/);
  const rep = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  assert.strictEqual(rep.truth.total.w, 1); assert.strictEqual(rep.truth.total.l, 1, 'open PM market on a final game falls back to ESPN final');
  assert.strictEqual(rep.summary.boxWrong, 1); assert.deepStrictEqual(rep.summary.mismatchWho, { nfl: { 'mac-right': 1 }, nba: {} });
  const bf = JSON.parse(fs.readFileSync(path.join(out, 'backfill-nfl.json'), 'utf8')); assert.deepStrictEqual(bf.map(p => [p.slug, p.result, p.gradeSource]), [[S2, 'loss', 'boxscore']]);
  for (const f of ['truth.json', 'mismatches.json', 'unverified.json', 'regrade-nfl.json', 'report.txt']) assert.ok(fs.existsSync(path.join(out, f)), f);
  assert.ok(!fs.existsSync(path.join(__dirname, 'data', 'picks.json')) || fs.statSync(path.join(__dirname, 'data', 'picks.json')).mtimeMs < Date.now() - 60e3);
  fs.rmSync(dir, { recursive: true, force: true });
});
t('the script never writes into data/ and has no POST/order calls', () => {
  const src = fs.readFileSync(path.join(__dirname, 'picks-reconcile.js'), 'utf8');
  assert.ok(!/method:\s*['"]POST/i.test(src) && !/\/v1\/order/.test(src) && !/['"]data['"]\s*,/.test(src) && !/config\.json/.test(src));
});
console.log(`${n - fail}/${n} passed`); if (fail) process.exit(1);
