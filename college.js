'use strict';
// college.js: college picks (NCAAF + NCAAB) as a SHADOW list. Off by default (config collegePicks.enabled).
// Nothing here is ever read by autobet or the buying code. It reads the matched Kalshi/Polymarket quotes Artie's scan already saved
// (data/arb-state.json), scores each college game the way score2.js scores NFL/NBA top plays, records the picks in its own file
// (data/college-shadow.json) and grades them once the game is FINAL. It never places an order and never writes anything else.
//
// Score (same shape as score2.calEdge / annotateV2):
//   pWin  = the other exchange's midpoint for the picked side (Kalshi mid; the only college "model" input we have offline)
//   cost  = the Polymarket ask for that side (Polymarket is the only venue the board buys on)
//   edge  = pWin - cost - fee,  fee = 0.07 * cost * (1 - cost)   (the review's fee, same feeOf as score2.js)
//   v2pick = price inside the 20-80c band AND edge >= 15c;  s2 = edge/15c as 0-100 (0 outside the band or with no edge)
// CALIBRATION: none. No college calibration exists, so this uses the RAW edge (no a + b*x line, no NFL fit). Do not read the s2 numbers as
// NFL/NBA-equivalent until a week of graded shadow picks has been looked at.
const fs = require('fs'), path = require('path');
const S2 = require('./score2');

const FEE = 0.07, TOP_MIN_EDGE = S2.TOP_MIN_EDGE, BAND = S2.TOP_BAND, EPS = 1e-9;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const feeOf = p => FEE * p * (1 - p);
const flags = cfg => { const c = (cfg && cfg.collegePicks) || {}; return { enabled: c.enabled === true, showInTop: c.showInTop === true }; };
const isCollege = r => !!r && (/^KXNCAA/.test(String(r.key || '')) || /^(College|Women's CBB)/i.test(String(r.league || '')));

// the raw-edge check for one side
function check(cost, pWin) {
  cost = +cost; pWin = +pWin;
  if (!(cost > 0 && cost < 1) || !(pWin > 0 && pWin < 1)) return null;
  const fee = feeOf(cost), edge = pWin - cost - fee, inBand = cost >= BAND.lo - EPS && cost <= BAND.hi + EPS;
  const s2 = !inBand || edge <= 0 ? 0 : Math.round(clamp(edge / TOP_MIN_EDGE, 0, 1) * 100);
  return { cost, pWin, fee: +fee.toFixed(4), edge: +edge.toFixed(4), inBand, s2, v2pick: inBand && edge >= TOP_MIN_EDGE - EPS };
}

// both sides of every college winner market, then ONE side per game (the higher score; ties: bigger edge)
function candidates(rows) {
  const out = [];
  for (const r of rows || []) {
    if (!isCollege(r) || r.kind !== 'winner' || !r.k || !r.pm || r.k.mid == null) continue;
    const km = +r.k.mid;
    for (const [side, cost, pWin] of [['yes', r.pm.yesAsk, km], ['no', r.pm.noAsk, 1 - km]]) {
      const c = check(cost, pWin); if (!c) continue;
      out.push({ ...c, id: r.key + '|' + side, game: r.game, league: r.league, label: r.label, side, ticker: r.k.ticker, slug: r.pm.slug, start: r.start, gameKey: String(r.game) + '|' + String(r.start || '').slice(0, 10) });
    }
  }
  return dedupe(out);
}
function dedupe(list) {
  const best = new Map();
  for (const p of list) { const b = best.get(p.gameKey); if (!b || p.s2 > b.s2 || (p.s2 === b.s2 && p.edge > b.edge)) best.set(p.gameKey, p); }
  return [...best.values()];
}

const read = f => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; } };
const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };

