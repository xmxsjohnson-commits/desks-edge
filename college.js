'use strict';
// college.js: college picks (NCAAF + NCAAB) as a SHADOW list. Off by default (config collegePicks.enabled).
// Nothing here is ever read by autobet or the buying code. It never places an order.
//
// pWin  = the no-vig sportsbook consensus for the team, from The Odds API (the same source, books list and de-vig rules as books.js:
//         each book's two prices -> (1/a)/(1/a+1/b); Pinnacle's number when it has the game, else the median across books).
//         americanfootball_ncaaf and basketball_ncaab, market h2h. There is no model on top of it (college has no stat model here).
// cost  = the price on the venue we would bet: Polymarket US, the same way model.js prices props: YES = best ask, NO = 1 - best bid,
//         skipped when the bid/ask spread is over 15c or the price is under 4c / over 96c.
// edge  = pWin - cost - fee, fee = 0.07 * cost * (1 - cost) (feeOf in score2.js). v2pick = price in the 20-80c band AND edge >= 15c.
//         s2 = edge/15c as 0-100 (0 outside the band or with no edge), the same shape as score2.annotateV2.
// CALIBRATION: none. The raw consensus is used as is (no a + b*x line; the NFL/NBA lines were fitted to a prop MODEL's bias, not to books).
// One side per game (the higher score), pre-game only. Picks are recorded in their own file and graded from Polymarket's own resolution.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const S2 = require('./score2'), PK = require('./picks');

const FEE = 0.07, TOP_MIN_EDGE = S2.TOP_MIN_EDGE, BAND = S2.TOP_BAND, EPS = 1e-9;
const API = 'https://api.the-odds-api.com/v4/sports', PM = 'https://gateway.polymarket.us';
const BOOKS = 'pinnacle,draftkings,fanduel,betmgm,caesars,espnbet,fanatics,betrivers,circasports,betonlineag'; // = books.js BOOKS (a test keeps them equal)
const SPORTS = { ncaaf: { key: 'americanfootball_ncaaf', lg: 'cfb', name: 'NCAAF' }, ncaab: { key: 'basketball_ncaab', lg: 'cbb', name: 'NCAAB' } };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const feeOf = p => FEE * p * (1 - p);
const flags = cfg => { const c = (cfg && cfg.collegePicks) || {}; return { enabled: c.enabled === true, showInTop: c.showInTop === true }; };
const px = a => { if (a == null) return null; const n = parseFloat(a.value ?? a); return Number.isFinite(n) ? n : null; }; // same as nba.js / server.js

// ---------- pWin: no-vig consensus (books.js digest, h2h) ----------
const normName = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function consensus(ev) {
  const hn = normName(ev && ev.home_team), an = normName(ev && ev.away_team); if (!hn || !an || hn === an) return null;
  const arr = [];
  for (const bk of (ev.bookmakers || [])) {
    const mk = (bk.markets || []).find(m => m.key === 'h2h'); if (!mk || (mk.outcomes || []).length !== 2) continue;
    const h = mk.outcomes.find(o => normName(o.name) === hn), a = mk.outcomes.find(o => normName(o.name) === an);
    if (!h || !a || !(+h.price > 1) || !(+a.price > 1)) continue;
    arr.push({ book: bk.key, pHome: (1 / h.price) / (1 / h.price + 1 / a.price) }); // remove the margin
  }
  if (!arr.length) return null;
  const pin = arr.find(x => x.book === 'pinnacle'), sorted = arr.map(x => x.pHome).sort((x, y) => x - y), med = sorted[Math.floor(sorted.length / 2)];
  const pHome = pin ? pin.pHome : med;
  return { pHome: +pHome.toFixed(4), pAway: +(1 - pHome).toFixed(4), books: arr.length, sharp: !!pin };
}

// ---------- the raw-edge check for one side ----------
function check(cost, pWin) {
  cost = +cost; pWin = +pWin;
  if (!(cost > 0 && cost < 1) || !(pWin > 0 && pWin < 1)) return null;
  const fee = feeOf(cost), edge = pWin - cost - fee, inBand = cost >= BAND.lo - EPS && cost <= BAND.hi + EPS;
  const s2 = !inBand || edge <= 0 ? 0 : Math.round(clamp(edge / TOP_MIN_EDGE, 0, 1) * 100);
  return { cost, pWin, fee: +fee.toFixed(4), edge: +edge.toFixed(4), inBand, s2, v2pick: inBand && edge >= TOP_MIN_EDGE - EPS };
}

