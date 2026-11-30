'use strict';
// picks-reconcile.js: read-only reconcile of two pick books (e.g. the Mac's picks.json + nba-picks.json vs the box's full log)
// against the truth: Polymarket US market resolution first, else the ESPN box score of a game ESPN marks FINAL.
// Never grades from a game that is not final. Never writes into data/. Network: public GETs only (ESPN, Polymarket gateway).
// Usage: node picks-reconcile.js --box-nfl F --box-nba F --mac-nfl F --mac-nba F [--from YYYY-MM-DD] [--to YYYY-MM-DD]
//          --out DIR [--cache DIR] [--offline] [--corrections box|mac] [--fee 0.07]   (dry run: corrections-<book>.json, nothing applied)
// Outputs in DIR: truth.json, mismatches.json, unverified.json, backfill-nfl.json, report.json, report.txt
const fs = require('fs');
const path = require('path');

const ESPN = { nfl: 'https://site.api.espn.com/apis/site/v2/sports/football/nfl', nba: 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba' };
const PM = 'https://gateway.polymarket.us';
const SCORE_BUCKETS = [['90+', 90, Infinity], ['85-89', 85, 90], ['80-84', 80, 85], ['75-79', 75, 80], ['65-74', 65, 75], ['under 65', -Infinity, 65]];

const chiDay = t => { const d = new Date(t); return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); };
const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const sportOf = (p, dflt) => (p && (p.sport === 'nba' || p.sport === 'nfl')) ? p.sport : /^nba/i.test(String((p && (p.gid || p.slug)) || '')) ? 'nba' : (dflt || 'nfl');
const espnId = (gid) => String(gid || '').replace(/^nba-/, '');
const keyOf = (p, sport) => `${sportOf(p, sport)}|${p.gid}|${p.slug}|${p.side}`;
const pickDay = p => chiDay(p.date != null ? p.date : p.t);

// One fee formula for both sports (picks.js and nba.js agree per $1 staked): fee = FEE * (1 - entry). FEE = 0.07 (measured on real fills);
// --fee overrides it for a book whose code still uses another rate, so corrected rows match that book's own profit math.
let FEE = 0.07;
const setFee = f => { const x = +f; if (!(x >= 0 && x < 0.5)) throw new Error('bad --fee'); FEE = x; };
function profitFor(entry, won) {
  const e = +entry; if (!Number.isFinite(e) || e <= 0 || e >= 1) return 0;
  const fee = FEE * (1 - e);
  return +((won ? (1 - e) / e : -1) - fee).toFixed(6);
}

function parseJsonArr(v) { if (Array.isArray(v)) return v; if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; } } return null; }
// Same rules as picks.js parsePmResolution.
function parsePmResolution(m) {
  if (!m || typeof m !== 'object') return { state: 'unknown' };
  const status = String(m.status || m.marketStatus || '').toUpperCase();
  if (/VOID|CANCELLED|CANCELED|INVALID|REFUNDED/.test(status)) return { state: 'void', status };
  if (!(status === 'MARKET_STATUS_RESOLVED' || m.resolved === true)) return { state: status === 'MARKET_STATUS_RESOLVING' ? 'pending' : 'unresolved', status: status || null };
  const nums = (parseJsonArr(m.outcomePrices) || []).map(Number);
  if (nums.length < 2 || !nums.every(Number.isFinite)) return { state: 'pending', status };
  const lab = (parseJsonArr(m.outcomes) || ['Yes', 'No']).map(x => String(x).toLowerCase());
  let yi = lab.indexOf('yes'), ni = lab.indexOf('no'); if (yi < 0) yi = 0; if (ni < 0) ni = 1;
  if (nums[yi] >= 0.99 && nums[ni] <= 0.01) return { state: 'resolved', winner: 'yes', status };
  if (nums[ni] >= 0.99 && nums[yi] <= 0.01) return { state: 'resolved', winner: 'no', status };
  return { state: 'void', status, reason: 'non-binary payout' };
}
function eventSlugFromPick(p) { const m = String((p && p.slug) || '').match(/(?:^|-)((?:nfl|nba)-[a-z0-9]+-[a-z0-9]+-\d{4}-\d{2}-\d{2})/i); return m ? m[1].toLowerCase() : null; }