// record: one shadow pick per game; replace only a not-yet-graded, not-yet-started pick with a higher-scoring one. Only s2 > 0 is kept.
function record(list, cands, now = Date.now()) {
  let added = 0, replaced = 0;
  for (const c of cands) {
    if (!(c.s2 > 0)) continue;
    if (c.start && Date.parse(c.start) <= now) continue; // pre-game quotes only
    const i = list.findIndex(p => p.gameKey === c.gameKey);
    const row = { ...c, t: now, result: null, final: null, profit: null };
    if (i < 0) { list.push(row); added++; }
    else if (list[i].result == null && c.id !== list[i].id && (c.s2 > list[i].s2 || (c.s2 === list[i].s2 && c.edge > list[i].edge))) { list[i] = row; replaced++; }
  }
  return { added, replaced };
}

// grade ONE pick from a Kalshi market object. Only a finalized/settled market with result yes|no counts; anything else stays ungraded.
function gradeOne(p, market) {
  const m = market && (market.market || market); if (!m) return null;
  const st = String(m.status || '').toLowerCase(), res = String(m.result || '').toLowerCase();
  if (!(st === 'finalized' || st === 'settled') || (res !== 'yes' && res !== 'no')) return null;
  const win = res === p.side, fee = feeOf(p.cost);
  return { result: win ? 'win' : 'loss', final: true, profit: +(win ? 1 - p.cost - fee : -p.cost - fee).toFixed(4), gradedAt: Date.now() };
}
async function grade(list, fetchMarket, { now = Date.now(), max = 10, minGapMs = 10 * 60e3, afterMs = 90 * 60e3 } = {}) {
  let graded = 0, checked = 0;
  for (const p of list) {
    if (p.result != null || checked >= max) continue;
    if (!p.start || Date.parse(p.start) + afterMs > now || (p.lastCheck && now - p.lastCheck < minGapMs)) continue;
    checked++; p.lastCheck = now;
    let m = null; try { m = await fetchMarket(p.ticker); } catch { continue; }
    const g = gradeOne(p, m); if (g) { Object.assign(p, g); graded++; }
  }
  return { graded, checked };
}

const bucket = s => s >= 90 ? '90-100' : s >= 70 ? '70-89' : s >= 40 ? '40-69' : '1-39';
function summary(list) {
  const done = list.filter(p => p.result === 'win' || p.result === 'loss'), by = {};
  for (const p of done) { const a = by[bucket(p.s2)] || (by[bucket(p.s2)] = { n: 0, w: 0, pl: 0 }); a.n++; if (p.result === 'win') a.w++; a.pl += +p.profit || 0; }
  const rows = Object.entries(by).map(([band, a]) => ({ band, n: a.n, w: a.w, l: a.n - a.w, roi: Math.round(a.pl / a.n * 100) }));
  const pl = done.reduce((s, p) => s + (+p.profit || 0), 0);
  return { picks: list.length, graded: done.length, open: list.length - done.length, roi: done.length ? Math.round(pl / done.length * 100) : null, byScore: rows };
}

// one pass: read saved quotes, record picks, grade finals. Does nothing at all while the flag is off.
async function tick({ cfg, file, stateFile, fetchMarket, now = Date.now() } = {}) {
  if (!flags(cfg).enabled) return { skipped: 'off' };
  let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const list = read(file), rec = record(list, candidates([...(st.opps || []), ...(st.gaps || [])]), now), g = await grade(list, fetchMarket, { now });
  if (rec.added || rec.replaced || g.checked) write(file, list);
  return { ...rec, ...g };
}
// what /api/college-shadow returns (read-only)
function view(cfg, file) { const f = flags(cfg); if (!f.enabled) return { enabled: false, showInTop: false, picks: [], summary: summary([]) }; const list = read(file); return { enabled: true, showInTop: f.showInTop, fee: FEE, calibration: 'none (raw edge)', picks: list.slice().sort((a, b) => b.t - a.t), summary: summary(list) }; }
// the only path into Top Plays: both flags on AND sport=college. Otherwise null (callers keep their existing behavior).
function topPlays(cfg, file) { const f = flags(cfg); if (!f.enabled || !f.showInTop) return null; return read(file).filter(p => p.v2pick && p.result == null && (!p.start || Date.parse(p.start) > Date.now())).sort((a, b) => b.edge - a.edge); }

module.exports = { FEE, feeOf, check, candidates, dedupe, record, gradeOne, grade, summary, tick, view, topPlays, flags, isCollege };