// ---------- venue: find the Polymarket US moneyline for an Odds API game ----------
// A Polymarket team is "<school> <nickname>" (marketSides[].team.name + .description), e.g. "Bucknell" + "Bison" = the Odds API's "Bucknell Bison".
// The match is EXACT on both teams (st./state and saint spellings tried), so Michigan can never pair with Michigan State. No match = no price = no pick.
const schoolVariants = s => { const n = normName(s), v = new Set([n, n.replace(/\bst$/, 'state'), n.replace(/\bst\b/g, 'state'), n.replace(/\bst\b/g, 'saint')]); return [...v]; };
const sideNames = sd => { const nick = normName(sd && sd.description); return schoolVariants(sd && sd.team && sd.team.name).map(s => (s + ' ' + nick).trim()); };
function matchMarket(ev, market) {
  const sides = (market && market.marketSides) || []; if (sides.length !== 2) return null;
  const hn = normName(ev.home_team), an = normName(ev.away_team);
  const has = (sd, n) => sideNames(sd).includes(n);
  const hi = sides.findIndex(sd => has(sd, hn)), ai = sides.findIndex(sd => has(sd, an));
  if (hi < 0 || ai < 0 || hi === ai) return null;
  const yi = sides.findIndex(sd => sd.long === true); if (yi < 0) return null;
  return { yesIs: yi === hi ? 'home' : 'away' };
}
const moneylineOf = e => ((e && e.markets) || []).find(m => m.marketType === 'moneyline');
const marketOpen = m => { const st = String(m.status || ''); return !(m.closed || m.hidden || /CLOSED|RESOLVING|RESOLVED|HALTED/.test(st)); };
const queriesFor = ev => { const out = []; for (const n of [ev.away_team, ev.home_team]) { const w = String(n || '').split(/\s+/); for (const k of [1, 2]) if (w.length > k) out.push(w.slice(0, -k).join(' ')); } return [...new Set(out)]; };
// pm(path) -> parsed JSON. Returns { eventSlug, marketSlug, yesIs, bid, ask } or null.
async function findVenue(ev, sp, pm, now = Date.now()) {
  const start = Date.parse(ev.commence_time), seen = new Map();
  for (const q of queriesFor(ev)) {
    const r = await pm('/v1/search?query=' + encodeURIComponent(q) + '&limit=25').catch(() => null);
    for (const e of (r && r.events) || []) seen.set(e.slug, e);
    const near = [...seen.values()].filter(e => new RegExp('^' + sp.lg + '-').test(e.slug) && !e.closed && (!e.startTime || Math.abs(Date.parse(e.startTime) - start) < 12 * 3600e3));
    for (const e of near) { const m = moneylineOf(e); const hit = m && matchMarket(ev, m); if (hit) { const full = await pm('/v1/events/slug/' + encodeURIComponent(e.slug)).catch(() => null); const fm = moneylineOf(full && full.event); if (!fm || !marketOpen(fm)) return null; const h2 = matchMarket(ev, fm); if (!h2) return null;
      return { eventSlug: e.slug, marketSlug: fm.slug, yesIs: h2.yesIs, bid: px(fm.bestBidQuote), ask: px(fm.bestAskQuote) }; } }
  }
  return null;
}
// both sides priced the way model.js prices a prop: YES = ask, NO = 1 - bid; thin or extreme prices are skipped
function sidesFor(ev, cons, v) {
  const out = [];
  for (const side of ['yes', 'no']) {
    const cost = side === 'yes' ? v.ask : v.bid == null ? null : 1 - v.bid;
    if (cost == null || cost < 0.04 || cost > 0.96) continue;
    if (v.ask != null && v.bid != null && v.ask - v.bid > 0.15) continue;
    const homeWins = (side === 'yes') === (v.yesIs === 'home'); // does this side win when the home team wins?
    const c = check(cost, homeWins ? cons.pHome : cons.pAway); if (!c) continue;
    out.push({ ...c, id: ev.id + '|' + side, side, team: homeWins ? ev.home_team : ev.away_team, game: `${ev.away_team} at ${ev.home_team}`, gameKey: ev.id, sport: v.sport, league: v.league,
      slug: v.marketSlug, eventSlug: v.eventSlug, start: ev.commence_time, books: cons.books, sharp: cons.sharp });
  }
  return out;
}
// one side per game: the higher score (ties: the bigger edge)
function dedupe(list) {
  const best = new Map();
  for (const p of list) { const b = best.get(p.gameKey); if (!b || p.s2 > b.s2 || (p.s2 === b.s2 && p.edge > b.edge)) best.set(p.gameKey, p); }
  return [...best.values()];
}