// ESPN summary -> { final, players: Map(id -> {name, stats}) }. final requires status state 'post' or completed (fail closed).
function summaryIsFinal(sum) { const t = sum && sum.header && sum.header.competitions && sum.header.competitions[0] && sum.header.competitions[0].status && sum.header.competitions[0].status.type; return !!(t && (t.state === 'post' || t.completed === true)); }
const NFL_CAT = { passing: { 'C/ATT': 'cmpAtt', YDS: 'passYds', TD: 'passTD', INT: 'int' }, rushing: { CAR: 'car', YDS: 'rushYds', TD: 'rushTD' }, receiving: { REC: 'rec', YDS: 'recYds', TD: 'recTD', TGTS: 'tgt' } };
function parseNflBox(sum) {
  const out = new Map();
  for (const tb of (sum && sum.boxscore && sum.boxscore.players) || []) for (const cat of tb.statistics || []) {
    const map = NFL_CAT[cat.name]; if (!map) continue;
    for (const a of cat.athletes || []) {
      const id = String((a.athlete || {}).id); let p = out.get(id);
      if (!p) { p = { id, name: (a.athlete || {}).displayName || '', stats: { passYds: 0, passTD: 0, int: 0, cmp: 0, att: 0, rushYds: 0, car: 0, rushTD: 0, recYds: 0, rec: 0, recTD: 0, tgt: 0 } }; out.set(id, p); }
      (cat.labels || []).forEach((lab, i) => { const k = map[lab]; if (!k) return; if (k === 'cmpAtt') { const [c, t] = String(a.stats[i]).split('/'); p.stats.cmp = num(c); p.stats.att = num(t); } else p.stats[k] = num(a.stats[i]); });
    }
  }
  for (const p of out.values()) p.stats.td = p.stats.rushTD + p.stats.recTD;
  return out;
}
function parseNbaBox(sum) {
  const out = new Map();
  for (const t of (sum && sum.boxscore && sum.boxscore.players) || []) {
    const st = (t.statistics || [])[0]; if (!st) continue; const k = st.keys || [];
    for (const a of st.athletes || []) {
      const s = a.stats || [], v = n => s[k.indexOf(n)];
      const stats = { min: num(v('minutes')), pts: num(v('points')), reb: num(v('rebounds')), ast: num(v('assists')), fg3: num(String(v('threePointFieldGoalsMade-threePointFieldGoalsAttempted') || '0').split('-')[0]), blk: num(v('blocks')), stl: num(v('steals')) };
      stats.pra = stats.pts + stats.reb + stats.ast;
      out.set(String((a.athlete || {}).id), { id: String((a.athlete || {}).id), name: (a.athlete || {}).displayName || '', dnp: !!a.didNotPlay, stats });
    }
  }
  return out;
}
const normName = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, '').replace(/[^a-z]/g, '');
function findPlayer(players, pick) {
  if (!players) return null;
  if (pick.pid != null && players.has(String(pick.pid))) return players.get(String(pick.pid));
  const want = normName(pick.player); if (!want) return null;
  for (const p of players.values()) if (normName(p.name) === want) return p;
  return null;
}

// Truth for one pick. pm: parsed resolution or null; game: { final, players } or null.
// Returns { result: 'win'|'loss'|'void'|null, source, final, why }.
function truthFor(pick, pm, game) {
  const bp = game && game.final ? findPlayer(game.players, pick) : null;
  const finalStat = bp && bp.stats && bp.stats[pick.stat] != null ? bp.stats[pick.stat] : null;
  if (pm && pm.state === 'resolved') {
    const out = { result: pick.side === pm.winner ? 'win' : 'loss', source: 'polymarket', final: finalStat };
    if (finalStat != null) { const hit = finalStat >= pick.line; const boxWin = pick.side === 'yes' ? hit : !hit; if ((out.result === 'win') !== boxWin) out.conflict = 'espn-final-disagrees'; }
    return out;
  }
  if (pm && pm.state === 'void') return { result: 'void', source: 'polymarket', final: finalStat };
  if (game && game.final && bp && finalStat != null && !bp.dnp) {
    const hit = finalStat >= pick.line, won = pick.side === 'yes' ? hit : !hit;
    return { result: won ? 'win' : 'loss', source: 'espn-final', final: finalStat };
  }
  const why = !game ? 'no ESPN summary' : !game.final ? 'game not final' : !bp ? 'player not in final box score' : bp.dnp ? 'player DNP, market not resolved' : 'stat missing';
  return { result: null, source: null, final: null, why: pm ? `${why}; PM ${pm.state}` : `${why}; no PM market` };
}

