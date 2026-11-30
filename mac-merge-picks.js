'use strict';
// mac-merge-picks.js: merge reconciled NFL backfill/grade rows into data/picks.json WITHOUT overwriting or dropping anything.
//  - match on the pick key (row.key, else `${gid}|${slug}|${side}`)
//  - a key the file lacks -> appended;  an existing UNGRADED row -> only its grade fields are filled;  an existing graded row -> never touched
//  - backs up data/picks.json and data/nba-picks.json first; writes via temp file + fsync + rename (atomic); re-reads before the rename and
//    re-merges if another writer changed the file meanwhile (gives up, changing nothing, if it keeps changing)
//  - REFUSES while the board answers on localhost:PORT: picks.js keeps the NFL log in memory and rewrites picks.json every 5 s,
//    so a merge under a running board is silently undone. Stop the board first (see the README), merge, then start it.
// Usage: node mac-merge-picks.js --data DIR --add FILE [--add FILE ...] [--dry-run] [--port 8787]
const fs = require('fs'), path = require('path'), crypto = require('crypto'), net = require('net');

const GRADE_FIELDS = ['result', 'profit', 'final', 'gradeSource', 'finalGame', 'pmWinner', 'pmStatus', 'reconciled', 'gradedAt'];
const keyOf = r => r && (r.key || `${r.gid}|${r.slug}|${r.side}`);
const isGraded = r => r && r.result != null && r.result !== '';
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const stats = rows => ({ rows: rows.length, graded: rows.filter(isGraded).length, ungraded: rows.filter(r => !isGraded(r)).length });

// Pure merge. Returns { rows, added, filled, keptGraded, conflicts, skippedUngraded }. Never mutates inputs.
function mergeRows(existing, incoming) {
  const rows = existing.map(r => ({ ...r })), idx = new Map();
  rows.forEach((r, i) => { const k = keyOf(r); if (!idx.has(k)) idx.set(k, i); });
  const out = { added: 0, filled: 0, keptGraded: 0, conflicts: [], skippedUngraded: 0 };
  for (const inc of incoming) {
    if (!inc || !inc.slug || inc.gid == null || !inc.side) continue;
    const { sport, ...row } = inc; const k = keyOf(row);
    if (!idx.has(k)) { rows.push({ ...row, key: row.key || k }); idx.set(k, rows.length - 1); out.added++; continue; }
    const cur = rows[idx.get(k)];
    if (isGraded(cur)) { out.keptGraded++; if (isGraded(row) && row.result !== cur.result) out.conflicts.push({ key: k, file: cur.result, incoming: row.result }); continue; }
    if (!isGraded(row)) { out.skippedUngraded++; continue; }
    for (const f of GRADE_FIELDS) if (f in row) cur[f] = row[f];
    out.filled++;
  }
  return { rows, ...out };
}
// Safety proof: every existing row is still present, graded rows are byte-identical, only grade fields changed on ungraded rows.
function verifyNoLoss(before, after) {
  if (after.length < before.length) throw new Error('row count went down');
  for (let i = 0; i < before.length; i++) {
    const b = before[i], a = after[i];
    if (keyOf(a) !== keyOf(b)) throw new Error(`row ${i} moved or dropped`);
    if (isGraded(b)) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`graded row ${keyOf(b)} changed`); continue; }
    for (const f of Object.keys(b)) if (!GRADE_FIELDS.includes(f) && JSON.stringify(a[f]) !== JSON.stringify(b[f])) throw new Error(`non-grade field ${f} changed on ${keyOf(b)}`);
  }
  return true;
}
function atomicWrite(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.merge-${process.pid}-${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o644); try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { const st = fs.statSync(file); fs.chmodSync(tmp, st.mode & 0o777); } catch {}
  fs.renameSync(tmp, file);
}
const portOpen = (port, host = '127.0.0.1') => new Promise(res => { const s = net.connect({ port, host }); s.setTimeout(1500);
  s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); s.on('timeout', () => { s.destroy(); res(false); }); });

