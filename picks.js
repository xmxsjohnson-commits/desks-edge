// picks.js: logs every Lean/Strong play, records its last pre-kickoff price (closing line), grades it at the final whistle.
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'data', 'picks.json');
let picks = [];
try { picks = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(picks), () => {}); } }, 5000).unref();

const sidePrice = (pr, side) => !pr ? null : side === 'yes' ? (pr.ask ?? pr.mid) : pr.bid != null ? 1 - pr.bid : pr.mid != null ? 1 - pr.mid : null;
const sideMid = (pr, side) => !pr || pr.mid == null ? null : side === 'yes' ? pr.mid : 1 - pr.mid;

// called with a full game detail every minute or so
function record(d, notify) {
  const m = d.meta, now = Date.now(), game = `${m.away.abbr} @ ${m.home.abbr}`;
  const byPid = new Map(d.players.map(p => [p.id, p]));
  const findProp = p => byPid.get(p.pid)?.props.find(x => x.slug === p.slug);
  // 1) log new plays (only before or during the game, only Lean+)
  if (m.state !== 'post') for (const t of d.top) {
    if (!t.slug || t.score < 65) continue;
    const key = `${m.id}|${t.slug}|${t.side}`;
    let p = picks.find(x => x.key === key);
    if (!p) {
      p = { key, gid: m.id, game, date: m.date, player: t.player, pid: t.pid, team: t.team, pos: t.pos, stat: t.stat, line: t.line, slug: t.slug, side: t.side,
        entry: t.cost, entryMid: t.side === 'yes' ? t.mid : 1 - t.mid, pWin: t.pWin, score: t.score, verdict: t.verdict, ev: t.ev, book: t.bookP ?? null, t: now, live: m.state === 'in', lastPre: null, close: null, result: null, final: null, profit: null };
      picks.push(p); dirty = true;
      if (t.verdict === 'Strong') notify?.(p);
    } else if (t.score > (p.maxScore || p.score)) { p.maxScore = t.score; dirty = true; }
  }
  // 2) closing line: keep the latest pre-kickoff mid; freeze it once the game starts
  for (const p of picks.filter(x => x.gid === m.id && !x.closed)) {
    if (m.state === 'pre') { const mid = sideMid(findProp(p), p.side); if (mid != null) { p.lastPre = mid; dirty = true; } }
    else { p.closed = true; p.close = p.live ? null : p.lastPre; dirty = true; }
  }
  // 3) grade at final
  if (m.state === 'post') for (const p of picks.filter(x => x.gid === m.id && x.result == null)) {
    const pl = byPid.get(p.pid);
    if (!pl) { p.result = 'void'; p.profit = 0; dirty = true; continue; }
    const v = pl.stats?.[p.stat] ?? 0;
    const hit = v >= p.line, won = p.side === 'yes' ? hit : !hit;
    p.final = v; p.result = won ? 'win' : 'loss';
    const fee = 0.07 * (1 - p.entry); // fee per $1 staked, approx
    p.profit = (won ? (1 - p.entry) / p.entry : -1) - fee;
    dirty = true;
  }
}

function chicagoDay(t) {
  const d = t instanceof Date ? t : new Date(t || Date.now());
  if (Number.isNaN(d.getTime())) {
    const s = String(t || '');
    return s.length >= 10 ? s.slice(0, 10) : null;
  }
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

function summary(opts) {
  const exclude = new Set((opts && opts.excludeSlugs) || []);
  const keep = p => !exclude.has(p.slug);
  // Amos's manual positions are excluded from grading / CLV / ROI so they do not judge the model.
  const graded = picks.filter(p => (p.result === 'win' || p.result === 'loss') && keep(p));
  const grp = arr => {
    const n = arr.length, w = arr.filter(p => p.result === 'win').length, pnl = arr.reduce((a, p) => a + (p.profit || 0), 0);
    const clvArr = arr.filter(p => p.close != null);
    const clv = clvArr.length ? clvArr.reduce((a, p) => a + (p.close - p.entryMid), 0) / clvArr.length : null;
    const beat = clvArr.length ? clvArr.filter(p => p.close > p.entryMid).length / clvArr.length : null;
    const exp = arr.reduce((a, p) => a + (p.pWin || 0), 0);
    return { n, w, l: n - w, pnl, roi: n ? pnl / n : null, clv, beat, expW: exp };
  };
  const pendingClv = picks.filter(p => p.close != null && keep(p));
  const today = chicagoDay(Date.now());
  const todayClvArr = picks.filter(p => chicagoDay(p.date) === today && p.close != null && p.entryMid != null && keep(p));
  return {
    all: grp(graded), strong: grp(graded.filter(p => p.verdict === 'Strong')), lean: grp(graded.filter(p => p.verdict === 'Lean')),
    pre: grp(graded.filter(p => !p.live)), live: grp(graded.filter(p => p.live)),
    clvAll: pendingClv.length ? { n: pendingClv.length, avg: pendingClv.reduce((a, p) => a + (p.close - p.entryMid), 0) / pendingClv.length, beat: pendingClv.filter(p => p.close > p.entryMid).length / pendingClv.length } : null,
    todayClv: { date: today, n: todayClvArr.length, beat: todayClvArr.filter(p => p.close > p.entryMid).length },
    open: picks.filter(p => p.result == null && keep(p)).length, total: picks.filter(keep).length,
    excludedAmos: exclude.size,
    picks: picks.slice(-300).reverse().map(p => exclude.has(p.slug) ? { ...p, amosManual: true } : p),
  };
}
module.exports = { record, summary };