// Index a book (array of picks) by key, dropping rows outside [from, to] (America/Chicago game day).
function indexBook(rows, sport, from, to) {
  const m = new Map();
  for (const p of rows || []) { if (!p || !p.slug) continue; const d = pickDay(p); if (from && d && d < from) continue; if (to && d && d > to) continue; m.set(keyOf(p, sport), { ...p, sport: sportOf(p, sport) }); }
  return m;
}
const graded = r => r === 'win' || r === 'loss';
// Compare one book's result against truth. Returns 'match' | 'book-wrong' | 'book-ungraded' | 'book-graded-unverified' | 'both-open' | 'void-…'.
function compareOne(bookResult, truth) {
  const b = graded(bookResult) ? bookResult : bookResult === 'void' ? 'void' : null, t = truth.result;
  if (t == null) return b == null ? 'both-open' : 'book-graded-unverified';
  if (b == null) return 'book-ungraded';
  return b === t ? 'match' : 'book-wrong';
}

function agg(xs) { const n = xs.length, w = xs.filter(p => p.result === 'win').length, units = xs.reduce((s, p) => s + (+p.profit || 0), 0);
  return { n, w, l: n - w, p: 0, units: +units.toFixed(2), roi: n ? +(units / n).toFixed(4) : null, small: n < 30 }; }
// Record for a list of graded rows ({sport, score, result, profit}); voids count as pushes (P) and add 0 units.
function record(rows) {
  const wl = rows.filter(p => graded(p.result)), pushes = rows.filter(p => p.result === 'void');
  const by = f => { const a = agg(wl.filter(f)); a.p = pushes.filter(f).length; return a; };
  return {
    total: by(() => true),
    bySport: { nfl: by(p => p.sport === 'nfl'), nba: by(p => p.sport === 'nba') },
    byScore: Object.fromEntries(SCORE_BUCKETS.map(([lab, lo, hi]) => [lab, by(p => p.score >= lo && p.score < hi)]).filter(([, r]) => r.n || r.p)),
    bySportScore: Object.fromEntries(['nfl', 'nba'].map(sp => [sp, Object.fromEntries(SCORE_BUCKETS.map(([lab, lo, hi]) => [lab, by(p => p.sport === sp && p.score >= lo && p.score < hi)]).filter(([, r]) => r.n || r.p))])),
  };
}
// Book's own record as the board shows it (stored result/profit, no truth).
const bookRecord = m => record([...m.values()]);

