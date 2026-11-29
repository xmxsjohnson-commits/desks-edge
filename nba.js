'use strict';
// nba.js: NBA mode for the Edge Board. ESPN (scores, box, rosters, injuries, game logs, standings) +
// Polymarket US (NBA events and player props). Same output shape as the NFL game detail / top plays, so the
// board, betting ticket, order gates, exits, Your moves, Results and bet logging all work unchanged.
// Ids are prefixed "nba-" so they never collide with NFL ids. Zero dependencies.

const fs = require('fs');
const path = require('path');

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const ESPN2 = 'https://site.api.espn.com/apis/v2/sports/basketball/nba';
const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';
const PM = 'https://gateway.polymarket.us';
const DATA = path.join(__dirname, 'data');
const PICKS = path.join(DATA, 'nba-picks.json');
const TRACK = path.join(DATA, 'nba-track.json');
fs.mkdirSync(DATA, { recursive: true });

const STATMAP = { basketball_player_points: 'pts', basketball_player_rebounds: 'reb', basketball_player_assists: 'ast', basketball_player_threes: 'fg3',
  basketball_player_points_rebounds_assists: 'pra', basketball_player_blocks: 'blk', basketball_player_steals: 'stl' };
const LABEL = { pts: 'Points', reb: 'Rebounds', ast: 'Assists', fg3: '3-Pointers', pra: 'Pts+Reb+Ast', blk: 'Blocks', stl: 'Steals' };
const STATKEYS = ['min', 'pts', 'reb', 'ast', 'fg3', 'blk', 'stl', 'pra', 'pf'];
const OUT = /out|doubt|suspend/i;
const MODEL_WEIGHT = 0.5;

