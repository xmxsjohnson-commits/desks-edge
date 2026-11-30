'use strict';
// Tests for mac-merge-picks.js. Synthetic rows only (fake teams, year 2099). Uses temp dirs; no real data, no network beyond a local test socket.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), cp = require('child_process');
const M = require('./mac-merge-picks');
let n = 0, fail = 0; const q = []; const T = (name, fn) => q.push([name, fn]);
const row = (i, o) => ({ key: `900001|astatc-nfl-aaa-bbb-2099-01-01-recyd-tst${i}-gte50|yes`, gid: '900001', slug: `astatc-nfl-aaa-bbb-2099-01-01-recyd-tst${i}-gte50`, side: 'yes', stat: 'recYds', line: 50, entry: 0.4, score: 70, t: 1, result: null, profit: null, final: null, ...o });
const g = (i, res, o) => row(i, { result: res, profit: res === 'win' ? 1.43 : -1.04, final: res === 'win' ? 60 : 20, gradeSource: 'polymarket', finalGame: true, pmWinner: res === 'win' ? 'yes' : 'no', reconciled: true, ...o });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mmerge-')); return d; };
const put = (d, f, v) => fs.writeFileSync(path.join(d, f), JSON.stringify(v));
const get = (d, f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));

T('adds missing rows, fills only ungraded rows, never touches graded rows', () => {
  const ex = [g(1, 'loss'), row(2), row(3, { lastPre: 0.41 })], inc = [g(1, 'win'), g(2, 'win'), g(3, 'loss', { sport: 'nfl' }), g(4, 'win'), row(5)];
  const m = M.mergeRows(ex, inc);
  assert.deepStrictEqual([m.added, m.filled, m.keptGraded, m.skippedUngraded, m.conflicts.length], [2, 2, 1, 0, 1]);
  assert.deepStrictEqual(m.rows[0], ex[0], 'graded row byte-identical even when incoming disagrees');
  assert.strictEqual(m.rows[1].result, 'win'); assert.strictEqual(m.rows[2].result, 'loss'); assert.strictEqual(m.rows[2].lastPre, 0.41, 'non-grade fields kept');
  assert.ok(!('sport' in m.rows[2]) && !m.rows.some(r => 'sport' in r)); assert.deepStrictEqual(m.rows.slice(3).map(r => r.slug), [row(4).slug, row(5).slug]);
  assert.strictEqual(ex[1].result, null, 'inputs not mutated'); assert.ok(M.verifyNoLoss(ex, m.rows));
});
T('matches on key, or gid|slug|side when a row has no key; ignores junk incoming rows', () => {
  const { key, ...nokey } = row(7); const m = M.mergeRows([nokey], [g(7, 'win'), { result: 'win' }, null]);
  assert.deepStrictEqual([m.added, m.filled, m.rows.length, m.rows[0].result], [0, 1, 1, 'win']);
});
T('verifyNoLoss rejects drops, reorders, graded edits and non-grade edits', () => {
  const b = [g(1, 'win'), row(2)];
  assert.throws(() => M.verifyNoLoss(b, [b[0]]), /went down/); assert.throws(() => M.verifyNoLoss(b, [b[1], b[0]]), /moved/);
  assert.throws(() => M.verifyNoLoss(b, [{ ...b[0], result: 'loss' }, b[1]]), /graded row/); assert.throws(() => M.verifyNoLoss(b, [b[0], { ...b[1], line: 60 }]), /non-grade field line/);
});
T('CLI: backs up both files, writes atomically, prints counts and hashes, idempotent; nba-picks.json untouched', async () => {
  const d = tmp(); put(d, 'picks.json', [g(1, 'win'), row(2)]); put(d, 'nba-picks.json', [{ gid: 'nba-1', slug: 's', side: 'yes', result: 'win' }]); put(d, 'add.json', [g(2, 'loss'), g(3, 'win')]);
  const nbaBefore = fs.readFileSync(path.join(d, 'nba-picks.json'), 'utf8'); const lines = [];
  const r = await M.main(['--data', d, '--add', path.join(d, 'add.json'), '--skip-board-check'], s => lines.push(s));
  assert.strictEqual(r.backups.length, 2); for (const b of r.backups) assert.ok(fs.existsSync(b));
  assert.deepStrictEqual(get(d, 'picks.json').map(x => x.result), ['win', 'loss', 'win']);
  assert.ok(lines.some(l => /before: 2 rows \(1 graded, 1 ungraded\) sha256 [0-9a-f]{64}/.test(l)) && lines.some(l => /after:  3 rows \(3 graded, 0 ungraded\)/.test(l)));
  assert.strictEqual(fs.readFileSync(path.join(d, 'nba-picks.json'), 'utf8'), nbaBefore);
  assert.deepStrictEqual(fs.readdirSync(d).filter(f => f.endsWith('.tmp')), [], 'no temp file left');
  const again = await M.main(['--data', d, '--add', path.join(d, 'add.json'), '--skip-board-check'], () => {});
  assert.deepStrictEqual([again.added, again.filled, again.wrote], [0, 0, false], 'second run is a no-op');
});
T('dry run changes nothing and makes no backup', async () => {
  const d = tmp(); put(d, 'picks.json', [row(2)]); put(d, 'add.json', [g(2, 'win')]); const before = fs.readFileSync(path.join(d, 'picks.json'), 'utf8');
  const r = await M.main(['--data', d, '--add', path.join(d, 'add.json'), '--dry-run', '--skip-board-check'], () => {});
  assert.strictEqual(r.filled, 1); assert.strictEqual(fs.readFileSync(path.join(d, 'picks.json'), 'utf8'), before); assert.strictEqual(fs.readdirSync(d).filter(f => /bak-merge/.test(f)).length, 0);
});
T('concurrent append between read and rename: detected, re-merged, the appended row survives', async () => {
  const d = tmp(), f = path.join(d, 'picks.json'); put(d, 'picks.json', [row(1)]);
  const r = await M.mergeFile(f, [g(1, 'win'), g(2, 'loss')], { hooks: { beforeCommit: a => { if (a === 1) { const cur = JSON.parse(fs.readFileSync(f, 'utf8')); cur.push(row(9, { t: 2 })); fs.writeFileSync(f, JSON.stringify(cur)); } } } });
  assert.strictEqual(r.attempt, 2); const out = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepStrictEqual(out.map(x => x.slug), [row(1).slug, row(9).slug, row(2).slug]); assert.strictEqual(out[0].result, 'win');
});
T('concurrent append from a separate process (real race) is never lost', async () => {
  const d = tmp(), f = path.join(d, 'picks.json'); put(d, 'picks.json', Array.from({ length: 50 }, (_, i) => row(100 + i)));
  const writer = `const fs=require('fs');const f=${JSON.stringify(f)};const a=JSON.parse(fs.readFileSync(f,'utf8'));a.push(${JSON.stringify(row(999))});fs.writeFileSync(f,JSON.stringify(a));`;
  const r = await M.mergeFile(f, [g(100, 'win'), g(1, 'win')], { hooks: { beforeCommit: a => { if (a === 1) cp.execFileSync(process.execPath, ['-e', writer]); } } });
  const out = JSON.parse(fs.readFileSync(f, 'utf8')); assert.ok(out.some(x => x.slug === row(999).slug), 'appended row kept'); assert.strictEqual(out.length, 52); assert.strictEqual(r.attempt, 2);
});
T('a file that keeps changing aborts with nothing written', async () => {
  const d = tmp(), f = path.join(d, 'picks.json'); put(d, 'picks.json', [row(1)]); let k = 0;
  await assert.rejects(M.mergeFile(f, [g(1, 'win')], { hooks: { beforeCommit: () => { const cur = JSON.parse(fs.readFileSync(f, 'utf8')); cur.push(row(500 + k++)); fs.writeFileSync(f, JSON.stringify(cur)); } } }), /kept changing/);
  assert.ok(JSON.parse(fs.readFileSync(f, 'utf8')).every(x => x.result === null), 'no grade written');
});
T('refuses while something answers on the board port; no backup, no write', async () => {
  const srv = http.createServer((q, s) => s.end('ok')); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  const d = tmp(); put(d, 'picks.json', [row(1)]); put(d, 'add.json', [g(1, 'win')]);
  await assert.rejects(M.main(['--data', d, '--add', path.join(d, 'add.json'), '--port', String(port)], () => {}), /board is answering/);
  srv.close(); assert.strictEqual(get(d, 'picks.json')[0].result, null); assert.strictEqual(fs.readdirSync(d).filter(f => /bak-merge/.test(f)).length, 0);
});
T('a running picks.js-style writer (memory flush every 5 s) undoes a file merge: why the board must be stopped', async () => {
  const d = tmp(), f = path.join(d, 'picks.json'); put(d, 'picks.json', [row(1)]);
  const mem = JSON.parse(fs.readFileSync(f, 'utf8'));            // what a running board holds in memory since boot
  await M.mergeFile(f, [g(1, 'win'), g(2, 'win')]);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).length, 2);
  fs.writeFileSync(f, JSON.stringify(mem));                       // its next dirty flush
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).length, 1, 'merge lost');
});
(async () => { for (const [name, fn] of q) { n++; try { await fn(); console.log('ok', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e.message); } }
  console.log(`mac-merge-tests: ${n - fail}/${n} passed`); process.exit(fail ? 1 : 0); })();