// Core: books = { box: Map, mac: Map }, truthByKey: Map(key -> truth). Returns rows + summary.
function reconcile(books, truthByKey, opts = {}) {
  const keys = new Set([...books.box.keys(), ...books.mac.keys()]);
  const rows = [];
  for (const k of keys) {
    const b = books.box.get(k), m = books.mac.get(k), base = b || m, tr = truthByKey.get(k) || { result: null, why: 'not checked' };
    const row = { key: k, sport: base.sport, gid: base.gid, game: base.game, day: pickDay(base), score: base.score, side: base.side, stat: base.stat, line: base.line, entry: base.entry,
      inBox: !!b, inMac: !!m, box: b ? b.result || null : undefined, mac: m ? m.result || null : undefined, truth: tr.result, truthSource: tr.source || null, final: tr.final == null ? null : tr.final, why: tr.why || null, conflict: tr.conflict || null };
    row.boxVsTruth = b ? compareOne(b.result, tr) : 'absent';
    row.macVsTruth = m ? compareOne(m.result, tr) : 'absent';
    if (b && m) { const bb = b.result || null, mm = m.result || null; row.booksDisagree = bb !== mm && (graded(bb) || graded(mm) || bb === 'void' || mm === 'void'); }
    row.profit = graded(tr.result) ? profitFor(base.entry, tr.result === 'win') : tr.result === 'void' ? 0 : null;
    rows.push(row);
  }
  const overlap = rows.filter(r => r.inBox && r.inMac);
  const dis = overlap.filter(r => r.booksDisagree);
  const side = r => r.truth == null ? 'unverified' : (graded(r.box) || r.box === 'void') && r.box === r.truth ? 'box-right' : (graded(r.mac) || r.mac === 'void') && r.mac === r.truth ? 'mac-right' : 'neither';
  const mism = { nfl: {}, nba: {} };
  for (const r of dis) { const s = side(r); r.whoRight = s; mism[r.sport][s] = (mism[r.sport][s] || 0) + 1; }
  const truthRows = rows.filter(r => r.truth != null).map(r => ({ sport: r.sport, score: r.score, result: r.truth, profit: r.profit }));
  const missingInMac = rows.filter(r => r.inBox && !r.inMac);
  return {
    rows,
    summary: {
      picks: rows.length, overlap: overlap.length, disagreements: dis.length, mismatchWho: mism,
      unverified: rows.filter(r => r.truth == null).length,
      unverifiedGradedByABook: rows.filter(r => r.truth == null && (graded(r.box) || graded(r.mac))).length,
      boxWrong: rows.filter(r => r.boxVsTruth === 'book-wrong').length, macWrong: rows.filter(r => r.macVsTruth === 'book-wrong').length,
      boxUngradedButFinal: rows.filter(r => r.boxVsTruth === 'book-ungraded').length, macUngradedButFinal: rows.filter(r => r.macVsTruth === 'book-ungraded').length,
      missingInMac: { total: missingInMac.length, nfl: missingInMac.filter(r => r.sport === 'nfl').length, nba: missingInMac.filter(r => r.sport === 'nba').length },
      truthConflicts: rows.filter(r => r.conflict).length,
    },
    truthRecord: record(truthRows),
    boxRecord: bookRecord(books.box), macRecord: bookRecord(books.mac),
  };
}

// Backfill: NFL picks the box logged that the Mac book lacks (optionally only some games), graded from truth.
// Also re-grades Mac NFL picks that are ungraded but final (e.g. a finished game whose pick never got graded).
function backfillNfl(books, truthByKey, opts = {}) {
  const only = opts.gids ? new Set(opts.gids.map(String)) : null;
  const add = [], regrade = [];
  for (const [k, p] of books.box) {
    if (p.sport !== 'nfl' || books.mac.has(k) || (only && !only.has(String(p.gid)))) continue;
    add.push(applyTruth(p, truthByKey.get(k)));
  }
  for (const [k, p] of books.mac) {
    if (p.sport !== 'nfl' || graded(p.result) || p.result === 'void') continue;
    const tr = truthByKey.get(k); if (tr && tr.result) regrade.push(applyTruth(p, tr));
  }
  return { add, regrade };
}
function applyTruth(p, tr) {
  const { sport, ...q } = p; const out = { ...q, result: null, profit: null, final: null };
  delete out.gradedAt; delete out.pmWinner; delete out.pmStatus; delete out.gradeSource; delete out.finalGame;
  if (tr && graded(tr.result)) Object.assign(out, { result: tr.result, profit: profitFor(p.entry, tr.result === 'win'), final: tr.final == null ? null : tr.final, gradeSource: tr.source === 'polymarket' ? 'polymarket' : 'boxscore', finalGame: true, reconciled: true });
  else if (tr && tr.result === 'void') Object.assign(out, { result: 'void', profit: 0, gradeSource: 'polymarket', pmWinner: 'void', reconciled: true });
  if (tr && tr.source === 'polymarket' && graded(tr.result)) { out.pmWinner = (tr.result === 'win') === (p.side === 'yes') ? 'yes' : 'no'; out.pmStatus = 'MARKET_STATUS_RESOLVED'; }
  return out;
}