// ---------- helpers ----------
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const low = s => String(s || '').toLowerCase();
const normName = s => low(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, '').replace(/[^a-z]/g, '');
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const sdev = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'edge-board-nba/1.0' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${r.status} ${url.replace(/\?.*$/, '')}`);
  return r.json();
}
const cache = new Map();
async function cached(key, ttl, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) return c.v;
  const v = await fn(); cache.set(key, { t: Date.now(), v }); return v;
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } }));
  return out;
}
// normal CDF
function ncdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)); const d = 0.3989423 * Math.exp(-x * x / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
function poisGE(lam, k) { if (k <= 0) return 1; let p = Math.exp(-lam), c = p; for (let i = 1; i < k; i++) { p *= lam / i; c += p; } return clamp(1 - c, 0, 1); }
// P(stat >= line) for the remaining part of the game; need = line - current
function pGE(stat, m, sd, need) {
  if (need <= 0) return 1;
  if (stat === 'blk' || stat === 'stl') return poisGE(Math.max(0.01, m), Math.ceil(need));
  const s = Math.max(sd, stat === 'pts' || stat === 'pra' ? 0.22 * m + 1.5 : Math.sqrt(Math.max(m, 0.3)) * 1.05);
  return 1 - ncdf((Math.ceil(need) - 0.5 - m) / s);
}

// ---------- ESPN ----------
function team(c) {
  const t = c.team || {};
  return { id: t.id, abbr: t.abbreviation, name: t.displayName, nick: t.name || t.shortDisplayName, city: t.location, color: t.color ? '#' + t.color : null,
    logo: t.logo || t.logos?.[0]?.href || null, score: num(c.score), record: c.records?.[0]?.summary || c.record?.[0]?.displayValue || '' };
}
function elapsed(period, clock) { // seconds of game played (12-min quarters, 5-min OT)
  const [m, s] = String(clock || '0:00').split(':'); const left = num(m) * 60 + num(s);
  if (period <= 0) return 0;
  if (period <= 4) return (period - 1) * 720 + (720 - left);
  return 2880 + (period - 5) * 300 + (300 - left);
}
function gameMeta(ev, comp) {
  comp = comp || ev.competitions?.[0] || {};
  const st = comp.status || ev.status || {}; const cs = comp.competitors || [];
  const state = st.type?.state || 'pre', period = num(st.period);
  return { id: 'nba-' + String(ev.id || comp.id), espnId: String(ev.id || comp.id), sport: 'nba', name: ev.name, short: ev.shortName, date: ev.date || comp.date, watch: require('./watch').info(comp, 'nba', ev.date || comp.date),
    state, detail: st.type?.shortDetail || st.type?.detail || '', period, clock: st.displayClock || '0:00',
    t: state === 'in' ? elapsed(period, st.displayClock) : state === 'post' ? null : 0,
    home: team(cs.find(c => c.homeAway === 'home') || cs[0] || {}), away: team(cs.find(c => c.homeAway === 'away') || cs[1] || {}), downDistance: '' };
}
function ymd(t) { const p = {}; for (const x of new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(t))) p[x.type] = x.value; return `${p.year}${p.month}${p.day}`; }
async function scoreboard(dates) {
  const d = dates || ymd(Date.now());
  return cached('sb:' + d, 20000, async () => {
    const j = await getJSON(`${ESPN}/scoreboard?dates=${d}`);
    const games = (j.events || []).map(e => gameMeta(e));
    for (const g of games) { const w = winProb(g); g.odds = w ? [{ label: g.away.abbr, mid: w.away }, { label: g.home.abbr, mid: w.home }] : null; }
    return { sport: 'nba', season: j.season?.year, games };
  });
}
const summary = espnId => cached('sum:' + espnId, 15000, () => getJSON(`${ESPN}/summary?event=${espnId}`));
const roster = abbr => cached('ros:' + abbr, 60 * 60e3, () => getJSON(`${ESPN}/teams/${low(abbr)}/roster`));
const standings = () => cached('stand', 3 * 3600e3, async () => {
  const s = await getJSON(`${ESPN2}/standings`); const out = {};
  for (const e of (s.children || []).flatMap(c => c.standings?.entries || [])) {
    const g = n => e.stats.find(x => x.name === n)?.value;
    out[e.team.abbreviation] = { pf: +g('avgPointsFor') || null, pa: +g('avgPointsAgainst') || null, w: +g('wins') || 0, l: +g('losses') || 0 };
  }
  const v = Object.values(out).filter(x => x.pa); out._lg = { pa: mean(v.map(x => x.pa)), pf: mean(v.map(x => x.pf)) };
  return out;
});
// player game log -> recent games, newest first: [{date, opp, min, pts, reb, ast, fg3, blk, stl, pra}]
const gameLog = id => cached('gl:' + id, 3 * 3600e3, async () => {
  const g = await getJSON(`${WEB}/athletes/${id}/gamelog`);
  const names = g.names || []; const ix = n => names.indexOf(n);
  const iMin = ix('minutes'), iPts = ix('points'), iReb = ix('totalRebounds'), iAst = ix('assists'), i3 = ix('threePointFieldGoalsMade-threePointFieldGoalsAttempted'), iBlk = ix('blocks'), iStl = ix('steals');
  const regs = (g.seasonTypes || []).filter(s => /regular/i.test(s.displayName || ''));
  const rows = [];
  for (const reg of regs) for (const c of reg.categories || []) for (const e of c.events || []) {
    const s = e.stats || []; const ev = (g.events || {})[e.eventId] || {};
    const r = { id: e.eventId, date: ev.gameDate || '', opp: ev.opponent?.abbreviation || '', min: num(s[iMin]), pts: num(s[iPts]), reb: num(s[iReb]), ast: num(s[iAst]), fg3: num(String(s[i3] || '0').split('-')[0]), blk: num(s[iBlk]), stl: num(s[iStl]) };
    r.pra = r.pts + r.reb + r.ast; if (r.min > 0) rows.push(r);
  }
  // ESPN falls back to the last season with data when a player hasn't played this season (injured / new).
  // Only this season's games count; otherwise the player is "thin" and gets no score.
  const now = new Date(), y = now.getUTCMonth() >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1, start = `${y}-10-01`;
  return rows.filter(r => String(r.date).slice(0, 10) >= start).sort((a, b) => (a.date < b.date ? 1 : -1));
});
function parseBox(sum) { // espnAthleteId -> {name, pos, team, starter, dnp, stats}
  const out = new Map();
  for (const t of sum.boxscore?.players || []) {
    const ab = t.team?.abbreviation; const st = t.statistics?.[0]; if (!st) continue;
    const k = st.keys || []; const at = n => k.indexOf(n);
    for (const a of st.athletes || []) {
      const s = a.stats || []; const v = n => s[at(n)];
      const stats = { min: num(v('minutes')), pts: num(v('points')), reb: num(v('rebounds')), ast: num(v('assists')), fg3: num(String(v('threePointFieldGoalsMade-threePointFieldGoalsAttempted') || '0').split('-')[0]),
        blk: num(v('blocks')), stl: num(v('steals')), pf: num(v('fouls')) };
      stats.pra = stats.pts + stats.reb + stats.ast;
      out.set(String(a.athlete?.id), { id: String(a.athlete?.id), name: a.athlete?.displayName, pos: a.athlete?.position?.abbreviation || '', team: ab, starter: !!a.starter, dnp: !!a.didNotPlay, stats });
    }
  }
  return out;
}

// ---------- Polymarket ----------
const track = (() => { try { return JSON.parse(fs.readFileSync(TRACK, 'utf8')); } catch { return {}; } })();
let trackDirty = false;
setInterval(() => { if (trackDirty) { trackDirty = false; try { fs.writeFileSync(TRACK, JSON.stringify(track)); } catch {} } }, 30000).unref();
const live = new Map(); // gid -> {markets, marketState, priceAt, first:{slug:mid}}
const px = a => { if (a == null) return null; const n = parseFloat(a.value ?? a); return Number.isFinite(n) ? n : null; };
async function pm(p) { const r = await fetch(PM + p, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`Polymarket ${r.status}`); return r.json(); }
const mentions = (text, tm) => { const t = ' ' + low(text) + ' '; return [tm.nick, tm.name, tm.abbr && ` ${low(tm.abbr)} `].some(x => x && t.includes(low(x))); };
async function findEvent(g) {
  const tr = track[g.id] || (track[g.id] = {});
  if (tr.slug) return tr;
  if (Date.now() - (tr.checkedAt || 0) < 5 * 60e3) return tr;
  tr.checkedAt = Date.now();
  let evs = [];
  for (const query of [`${g.away.nick} ${g.home.nick}`, g.home.nick]) {
    try { const r = await pm(`/v1/search?query=${encodeURIComponent(query)}&limit=25`); evs.push(...(r.events || [])); } catch (e) { console.warn('[nba pm search]', e.message); }
    if (evs.length) break;
  }
  const start = new Date(g.date).getTime();
  const near = e => !e.startTime || Math.abs(new Date(e.startTime).getTime() - start) < 36 * 3600e3;
  const txt = e => `${e.title} ${String(e.slug).replace(/-/g, ' ')}`;
  const both = [...new Map(evs.map(e => [e.slug, e])).values()].filter(e => !e.closed && near(e) && mentions(txt(e), g.home) && mentions(txt(e), g.away));
  const main = both.find(e => /^nba-/.test(e.slug)) || both[0];
  if (main) { tr.slug = main.slug; tr.title = main.title; trackDirty = true; }
  return tr;
}
function normMarket(m) {
  const sides = m.marketSides || []; let bid = px(m.bestBidQuote), ask = px(m.bestAskQuote);
  let mid = bid != null && ask != null ? (bid + ask) / 2 : ask ?? bid;
  const type = m.sportsMarketType || '';
  if (m.marketType === 'spreads' && /^\+/.test(sides[0]?.description || '')) { const b = bid, a = ask; bid = a == null ? null : 1 - a; ask = b == null ? null : 1 - b; if (mid != null) mid = 1 - mid; }
  return { slug: m.slug, title: m.titleShort || m.title, full: m.title, type, kind: m.marketType || '', line: m.line ?? null, player: m.metadata?.playerName || null, stat: STATMAP[type] || null,
    teamA: sides[0]?.team?.abbreviation || null, sideA: sides[0]?.description || 'Yes', sideB: sides[1]?.description || 'No', bid, ask, mid: mid == null ? null : +mid.toFixed(4) };
}
async function pollMarkets(g) {
  const tr = await findEvent(g);
  const L = live.get(g.id) || { markets: [], marketState: {}, priceAt: 0, first: track[g.id]?.first || {} };
  if (!tr.slug) { live.set(g.id, L); return L; }
  const r = await pm(`/v1/events/slug/${tr.slug}`);
  const raw = r.event?.markets || [];
  L.marketState = {};
  for (const rm of raw) {
    const status = String(rm.status || ''); const resolved = status === 'MARKET_STATUS_RESOLVED', resolving = status === 'MARKET_STATUS_RESOLVING';
    L.marketState[rm.slug] = { closed: !!rm.closed || status === 'MARKET_STATUS_CLOSED' || resolved || resolving, hidden: !!rm.hidden, halted: status === 'MARKET_STATUS_HALTED', resolved, resolving, status };
  }
  L.markets = raw.filter(m => { const s = L.marketState[m.slug]; return !(s.closed || s.hidden || s.halted); }).map(normMarket);
  L.priceAt = Date.now(); L.event = { slug: tr.slug, title: tr.title };
  for (const m of L.markets) if (m.stat && m.mid != null && L.first[m.slug] == null) L.first[m.slug] = m.mid;
  if (track[g.id]) { track[g.id].first = L.first; trackDirty = true; }
  live.set(g.id, L);
  return L;
}
function winProb(g) {
  const L = live.get(g.id); const ml = L?.markets?.find(m => m.kind === 'moneyline' && m.mid != null); if (!ml) return null;
  const aIsAway = low(ml.teamA) === low(g.away.abbr) || low(ml.sideA).includes(low(g.away.nick));
  return { away: aIsAway ? ml.mid : 1 - ml.mid, home: aIsAway ? 1 - ml.mid : ml.mid };
}
function gameLines(L) {
  const out = [];
  for (const m of L.markets || []) {
    if (m.kind === 'moneyline') { out.push({ key: m.slug, label: `${m.sideA} to win`, mid: m.mid, bid: m.bid, ask: m.ask, ord: 0 }); out.push({ key: m.slug + '#b', label: `${m.sideB} to win`, mid: m.mid == null ? null : +(1 - m.mid).toFixed(4), ord: 0 }); }
    else if (/full_game_(spread|total)$/.test(m.type)) out.push({ key: m.slug, label: m.title, mid: m.mid, bid: m.bid, ask: m.ask, ord: /spread/.test(m.type) ? 1 : 2 });
  }
  return out.filter(x => x.mid != null).sort((a, b) => a.ord - b.ord || Math.abs(a.mid - 0.5) - Math.abs(b.mid - 0.5)).slice(0, 12);
}

// ---------- model ----------
// Projection = expected minutes × per-minute rate (season blended with last 10), × opponent defence, pace/total and
// usage bumps when a teammate is out. Probability blended 50/50 with the market (25% model for <20¢ / >80¢ prices).
function profile(logs) {
  const L10 = logs.slice(0, 10), L5 = logs.slice(0, 5), S = logs;
  const per = (arr, k) => { const m = arr.reduce((s, r) => s + r.min, 0); return m > 0 ? arr.reduce((s, r) => s + r[k], 0) / m : 0; };
  const rate = {}, avg = {}, sd = {}, l10 = {};
  for (const k of ['pts', 'reb', 'ast', 'fg3', 'blk', 'stl', 'pra']) {
    rate[k] = S.length ? 0.6 * per(S, k) + 0.4 * per(L10, k) : 0;
    avg[k] = mean(S.map(r => r[k])); l10[k] = mean(L10.map(r => r[k])); sd[k] = sdev((L10.length >= 5 ? L10 : S).map(r => r[k]));
  }
  const mpg = mean(S.map(r => r.min)), m5 = mean(L5.map(r => r.min));
  return { gp: S.length, mpg, m5, expMin: L5.length >= 3 ? 0.6 * m5 + 0.4 * mpg : mpg, minSd: sdev(L10.map(r => r.min)), rate, avg, l10, sd, logs: L10 };
}
function propEdges(p, prof, ctx, risk) {
  const rem = risk.rem; // fraction of game left (1 pre-game)
  const outI = OUT.test(risk.status || ''), quest = /quest|day-to-day/i.test(risk.status || '');
  const thin = !prof || prof.gp < 3 || prof.mpg < 8;
  const riskMult = outI || thin || risk.frozen ? 0 : quest ? 0.6 : 1;
  const med = {}, byStat = {};
  for (const x of p.props) if (x.mid != null && x.bid != null && x.ask != null && x.ask - x.bid <= 0.08) (byStat[x.stat] ||= []).push(x);
  for (const [k, arr] of Object.entries(byStat)) if (arr.length >= 2) { arr.sort((a, b) => a.line - b.line); let m = null; for (let i = 0; i < arr.length - 1; i++) if (arr[i].mid >= 0.5 && arr[i + 1].mid < 0.5) m = arr[i].line + (arr[i].mid - 0.5) / (arr[i].mid - arr[i + 1].mid) * (arr[i + 1].line - arr[i].line); if (m != null) med[k] = m; }
  return p.props.map(x => {
    const cur = p.stats?.[x.stat] ?? 0;
    if (!prof || x.mid == null) return { ...x, model: null, verdict: 'Pass' };
    const f = ctx.factor[x.stat] ?? 1;
    // minutes left for this player
    let minLeft = prof.expMin * ctx.blowMin * rem;
    if (risk.live) { minLeft = Math.max(0, Math.min(minLeft, prof.expMin * ctx.blowMin - (p.stats?.min || 0) + 4)); if ((p.stats?.pf || 0) >= 5) minLeft *= 0.7; if (risk.lateBlowout) minLeft *= 0.5; }
    let rate = prof.rate[x.stat] * f;
    if (risk.live && (p.stats?.min || 0) > 0) { const today = cur / p.stats.min, w = p.stats.min / (p.stats.min + 20); rate = w * today + (1 - w) * rate; }
    let m = rate * minLeft;
    if (!risk.live && med[x.stat] != null) m = 0.7 * m + 0.3 * med[x.stat];
    const sd = (prof.sd[x.stat] || 0) * Math.sqrt(Math.max(rem, 0.05));
    const raw = cur >= x.line ? 0.995 : clamp(pGE(x.stat, m, sd, x.line - cur), 0.01, 0.99);
    const mw = x.mid < 0.2 || x.mid > 0.8 ? 0.25 : MODEL_WEIGHT;
    const model = cur >= x.line ? 0.995 : clamp(mw * raw + (1 - mw) * x.mid, 0.01, 0.99);
    const sides = [];
    for (const side of ['yes', 'no']) {
      const cost = side === 'yes' ? x.ask : x.bid == null ? null : 1 - x.bid;
      if (cost == null || cost < 0.04 || cost > 0.96 || cur >= x.line) continue;
      const spreadBA = x.ask != null && x.bid != null ? x.ask - x.bid : 1; if (spreadBA > 0.15) continue;
      const pw = side === 'yes' ? model : 1 - model, fee = 0.07 * cost * (1 - cost), ev = (pw - cost - fee) / cost, gap = pw - cost - fee;
      const matchup = clamp(((side === 'yes' ? f : 2 - f) - 0.9) / 0.2, 0, 1);
      const role = clamp((prof.expMin - 14) / 22, 0, 1) * (prof.minSd > 7 ? 0.6 : 1);
      const conf = clamp(prof.gp / 10, 0, 1) * (cost < 0.1 || cost > 0.9 ? 0.6 : 1) * (spreadBA > 0.06 ? 0.4 : 1);
      let sc = ev <= 0 ? 0 : 100 * (0.45 * clamp(ev / 0.35, 0, 1) + 0.2 * clamp(gap / 0.12, 0, 1) + 0.15 * matchup + 0.1 * role + 0.1 * conf) * (spreadBA > 0.06 ? 0.8 : 1);
      const first = risk.first?.[x.slug]; const mv = first == null || x.mid == null ? null : x.mid - first; const move = mv == null ? null : side === 'yes' ? mv : -mv;
      if (move != null && move >= 0.05) sc *= 1.08; else if (move != null && move <= -0.05) sc *= 0.75;
      const lg = prof.logs.map(r => r[x.stat]); const hit = arr => arr.filter(v => side === 'yes' ? v >= x.line : v < x.line).length;
      const n10 = lg.length, h10 = hit(lg), h5 = hit(lg.slice(0, 5));
      if (n10 >= 6) { const r = h10 / n10; if (r >= 0.6) sc *= 1.05; else if (r <= 0.2) sc *= 0.9; }
      const extreme = cost < 0.2 || cost > 0.8; if (extreme) sc *= 0.7;
      sc = Math.round(Math.min(100, sc) * riskMult);
      const why = [];
      if (extreme) why.push(cost < 0.2 ? 'Long shot' : 'Heavy favourite');
      if (move != null && Math.abs(move) >= 0.03) why.push(`Line ${move > 0 ? '+' : ''}${Math.round(move * 100)}¢ ${move > 0 ? 'toward' : 'against'}`);
      if (n10) why.push(`Hit ${h10}/${n10}`);
      if (ctx.usage > 1.01 && ['pts', 'ast', 'pra', 'fg3'].includes(x.stat)) why.push('Teammate out');
      if (ctx.blowMin < 0.99) why.push('Blowout risk');
      if (risk.live && risk.liveNote) why.push(risk.liveNote);
      if (matchup >= 0.8) why.push('Soft matchup'); else if (matchup <= 0.2) why.push('Tough matchup');
      const lim = side === 'yes' ? (x.bid != null ? x.bid + 0.01 : null) : (x.ask != null ? 1 - x.ask + 0.01 : null);
      const limit = lim != null && lim < cost - 0.005 ? +lim.toFixed(2) : null;
      sides.push({ side, cost, pWin: pw, fee, ev, gap, score: sc, why, extreme, bookAgree: null, move, h5, h10, n10, n5: Math.min(5, n10), payout: 1 / cost, matchup, role, conf, bookP: null, limit,
        evLimit: limit ? (pw - limit - 0.07 * limit * (1 - limit)) / limit : null });
    }
    const best = sides.sort((a, b) => b.score - a.score || b.ev - a.ev)[0] || null;
    const verdict = !best || best.score < 65 ? 'Pass' : best.score >= 85 ? 'Strong' : 'Lean';
    const why = risk.frozen ? 'Fouled out / injured' : outI ? `Injury: ${risk.status}` : thin ? 'Not enough games this season' : quest ? `Questionable (${risk.status})` : '';
    return { ...x, model, raw, proj: cur + m, mktMedian: med[x.stat] ?? null, best, verdict, why };
  });
}

// ---------- game detail ----------
const detailCache = new Map();
async function gameDetail(gid) {
  const espnId = String(gid).replace(/^nba-/, '');
  const sum = await summary(espnId);
  const comp = sum.header?.competitions?.[0] || {};
  const meta = gameMeta({ id: espnId, name: sum.header?.name, shortName: `${comp.competitors?.find(c => c.homeAway === 'away')?.team?.abbreviation} @ ${comp.competitors?.find(c => c.homeAway === 'home')?.team?.abbreviation}`, date: comp.date, competitions: [comp] }, comp);
  const L = meta.state === 'post' && live.get(meta.id)?.markets?.length ? live.get(meta.id) : await pollMarkets(meta).catch(e => (console.warn('[nba odds]', e.message), live.get(meta.id) || { markets: [], marketState: {}, first: {} }));
  const box = parseBox(sum);
  const isLive = meta.state === 'in', prog = isLive ? clamp(meta.t / 2880, 0, 1) : meta.state === 'post' ? 1 : 0, rem = 1 - prog;
  // rosters + injuries
  const inj = {}; for (const t of sum.injuries || []) for (const i of t.injuries || []) inj[normName(i.athlete?.displayName)] = i.status || i.type?.description || '';
  const players = new Map(); const byName = new Map();
  for (const side of ['away', 'home']) {
    const ab = meta[side].abbr; let r = null; try { r = await roster(ab); } catch {}
    for (const a of r?.athletes || []) { const p = { id: String(a.id), name: a.displayName, pos: a.position?.abbreviation || '', team: ab, stats: Object.fromEntries(STATKEYS.map(k => [k, 0])), status: (a.injuries || [])[0]?.status || inj[normName(a.displayName)] || '' };
      players.set(p.id, p); byName.set(normName(p.name), p); }
  }
  for (const b of box.values()) { const p = players.get(b.id) || byName.get(normName(b.name)); if (p) Object.assign(p, { stats: b.stats, starter: b.starter, dnp: b.dnp }); else { players.set(b.id, { ...b, status: inj[normName(b.name)] || '' }); byName.set(normName(b.name), players.get(b.id)); } }
  // attach props
  for (const m of L.markets) {
    if (!m.stat || !m.player || m.line == null) continue;
    let p = byName.get(normName(m.player));
    if (!p) { p = { id: 'pm-' + normName(m.player), name: m.player, pos: '', team: '', stats: Object.fromEntries(STATKEYS.map(k => [k, 0])), status: '', pmOnly: true }; players.set(p.id, p); byName.set(normName(m.player), p); }
    (p.props ||= []).push({ slug: m.slug, stat: m.stat, line: num(m.line), mid: m.mid, bid: m.bid, ask: m.ask, label: m.title });
  }
  // context: opponent defence, pace/total, blowout, usage
  const st = await standings().catch(() => ({ _lg: {} }));
  const pick = sum.pickcenter?.[0] || {}; const total = num(pick.overUnder) || null, spread = pick.spread != null ? Math.abs(num(pick.spread)) : null;
  const lgTot = st._lg.pf ? 2 * st._lg.pf : 228;
  const pace = total ? clamp(Math.sqrt(total / lgTot), 0.94, 1.06) : 1;
  const blowMin = spread == null ? 1 : spread >= 14 ? 0.92 : spread >= 10 ? 0.96 : 1;
  const ctxFor = {};
  for (const [side, oppSide] of [['home', 'away'], ['away', 'home']]) {
    const tm = meta[side].abbr, opp = meta[oppSide].abbr, o = st[opp] || {};
    const d = o.pa && st._lg.pa ? clamp(o.pa / st._lg.pa, 0.9, 1.1) : 1;
    const outs = [...players.values()].filter(p => p.team === tm && OUT.test(p.status || ''));
    ctxFor[tm] = { opp, oppPA: o.pa ?? null, outs: outs.map(p => `${p.name} (${p.status})`), d, factorBase: { pts: d * pace, fg3: d * pace, pra: (0.7 * d + 0.3) * pace, ast: (0.5 * d + 0.5) * pace, reb: pace, blk: 1, stl: 1 } };
  }
  // usage bump: each rotation player out (25+ mpg) frees shots for teammates
  const withProps = [...players.values()].filter(p => (p.props || []).length);
  const profs = new Map();
  await pool([...players.values()].filter(p => !String(p.id).startsWith('pm-') && ((p.props || []).length || OUT.test(p.status || ''))), 4, async p => { profs.set(p.id, profile(await gameLog(p.id))); });
  for (const tm of Object.keys(ctxFor)) {
    const big = [...players.values()].filter(p => p.team === tm && OUT.test(p.status || '') && (profs.get(p.id)?.mpg || 0) >= 25).length;
    ctxFor[tm].usage = Math.min(1.1, 1 + 0.04 * big);
    const f = ctxFor[tm].factorBase; ctxFor[tm].factor = { ...f, pts: f.pts * ctxFor[tm].usage, ast: f.ast * ctxFor[tm].usage, pra: f.pra * (1 + (ctxFor[tm].usage - 1) * 0.7), fg3: f.fg3 * ctxFor[tm].usage };
  }
  const margin = (meta.home.score || 0) - (meta.away.score || 0);
  const list = [...players.values()].filter(p => (p.props || []).length || (p.stats?.min || 0) > 0).map(p => {
    const prof = profs.get(p.id) || null; const c = ctxFor[p.team] || { factor: {}, usage: 1 };
    p.props = (p.props || []).sort((a, b) => a.stat.localeCompare(b.stat) || a.line - b.line);
    const myMargin = p.team === meta.home.abbr ? margin : -margin;
    const risk = { rem, live: isLive, status: p.status, frozen: isLive && (p.stats?.pf || 0) >= 6, first: L.first, lateBlowout: isLive && prog > 0.75 && Math.abs(margin) >= 20,
      liveNote: isLive ? `Live: ${myMargin > 0 ? 'up' : myMargin < 0 ? 'down' : 'tied'} ${Math.abs(myMargin) || ''} · ${p.stats?.min || 0} min${(p.stats?.pf || 0) >= 4 ? ` · ${p.stats.pf} fouls` : ''}`.replace('  ', ' ') : '' };
    const props = propEdges(p, prof, { factor: c.factor || {}, usage: c.usage || 1, blowMin: isLive ? 1 : blowMin }, risk);
    const best = props.filter(x => x.best).sort((a, b) => b.best.score - a.best.score)[0] || null;
    return { id: p.id, name: p.name, pos: p.pos, team: p.team, stats: p.stats, starter: !!p.starter, status: p.status, props, score: best?.best?.score ?? null, verdict: best?.verdict ?? null, why: props.find(x => x.why)?.why || '',
      season: prof ? { gp: prof.gp, mpg: +prof.mpg.toFixed(1), expMin: +prof.expMin.toFixed(1), avg: prof.avg, l10: prof.l10 } : null, logs: prof?.logs || [],
      steps: prof ? [['Minutes', prof.expMin.toFixed(1), `last 5 ${prof.m5.toFixed(1)} · season ${prof.mpg.toFixed(1)}`], ['Matchup', c.oppPA ? `${c.opp} allows ${c.oppPA.toFixed(1)} ppg` : '–', c.d > 1.02 ? 'soft defence' : c.d < 0.98 ? 'tough defence' : 'average defence'],
        ['Pace', total ? `O/U ${total}` : '–', pace > 1.01 ? 'fast game' : pace < 0.99 ? 'slow game' : 'average pace']].concat(c.usage > 1.01 ? [['Usage', `+${Math.round((c.usage - 1) * 100)}%`, `${(c.outs || []).join(', ')}`]] : []) : [] };
  });
  const held = HELD();
  const seen = new Set();
  const top = list.flatMap(p => p.props.filter(x => x.best && x.best.score >= 65).map(x => ({ sport: 'nba', player: p.name, pid: p.id, team: p.team, pos: p.pos, stat: x.stat, line: x.line, label: x.label, slug: x.slug, live: isLive,
    held: held[x.slug] || null, mktMedian: x.mktMedian, steps: p.steps, prof: [], cur: p.stats?.[x.stat] ?? 0, opp: ctxFor[p.team]?.opp, gstate: meta.state, ...x.best, model: x.model, mid: x.mid, bid: x.bid, ask: x.ask, verdict: x.verdict, proj: x.proj })))
    .sort((a, b) => b.score - a.score).filter(x => { const k = x.pid + x.stat; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 25);
  const ctx = { sport: 'nba', total, spread, fav: pick.details || '', pace, home: ctxFor[meta.home.abbr], away: ctxFor[meta.away.abbr], books: null };
  const d = { sport: 'nba', meta, players: list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)), ctx, top, market: { event: L.event || null, win: winProb(meta), lines: gameLines(L), odds: [], count: (L.markets || []).length }, updated: Date.now() };
  return d;
}
async function gameDetailCached(gid) { const c = detailCache.get(gid); if (c && Date.now() - c.t < 20000) return c.v; const v = await gameDetail(gid); detailCache.set(gid, { t: Date.now(), v }); return v; }
function priceAge(gid) { const L = live.get(gid); return L?.priceAt ? Date.now() - L.priceAt : Infinity; }
let HELD = () => ({});
function setHeld(fn) { HELD = fn; }

async function top(limit = 30) {
  const { games } = await scoreboard();
  const active = games.filter(g => g.state !== 'post');
  const res = await pool(active, 3, g => gameDetailCached(g.id));
  return res.filter(Boolean).flatMap(d => d.top.map(t => ({ ...t, game: d.meta.short, gid: d.meta.id, state: d.meta.state }))).sort((a, b) => b.score - a.score).slice(0, limit);
}

// slug -> market info, for order gates, exits, account labels and bet logging (same shape as the NFL index)
function marketIndex() {
  const idx = {};
  for (const [gid, L] of live) {
    for (const m of L.markets || []) idx[m.slug] = { ...m, gid, sport: 'nba', eventTitle: L.event?.title };
    for (const [slug, s] of Object.entries(L.marketState || {})) { if (!idx[slug]) idx[slug] = { slug, gid, sport: 'nba' }; Object.assign(idx[slug], { marketState: s, closed: s.closed, hidden: s.hidden, halted: s.halted, resolved: s.resolved, resolving: s.resolving, status: s.status }); }
  }
  for (const { v: d } of detailCache.values()) for (const p of d.players) for (const x of p.props) if (idx[x.slug]) Object.assign(idx[x.slug], { player: p.name, pid: p.id, stat: x.stat, line: x.line, model: x.model, best: x.best, verdict: x.verdict, cur: p.stats?.[x.stat] ?? 0,
    game: `${d.meta.away.abbr} @ ${d.meta.home.abbr}`, state: d.meta.state, detail: d.meta.detail, title: idx[x.slug].title || `${p.name} ${x.line}+ ${LABEL[x.stat] || x.stat}` });
  return idx;
}

// ---------- pick log + grading (tracking mode) ----------
// Grade from Polymarket market resolution first (YES [1,0] / NO [0,1]).
// Box-score is fallback only. Void only when Polymarket voids or cancels the market.
function loadPicks() { try { return JSON.parse(fs.readFileSync(PICKS, 'utf8')); } catch { return []; } }
function savePicks(a) { fs.writeFileSync(PICKS, JSON.stringify(a)); }
function logPicks(d) {
  const P = loadPicks(); const have = new Set(P.map(x => x.slug + '|' + x.side)); let n = 0;
  for (const t of d.top) { const k = t.slug + '|' + t.side; if (have.has(k)) { const r = P.find(x => x.slug + '|' + x.side === k); if (r && !r.result) { r.close = t.side === 'yes' ? t.mid : 1 - t.mid; r.maxScore = Math.max(r.maxScore || 0, t.score); } continue; }
    P.push({ t: Date.now(), date: d.meta.date, gid: d.meta.id, game: d.meta.short, slug: t.slug, player: t.player, pid: t.pid, team: t.team, stat: t.stat, line: t.line, side: t.side, score: t.score, maxScore: t.score, verdict: t.verdict,
      entry: t.cost, entryMid: t.side === 'yes' ? t.mid : 1 - t.mid, pWin: t.pWin, ev: t.ev, live: t.live, result: null }); have.add(k); n++; }
  if (n) savePicks(P);
  return n;
}

function chicagoDay(t) {
  const d = t instanceof Date ? t : new Date(t || Date.now());
  if (Number.isNaN(d.getTime())) {
    const s = String(t || '');
    return s.length >= 10 ? s.slice(0, 10) : null;
  }
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}
function pickDay(p) {
  return chicagoDay(p && p.date) || chicagoDay(p && p.t) || null;
}

// A pick still needs a grade if it has none, or was voided only because a box-score lookup missed.
// Confirmed Polymarket voids (gradeSource=polymarket) stay void.
function needsGrade(p) {
  if (!p) return false;
  if (p.result == null || p.result === '') return true;
  if (p.result === 'void' && p.gradeSource !== 'polymarket') return true;
  return false;
}

function parseJsonArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; } }
  return null;
}

// Parse a Polymarket US market object into a grade resolution.
// Void only when Polymarket itself voided/canceled the market, or resolved to a non-binary last-fair payout.
function parsePmResolution(market) {
  if (!market || typeof market !== 'object') return { state: 'unknown' };
  const status = String(market.status || market.marketStatus || '').toUpperCase();
  if (/VOID|CANCELLED|CANCELED|INVALID|REFUNDED/.test(status)) {
    return { state: 'void', status, reason: 'polymarket voided or canceled the market' };
  }
  const resolved = status === 'MARKET_STATUS_RESOLVED' || market.resolved === true;
  if (!resolved) {
    if (status === 'MARKET_STATUS_RESOLVING') return { state: 'pending', status };
    return { state: 'unresolved', status: status || null };
  }
  const prices = parseJsonArr(market.outcomePrices);
  if (!prices || prices.length < 2) return { state: 'pending', status, reason: 'resolved but outcomePrices missing' };
  const nums = prices.map(x => +x);
  if (!nums.every(Number.isFinite)) return { state: 'pending', status, reason: 'resolved but outcomePrices not numeric' };
  const outcomes = parseJsonArr(market.outcomes) || ['Yes', 'No'];
  const labels = outcomes.map(x => String(x).toLowerCase());
  let yi = labels.findIndex(x => x === 'yes');
  let ni = labels.findIndex(x => x === 'no');
  if (yi < 0) yi = 0;
  if (ni < 0) ni = 1;
  const yp = nums[yi], np = nums[ni];
  if (yp >= 0.99 && np <= 0.01) return { state: 'resolved', winner: 'yes', status, prices: nums };
  if (np >= 0.99 && yp <= 0.01) return { state: 'resolved', winner: 'no', status, prices: nums };
  return { state: 'void', status, prices: nums, reason: 'polymarket resolved to last fair / non-binary payout' };
}

function eventSlugFromPick(p) {
  const s = String((p && p.slug) || '');
  const m = s.match(/(?:^|-)((?:nfl|nba)-[a-z0-9]+-[a-z0-9]+-\d{4}-\d{2}-\d{2})/i);
  return m ? m[1].toLowerCase() : null;
}

async function fetchEventMarkets(eventSlug) {
  const j = await pm(`/v1/events/slug/${encodeURIComponent(eventSlug)}`);
  return (j.event && j.event.markets) || j.markets || [];
}

async function fetchMarketBySlug(slug) {
  const j = await pm(`/v1/markets?slug=${encodeURIComponent(slug)}`);
  return (j.markets || [])[0] || null;
}

function findBoxPlayer(players, pick) {
  const list = players || [];
  if (pick && pick.pid != null) {
    const hit = list.find(p => p && p.id != null && String(p.id) === String(pick.pid));
    if (hit) return hit;
  }
  const want = normName(pick && pick.player);
  if (!want) return null;
  return list.find(p => p && (normName(p.name) === want || normName(p.short) === want)) || null;
}

// Same per-contract fee/ROI formula already used by the NBA pick log:
// fee = 0.07 * entry * (1 - entry); win (1 - entry - fee) / entry; loss -(1 + fee / entry).
function setWinLoss(p, won, extra) {
  const entry = +p.entry;
  const feeAmt = Number.isFinite(entry) ? 0.07 * entry * (1 - entry) : 0;
  p.result = won ? 'win' : 'loss';
  p.profit = Number.isFinite(entry) && entry > 0
    ? (won ? (1 - entry - feeAmt) / entry : -(1 + feeAmt / entry))
    : 0;
  p.gradedAt = Date.now();
  Object.assign(p, extra || {});
}

// opts.gameFinal === true is REQUIRED for the box-score fallback (and for stamping p.final): a game that is not final must
// stay pending, never be graded off a mid-game box score (Brunson 20+ NO was marked a win at 2 points). Fails closed when omitted.
function applyResolution(p, res, boxPlayer, opts) {
  const gameFinal = !!(opts && opts.gameFinal === true);
  if (res && res.state === 'resolved' && (res.winner === 'yes' || res.winner === 'no')) {
    const won = p.side === res.winner;
    setWinLoss(p, won, { gradeSource: 'polymarket', pmWinner: res.winner, pmStatus: res.status || 'MARKET_STATUS_RESOLVED' });
    if (gameFinal && boxPlayer && p.stat && boxPlayer.stats && boxPlayer.stats[p.stat] != null) p.final = boxPlayer.stats[p.stat];
    return 'polymarket';
  }
  if (res && res.state === 'void') {
    p.result = 'void';
    p.profit = 0;
    p.gradeSource = 'polymarket';
    p.pmWinner = 'void';
    p.pmStatus = res.status || null;
    p.gradedAt = Date.now();
    return 'polymarket-void';
  }
  if (boxPlayer && gameFinal) {
    const v = boxPlayer.stats?.[p.stat];
    if (v != null) {
      const hit = v >= p.line, won = p.side === 'yes' ? hit : !hit;
      setWinLoss(p, won, { final: v, gradeSource: 'boxscore', finalGame: true });
      return 'boxscore';
    }
  }
  // Never void just because the box-score lookup missed. Leave pending so a later PM resolve can grade it.
  if (p.result === 'void' && p.gradeSource !== 'polymarket') {
    p.result = null;
    p.profit = null;
    p.final = null;
  }
  return 'pending';
}

function resolutionFromState(st) {
  if (!st) return null;
  if (st.resolution && st.resolution.state) return st.resolution;
  return parsePmResolution(st);
}

async function fetchResolutions(pickList, detail) {
  const out = {};
  const state = (detail && detail.market && detail.market.marketState) || (detail && detail.marketState) || {};
  for (const p of pickList) {
    if (!p || !p.slug) continue;
    const res = resolutionFromState(state[p.slug]);
    if (res && (res.state === 'resolved' || res.state === 'void')) out[p.slug] = res;
  }
  const missing = pickList.filter(p => p && p.slug && !out[p.slug]);
  const byEvent = new Map();
  for (const p of missing) {
    const ev = (detail && detail.market && detail.market.event && detail.market.event.slug)
      || (detail && detail.event && detail.event.slug)
      || eventSlugFromPick(p);
    if (!ev) continue;
    if (!byEvent.has(ev)) byEvent.set(ev, []);
    byEvent.get(ev).push(p);
  }
  for (const [ev, group] of byEvent) {
    try {
      const markets = await fetchEventMarkets(ev);
      for (const m of markets) {
        const res = parsePmResolution(m);
        if (m && m.slug) out[m.slug] = res;
      }
    } catch (e) {
      console.warn('[nba] event resolve failed', ev, e.message);
    }
  }
  const still = missing.filter(p => !out[p.slug] || (out[p.slug].state !== 'resolved' && out[p.slug].state !== 'void'));
  for (const p of still) {
    try {
      const m = await fetchMarketBySlug(p.slug);
      if (m) out[p.slug] = parsePmResolution(m);
    } catch (e) {
      console.warn('[nba] market resolve failed', p.slug, e.message);
    }
  }
  return out;
}

async function fetchBoxPlayers(gid) {
  const espnId = String(gid).replace(/^nba-/, '');
  const sum = await summary(espnId);
  return [...parseBox(sum).values()];
}

// Is the ESPN game final? Missing/unknown status counts as NOT final (fail closed).
function summaryIsFinal(sum) {
  const t = sum && sum.header && sum.header.competitions && sum.header.competitions[0] && sum.header.competitions[0].status && sum.header.competitions[0].status.type;
  return !!(t && (t.state === 'post' || t.completed === true));
}
async function fetchBoxGame(gid) {
  const espnId = String(gid).replace(/^nba-/, '');
  const sum = await summary(espnId);
  return { players: [...parseBox(sum).values()], final: summaryIsFinal(sum) };
}

async function gradePicks(d) {
  if (!d || !d.meta || d.meta.state !== 'post') return 0;
  const P = loadPicks();
  const pending = P.filter(r => r.gid === d.meta.id && needsGrade(r));
  if (!pending.length) return 0;
  let resolutions = {};
  try { resolutions = await fetchResolutions(pending, d); } catch (e) { console.warn('[nba] pm resolve', e.message); }
  let n = 0;
  for (const r of pending) {
    const prev = r.result;
    const src = applyResolution(r, resolutions[r.slug], findBoxPlayer(d.players || [], r), { gameFinal: d.meta.state === 'post' });
    if (r.result !== prev || r.gradeSource) n++;
  }
  if (n) savePicks(P);
  return n;
}

async function regradeSince(day, opts) {
  const since = String(day || '2026-11-01');
  const force = !!(opts && opts.force);
  const P = (opts && opts.picks) || loadPicks();
  const targets = P.filter(p => {
    if (since) {
      const d = pickDay(p);
      if (d && d < since) return false;
    }
    return force || needsGrade(p);
  });
  const byGid = new Map();
  for (const p of targets) {
    if (!byGid.has(p.gid)) byGid.set(p.gid, []);
    byGid.get(p.gid).push(p);
  }
  const boxByGid = {}, finalByGid = {};
  const fetchBox = (opts && opts.fetchBoxGame) || fetchBoxGame, fetchRes = (opts && opts.fetchResolutions) || fetchResolutions;
  const summary = { considered: targets.length, games: byGid.size, pm: 0, pmVoid: 0, box: 0, pending: 0, errors: [] };
  for (const [gid, group] of byGid) {
    let resolutions = {};
    try { resolutions = await fetchRes(group, null); } catch (e) {
      summary.errors.push(`pm ${gid}: ${e.message}`);
      console.warn('[nba] regrade pm', gid, e.message);
    }
    const needBox = group.some(p => {
      const res = resolutions[p.slug];
      if (res && (res.state === 'resolved' || res.state === 'void')) return true; // still useful for final=
      if (force && p.result !== 'win' && p.result !== 'loss') return true;
      if (needsGrade(p)) return true;
      return false;
    });
    if (needBox) {
      try { const bg = await fetchBox(gid); boxByGid[gid] = (bg && bg.players) || []; finalByGid[gid] = !!(bg && bg.final === true); } catch (e) {
        summary.errors.push(`box ${gid}: ${e.message}`);
        console.warn('[nba] regrade box', gid, e.message);
        boxByGid[gid] = []; finalByGid[gid] = false;
      }
    }
    for (const p of group) {
      const res = resolutions[p.slug];
      const hasPm = res && (res.state === 'resolved' || res.state === 'void');
      if (!force && p.result && p.result !== 'void' && !hasPm) continue;
      if (!hasPm && (p.result === 'win' || p.result === 'loss') && force) {
        // PM unavailable: leave existing win/loss, do not invent a void.
        summary.pending++;
        continue;
      }
      const src = applyResolution(p, res, findBoxPlayer(boxByGid[gid] || [], p), { gameFinal: finalByGid[gid] === true });
      if (src === 'polymarket') summary.pm++;
      else if (src === 'polymarket-void') summary.pmVoid++;
      else if (src === 'boxscore') summary.box++;
      else summary.pending++;
    }
  }
  if (!opts || opts.flush !== false) savePicks(P);
  return summary;
}

function pickSummary() {
  const P = loadPicks(); const g = P.filter(r => r.result === 'win' || r.result === 'loss');
  const grp = f => { const a = g.filter(f); const w = a.filter(r => r.result === 'win').length; return { n: a.length, w, l: a.length - w, roi: a.length ? a.reduce((s, r) => s + r.profit, 0) / a.length : null }; };
  const cl = P.filter(r => r.close != null && r.entryMid != null && !r.live);
  return { picks: P.slice(-300).reverse(), all: grp(() => true), strong: grp(r => r.verdict === 'Strong'), lean: grp(r => r.verdict === 'Lean'), live: grp(r => r.live), pre: grp(r => !r.live),
    clv: cl.length ? cl.reduce((s, r) => s + (r.close - r.entryMid), 0) / cl.length : null, beat: cl.length ? cl.filter(r => r.close > r.entryMid).length / cl.length : null, open: P.filter(r => !r.result).length, voids: P.filter(r => r.result === 'void').length, total: P.length };
}

// background: log new Lean/Strong plays for games live or within 3h; grade finished games. Idle otherwise (cheap).
let loopOn = false;
async function loop() {
  if (loopOn) return; loopOn = true;
  for (;;) {
    let wait = 15 * 60e3;
    try {
      const { games } = await scoreboard();
      const now = Date.now();
      const hot = games.filter(g => g.state === 'in' || (g.state === 'pre' && new Date(g.date) - now < 3 * 3600e3));
      for (const g of hot) { const d = await gameDetailCached(g.id).catch(() => null); if (d) logPicks(d); }
      const P = loadPicks(); const ungraded = new Set(P.filter(needsGrade).map(r => r.gid));
      for (const g of games.filter(x => x.state === 'post' && ungraded.has(x.id))) { const d = await gameDetail(g.id).catch(() => null); if (d) await gradePicks(d); }
      if (hot.length) wait = 60e3; else { const next = games.filter(g => g.state === 'pre').map(g => new Date(g.date) - 3 * 3600e3 - now).filter(x => x > 0).sort((a, b) => a - b)[0]; if (next) wait = Math.max(60e3, Math.min(wait, next)); }
    } catch (e) { console.warn('[nba loop]', e.message); wait = 60e3; }
    await new Promise(r => setTimeout(r, wait));
  }
}

// Occasional catch-up: re-check leftover voids/pending once PM has resolved (games may have left the scoreboard).
let catchingUp = false;
setInterval(() => {
  if (catchingUp) return;
  const pending = loadPicks().filter(needsGrade);
  if (!pending.length) return;
  catchingUp = true;
  regradeSince('2026-11-01', { force: false }).catch(e => console.warn('[nba] catch-up', e.message)).finally(() => { catchingUp = false; });
}, 15 * 60e3).unref();

module.exports = { scoreboard, gameDetail, gameDetailCached, top, marketIndex, priceAge, setHeld, pickSummary, loop, LABEL, _profile: profile, _pGE: pGE,
  regradeSince, needsGrade, parsePmResolution, applyResolution, summaryIsFinal, fetchBoxGame, setWinLoss, findBoxPlayer, fetchResolutions, eventSlugFromPick };