// ---------- shadow file ----------
const read = f => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; } };
const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
// one shadow pick per game; replace only a not-yet-graded, not-yet-started pick with a different, higher-scoring side. Only s2 > 0 is kept.
function record(list, cands, now = Date.now()) {
  let added = 0, replaced = 0;
  for (const c of cands) {
    if (!(c.s2 > 0)) continue;
    if (c.start && Date.parse(c.start) <= now) continue; // pre-game only
    const i = list.findIndex(p => p.gameKey === c.gameKey), row = { ...c, t: now, result: null, final: null, profit: null };
    if (i < 0) { list.push(row); added++; }
    else if (list[i].result == null && c.id !== list[i].id && (c.s2 > list[i].s2 || (c.s2 === list[i].s2 && c.edge > list[i].edge))) { list[i] = row; replaced++; }
  }
  return { added, replaced };
}
// grade ONE pick from the Polymarket market object (picks.js parsePmResolution). Only a RESOLVED market counts; a void is closed out as 'void' (no profit, not in ROI).
function gradeOne(p, market) {
  if (!market) return null;
  const r = PK.parsePmResolution(market), fee = feeOf(p.cost);
  if (r.state === 'void') return { result: 'void', final: true, profit: 0, gradedAt: Date.now() };
  if (r.state !== 'resolved') return null;
  const win = r.winner === p.side;
  return { result: win ? 'win' : 'loss', final: true, profit: +(win ? 1 - p.cost - fee : -p.cost - fee).toFixed(4), gradedAt: Date.now() };
}
async function grade(list, pm, { now = Date.now(), max = 10, minGapMs = 10 * 60e3, afterMs = 90 * 60e3 } = {}) {
  let graded = 0, checked = 0;
  for (const p of list) {
    if (p.result != null || checked >= max) continue;
    if (!p.start || Date.parse(p.start) + afterMs > now || (p.lastCheck && now - p.lastCheck < minGapMs)) continue;
    checked++; p.lastCheck = now;
    let e = null; try { e = await pm('/v1/events/slug/' + encodeURIComponent(p.eventSlug)); } catch { continue; }
    const m = ((e && e.event && e.event.markets) || []).find(x => x.slug === p.slug), g = gradeOne(p, m); if (g) { Object.assign(p, g); graded++; }
  }
  return { graded, checked };
}
const bucket = s => s >= 90 ? '90-100' : s >= 70 ? '70-89' : s >= 40 ? '40-69' : '1-39';
function summary(list) {
  const done = list.filter(p => p.result === 'win' || p.result === 'loss'), by = {};
  for (const p of done) { const a = by[bucket(p.s2)] || (by[bucket(p.s2)] = { n: 0, w: 0, pl: 0 }); a.n++; if (p.result === 'win') a.w++; a.pl += +p.profit || 0; }
  const rows = Object.entries(by).map(([band, a]) => ({ band, n: a.n, w: a.w, l: a.n - a.w, roi: Math.round(a.pl / a.n * 100) }));
  const pl = done.reduce((s, p) => s + (+p.profit || 0), 0);
  return { picks: list.length, graded: done.length, open: list.filter(p => p.result == null).length, roi: done.length ? Math.round(pl / done.length * 100) : null, byScore: rows };
}