// Dry-run corrections for one book (never writes the book): rows whose stored grade disagrees with the truth, rows the truth can now grade,
// and unflagged box-score grades that the truth confirms (stamp finalGame: true so the no-date-rule UI counts them). Truth only (PM or ESPN final).
function correctionsFor(book, truthByKey) {
  const fix = [], fill = [], stamp = [], unverifiedGraded = [];
  for (const [k, p] of book) {
    const tr = truthByKey.get(k), g = graded(p.result) || p.result === 'void';
    if (!tr || tr.result == null) { if (graded(p.result) && p.gradeSource === 'boxscore' && p.finalGame !== true) unverifiedGraded.push({ key: k, was: p.result }); continue; }
    if (!g) { fill.push({ key: k, was: p.result || null, row: applyTruth(p, tr) }); continue; }
    if (p.result !== tr.result) { fix.push({ key: k, was: p.result, wasFinal: p.final == null ? null : p.final, row: applyTruth(p, tr) }); continue; }
    if (p.gradeSource === 'boxscore' && p.finalGame !== true) { const { sport, ...q } = p; stamp.push({ key: k, row: { ...q, finalGame: true, final: tr.final == null ? p.final : tr.final, reconciled: true } }); }
  }
  return { fix, fill, stamp, unverifiedGraded };
}