// One merge pass with optimistic concurrency. hooks.beforeCommit (tests only) runs after the merge is computed, before the re-read.
async function mergeFile(file, incoming, o = {}) {
  const hooks = o.hooks || {}; const tries = o.tries || 3;
  for (let attempt = 1; attempt <= tries; attempt++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]', before = JSON.parse(text);
    if (!Array.isArray(before)) throw new Error(`${file} is not a JSON array`);
    const m = mergeRows(before, incoming); verifyNoLoss(before, m.rows);
    const next = JSON.stringify(m.rows);
    if (hooks.beforeCommit) await hooks.beforeCommit(attempt);
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '[]';
    if (sha(now) !== sha(text)) { if (o.log) o.log(`  ${path.basename(file)} changed while merging (attempt ${attempt}); re-merging`); continue; }
    if (!o.dryRun && (m.added || m.filled)) atomicWrite(file, next);
    return { attempt, before: { ...stats(before), sha256: sha(text) }, after: { ...stats(m.rows), sha256: o.dryRun || !(m.added || m.filled) ? sha(text) : sha(next) }, wouldBe: sha(next),
      added: m.added, filled: m.filled, keptGraded: m.keptGraded, skippedUngraded: m.skippedUngraded, conflicts: m.conflicts, wrote: !o.dryRun && !!(m.added || m.filled) };
  }
  throw new Error(`${file} kept changing during ${tries} merge attempts; nothing written. Is the board still running?`);
}
function backup(dataDir, ts) {
  const out = [];
  for (const f of ['picks.json', 'nba-picks.json']) { const p = path.join(dataDir, f); if (!fs.existsSync(p)) continue; const b = `${p}.bak-merge-${ts}`;
    fs.copyFileSync(p, b, fs.constants.COPYFILE_EXCL); if (sha(fs.readFileSync(p)) !== sha(fs.readFileSync(b))) throw new Error('backup did not verify'); out.push(b); }
  return out;
}
function stamp(d = new Date()) { const z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, "0")}`; }

async function main(argv = process.argv.slice(2), log = console.log) {
  const o = { add: [] };
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a === '--add') o.add.push(argv[++i]); else if (a === '--data') o.data = argv[++i]; else if (a === '--port') o.port = +argv[++i];
    else if (a === '--dry-run') o.dry = true; else if (a === '--skip-board-check') o.skipBoard = true; else throw new Error(`unknown arg ${a}`); }
  const data = path.resolve(o.data || path.join(__dirname, 'data')), file = path.join(data, 'picks.json'), port = o.port || 8787;
  if (!o.add.length) throw new Error('need at least one --add FILE');
  if (!o.skipBoard && await portOpen(port)) throw new Error(`the board is answering on localhost:${port}. Stop it first (launchctl bootout gui/$(id -u)/com.edgeboard.server); a running board rewrites picks.json from memory every 5 s and would undo this merge.`);
  const incoming = o.add.flatMap(f => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (!Array.isArray(j)) throw new Error(`${f} is not an array`); return j; });
  log(`incoming rows: ${incoming.length} from ${o.add.length} file(s)`);
  const backups = o.dry ? [] : backup(data, stamp()); backups.forEach(b => log(`backup ${b}`));
  const nbaFile = path.join(data, 'nba-picks.json'), nbaBefore = fs.existsSync(nbaFile) ? sha(fs.readFileSync(nbaFile)) : null;
  const r = await mergeFile(file, incoming, { dryRun: o.dry, log });
  log(`picks.json before: ${r.before.rows} rows (${r.before.graded} graded, ${r.before.ungraded} ungraded) sha256 ${r.before.sha256}`);
  log(`picks.json after:  ${r.after.rows} rows (${r.after.graded} graded, ${r.after.ungraded} ungraded) sha256 ${r.after.sha256}${o.dry ? ` (dry run; would be ${r.wouldBe})` : ''}`);
  log(`added ${r.added}, filled ${r.filled} ungraded, left ${r.keptGraded} already-graded rows alone (${r.conflicts.length} disagree with incoming), skipped ${r.skippedUngraded} ungraded incoming`);
  if (nbaBefore) log(`nba-picks.json not modified, sha256 ${nbaBefore}`);
  return { ...r, backups };
}
module.exports = { mergeRows, verifyNoLoss, mergeFile, atomicWrite, backup, keyOf, main, GRADE_FIELDS };
if (require.main === module) main().catch(e => { console.error('ABORT:', e.message); process.exit(1); });