// ---------- one pass ----------
// deps: odds(sportKey) -> Odds API events array (one h2h call per sport, cached oddsRefreshMin, capped per day); pm(path) -> Polymarket JSON.
// Does nothing at all (no call, no file) while the flag is off, or without an Odds API key.
const ST = { odds: new Map(), day: '', calls: 0, lastError: null, lastRun: null, venue: new Map(), auth: null, authLogged: false };
const AUTH_BACKOFF_MS = 6 * 3600e3; // on 401/403, stop calling the Odds API for this key for 6h (or until the key changes)
const oddsDay = now => new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const keyFp = cfg => { const k = cfg && cfg.oddsApiKey; return k ? crypto.createHash('sha256').update(String(k)).digest('hex').slice(0, 16) : ''; }; // never stored or logged as the key
const isAuthErr = e => /\b40[13]\b/.test(String(e && e.message || e));
function authBlocked(cfg, now) {
  if (!ST.auth) return false;
  if (ST.auth.fp !== keyFp(cfg)) { ST.auth = null; ST.authLogged = false; return false; } // a new key clears the backoff
  return now < ST.auth.until;
}
async function tick({ cfg, file, hasKey = true, odds, pm, now = Date.now() } = {}) {
  if (!flags(cfg).enabled) return { skipped: 'off' };
  if (!hasKey) return { skipped: 'no odds key' };
  const cc = (cfg && cfg.collegePicks) || {}, ttl = (+cc.oddsRefreshMin || 60) * 60e3, cap = +cc.maxOddsCallsPerDay || 60, d = oddsDay(now);
  if (ST.day !== d) { ST.day = d; ST.calls = 0; }
  const cands = [];
  for (const sp of Object.values(SPORTS)) {
    let h = ST.odds.get(sp.key);
    if (!h || now - h.t >= ttl) {
      if (authBlocked(cfg, now)) { ST.lastError = ST.auth.msg; if (!h) continue; }
      else if (ST.calls >= cap) { ST.lastError = 'odds call cap reached for today'; if (!h) continue; }
      else {
        try { const v = await odds(sp.key); ST.calls++; h = { t: now, v }; ST.odds.set(sp.key, h); ST.lastError = null; }
        catch (e) {
          ST.lastError = String(e.message || e).slice(0, 80);
          if (isAuthErr(e)) { // 401/403: do not count against the daily cap, and do not call again until backoff or a new key
            ST.auth = { until: now + AUTH_BACKOFF_MS, fp: keyFp(cfg), msg: ST.lastError };
            if (!ST.authLogged) { console.warn('[college] Odds API ' + (/403/.test(ST.lastError) ? '403' : '401') + ': stopping odds calls for 6h or until the key changes'); ST.authLogged = true; }
          } else ST.calls++; // other errors still count, so a tight failure loop cannot blow past the cap
          if (!h) continue;
        }
      }
    }
    for (const ev of h.v || []) {
      const start = Date.parse(ev.commence_time); if (!(start > now) || start > now + 36 * 3600e3) continue; // pre-game, next 36h
      const cons = consensus(ev); if (!cons) continue;
      let v = ST.venue.get(ev.id); if (!v || now - v.t > 5 * 60e3) { const f = await findVenue(ev, sp, pm, now); v = { t: now, v: f }; ST.venue.set(ev.id, v); }
      if (!v.v) continue;
      cands.push(...sidesFor(ev, cons, { ...v.v, sport: sp.name.toLowerCase(), league: sp.name }));
    }
  }
  const list = read(file), rec = record(list, dedupe(cands), now), g = await grade(list, pm, { now });
  if (rec.added || rec.replaced || g.checked) write(file, list);
  ST.lastRun = now;
  return { ...rec, ...g, candidates: cands.length };
}
// default network deps for the server: a polite sequential Polymarket getter (about 4 req/s, no retries) and the Odds API call
function makeDeps(key, fetchFn = (...a) => fetch(...a)) {
  let last = 0;
  return {
    pm: async p => { const wait = last + 250 - Date.now(); last = Math.max(Date.now(), last) + 250; if (wait > 0) await new Promise(r => setTimeout(r, wait));
      const r = await fetchFn(PM + p, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('Polymarket ' + r.status); return r.json(); },
    odds: async sportKey => { const r = await fetchFn(`${API}/${sportKey}/odds?apiKey=${key}&markets=h2h&bookmakers=${BOOKS}&oddsFormat=decimal`); if (!r.ok) throw new Error('Odds API ' + r.status); return r.json(); },
  };
}
// what /api/college-shadow returns (read-only)
function view(cfg, file) {
  const f = flags(cfg); if (!f.enabled) return { enabled: false, showInTop: false, picks: [], summary: summary([]) };
  const list = read(file);
  const authUntil = ST.auth && Date.now() < ST.auth.until ? ST.auth.until : null;
  return { enabled: true, showInTop: f.showInTop, fee: FEE, pWin: 'no-vig sportsbook consensus (The Odds API h2h)', calibration: 'none (raw edge)', status: { oddsCallsToday: ST.calls, lastError: ST.lastError, lastRun: ST.lastRun, oddsAuthBackoffUntil: authUntil }, picks: list.slice().sort((a, b) => b.t - a.t), summary: summary(list) };
}
// the only path into Top Plays: both flags on AND sport=college. Otherwise null (callers keep their existing behavior).
function topPlays(cfg, file) { const f = flags(cfg); if (!f.enabled || !f.showInTop) return null; return read(file).filter(p => p.v2pick && p.result == null && (!p.start || Date.parse(p.start) > Date.now())).sort((a, b) => b.edge - a.edge); }
const _reset = () => { ST.odds.clear(); ST.venue.clear(); ST.day = ''; ST.calls = 0; ST.lastError = null; ST.lastRun = null; ST.auth = null; ST.authLogged = false; };

module.exports = { FEE, BOOKS, SPORTS, AUTH_BACKOFF_MS, feeOf, consensus, check, matchMarket, findVenue, sidesFor, dedupe, record, gradeOne, grade, summary, tick, makeDeps, view, topPlays, flags, normName, _reset };