// ---------- I/O (CLI only) ----------
async function getJson(url, cacheFile, offline) {
  if (cacheFile && fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  if (offline) return null;
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json(); if (cacheFile) fs.writeFileSync(cacheFile, JSON.stringify(j)); return j;
}
async function buildTruth(books, o) {
  const all = new Map([...books.mac, ...books.box]);
  const games = new Map(), events = new Map(), out = new Map(), errors = [];
  for (const p of all.values()) { games.set(`${p.sport}|${espnId(p.gid)}`, null); const ev = eventSlugFromPick(p); if (ev) events.set(ev, null); }
  const cache = (n) => o.cache ? path.join(o.cache, n.replace(/[^a-z0-9.|-]/gi, '_') + '.json') : null;
  for (const g of games.keys()) {
    const [sp, id] = g.split('|');
    try { const sum = await getJson(`${ESPN[sp]}/summary?event=${encodeURIComponent(id)}`, o.liveGames ? null : cache(`espn-${sp}-${id}`), o.offline);
      if (sum) { const fin = summaryIsFinal(sum); games.set(g, { final: fin, players: sp === 'nba' ? parseNbaBox(sum) : parseNflBox(sum) }); if (!fin && o.cache) fs.rmSync(cache(`espn-${sp}-${id}`), { force: true }); } }
    catch (e) { errors.push(`espn ${g}: ${e.message}`); }
  }
  const pmBySlug = new Map();
  for (const ev of events.keys()) {
    try { const j = await getJson(`${PM}/v1/events/slug/${encodeURIComponent(ev)}`, cache(`pm-${ev}`), o.offline);
      for (const m of (j && ((j.event && j.event.markets) || j.markets)) || []) if (m && m.slug) pmBySlug.set(m.slug, parsePmResolution(m)); }
    catch (e) { errors.push(`pm ${ev}: ${e.message}`); }
  }
  // per-slug fallback for picks whose market wasn't in the event listing
  for (const p of all.values()) if (!pmBySlug.has(p.slug) && !o.offline) {
    try { const j = await getJson(`${PM}/v1/markets?slug=${encodeURIComponent(p.slug)}`, cache(`pmm-${p.slug}`), o.offline); const m = j && (j.markets || [])[0]; if (m) pmBySlug.set(p.slug, parsePmResolution(m)); }
    catch (e) { errors.push(`pm slug: ${e.message}`); }
  }
  for (const [k, p] of all) out.set(k, truthFor(p, pmBySlug.get(p.slug) || null, games.get(`${p.sport}|${espnId(p.gid)}`)));
  // a PM market that is still open on a finished game is not fatal: truthFor falls back to the ESPN final box score
  return { truth: out, errors };
}
function fmtRec(r) { const pct = r.roi == null ? '-' : (r.roi * 100).toFixed(1) + '%'; return `${r.w}-${r.l}-${r.p}  ${r.units >= 0 ? '+' : ''}${r.units.toFixed(2)}u  ROI ${pct}${r.small ? ' (small)' : ''}`; }
function reportText(res) {
  const L = [];
  const sec = (title, rec) => { L.push(`## ${title}`, `total  ${fmtRec(rec.total)}`, `NFL    ${fmtRec(rec.bySport.nfl)}`, `NBA    ${fmtRec(rec.bySport.nba)}`);
    for (const sp of ['nfl', 'nba']) for (const [b, r] of Object.entries(rec.bySportScore[sp])) L.push(`${sp.toUpperCase()} ${b.padEnd(8)} ${fmtRec(r)}`); L.push(''); };
  sec('Truth (PM resolution, else ESPN final box score)', res.truthRecord); sec('Box book as stored', res.boxRecord); sec('Mac book as stored', res.macRecord);
  L.push('## Summary', JSON.stringify(res.summary, null, 1));
  return L.join('\n');
}
function parseArgs(a) { const o = {}; for (let i = 0; i < a.length; i++) { const k = a[i]; if (!k.startsWith('--')) continue; const n = a[i + 1]; if (n == null || n.startsWith('--')) o[k.slice(2)] = true; else { o[k.slice(2)] = n; i++; } } return o; }
const readArr = f => { if (!f) return []; const j = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(j) ? j : (j.picks || []); };

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.out) { console.error('need --out DIR'); process.exit(2); }
  if (o.fee != null) setFee(o.fee);
  fs.mkdirSync(o.out, { recursive: true }); if (o.cache) fs.mkdirSync(o.cache, { recursive: true });
  const box = new Map([...indexBook(readArr(o['box-nfl']), 'nfl', o.from, o.to), ...indexBook(readArr(o['box-nba']), 'nba', o.from, o.to)]);
  const mac = new Map([...indexBook(readArr(o['mac-nfl']), 'nfl', o.from, o.to), ...indexBook(readArr(o['mac-nba']), 'nba', o.from, o.to)]);
  const books = { box, mac };
  const { truth, errors } = await buildTruth(books, { cache: o.cache, offline: !!o.offline });
  const res = reconcile(books, truth);
  const bf = backfillNfl(books, truth, { gids: o.gids ? String(o.gids).split(',') : null });
  const w = (n, v) => fs.writeFileSync(path.join(o.out, n), typeof v === 'string' ? v : JSON.stringify(v, null, 1));
  w('truth.json', res.rows); w('mismatches.json', res.rows.filter(r => r.booksDisagree)); w('unverified.json', res.rows.filter(r => r.truth == null));
  w('backfill-nfl.json', bf.add); w('regrade-nfl.json', bf.regrade);
  w('report.json', { summary: res.summary, truth: res.truthRecord, box: res.boxRecord, mac: res.macRecord, errors, inputs: { boxNfl: o['box-nfl'], boxNba: o['box-nba'], macNfl: o['mac-nfl'], macNba: o['mac-nba'], from: o.from, to: o.to } });
  if (o.corrections) { const which = o.corrections === 'mac' ? books.mac : books.box; const c = correctionsFor(which, truth);
    w(`corrections-${o.corrections === 'mac' ? 'mac' : 'box'}.json`, c); console.log(`corrections (${o.corrections}): fix ${c.fix.length}, fill ${c.fill.length}, stamp finalGame ${c.stamp.length}, graded-but-unverified ${c.unverifiedGraded.length}`); }
  w('report.txt', reportText(res) + (errors.length ? `\n\nerrors (${errors.length}):\n` + errors.join('\n') : ''));
  console.log(reportText(res)); if (errors.length) console.log('errors', errors.length);
}

module.exports = { setFee, profitFor, parsePmResolution, eventSlugFromPick, summaryIsFinal, parseNflBox, parseNbaBox, findPlayer, truthFor, indexBook, compareOne, record, reconcile, backfillNfl, applyTruth, correctionsFor, keyOf, pickDay, SCORE_BUCKETS };
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
