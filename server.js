// NFL Live Board — Polymarket US odds + live player stats.
// Zero dependencies. Node 18+.  Run:  node server.js        (live)
//                                     node server.js --demo (simulated game)
// Then open http://localhost:8787
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8787;
const DEMO = process.argv.includes('--demo');
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const PM = 'https://gateway.polymarket.us'; // Polymarket US public gateway (same host the polymarket-us SDK uses)
const POLL_MS = 20000;
const M = require('./model');
const PK = require('./picks');
const B = require('./books');
const ACC = require('./account');
const OWNER = require('./owner');
const SUM = require('./summary');
const AMOS_NTFY = require('./amos-notify');
const NBA = require('./nba'); // NBA mode: ids prefixed 'nba-'
const KAL = require('./kalshi'); // read-only Kalshi market data
const COLLEGE = require('./college'); // college picks: SHADOW list, off by default (config collegePicks.enabled); never reaches autobet
const COLLEGE_FILE = path.join(__dirname, 'data', 'college-shadow.json');
const KBET = require('./kalshi-bet');
const S2 = require('./score2');
const TAX = require('./taxlog');
const WK = require('./weekly'); // Monday-morning report to the phone // permanent buy/sell/settlement record for taxes // shadow Score v2 (display + backtest only; never used for bets) // Amos's manual Kalshi bets (preview → place)
const IDLE = require('./idle');
const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'nfl-live-board/1.0' } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
function qs(o) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v != null) [].concat(v).forEach(x => p.append(k, x));
  return p.toString();
}
const cache = new Map();
async function cached(key, ttl, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) return c.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } }));
  return out;
}

// game clock -> elapsed game seconds (OT period = 10 min)
function clockSecs(s) { const [m, x] = String(s || '0:00').split(':'); return num(m) * 60 + num(x); }
function elapsed(period, clock) {
  period = num(period) || 1;
  if (period <= 4) return (period - 1) * 900 + (900 - clockSecs(clock));
  return 3600 + (period - 5) * 600 + (600 - clockSecs(clock));
}

// ---------- ESPN normalisation ----------
function team(c) {
  const t = c.team || {};
  return {
    id: t.id, abbr: t.abbreviation, name: t.displayName, nick: t.name || t.shortDisplayName,
    city: t.location, color: t.color ? '#' + t.color : null, alt: t.alternateColor ? '#' + t.alternateColor : null,
    logo: t.logo || t.logos?.[0]?.href || null, score: num(c.score), record: c.records?.[0]?.summary || c.record?.[0]?.displayValue || '',
  };
}
function gameMeta(ev, comp) {
  comp = comp || ev.competitions?.[0];
  const st = comp.status || ev.status || {};
  const cs = comp.competitors || [];
  return {
    id: String(ev.id || comp.id), name: ev.name, short: ev.shortName, date: ev.date || comp.date,
    watch: require('./watch').info(comp, 'nfl', ev.date || comp.date),
    state: st.type?.state || 'pre', detail: st.type?.shortDetail || st.type?.detail || '',
    period: num(st.period), clock: st.displayClock || '0:00',
    t: st.type?.state === 'in' ? elapsed(st.period, st.displayClock) : st.type?.state === 'post' ? null : 0,
    home: team(cs.find(c => c.homeAway === 'home') || cs[0] || {}),
    away: team(cs.find(c => c.homeAway === 'away') || cs[1] || {}),
    possession: comp.situation?.possession || null,
    downDistance: comp.situation?.downDistanceText || comp.situation?.shortDownDistanceText || '',
  };
}

const CAT = { // ESPN box-score label -> our stat key
  passing: { 'C/ATT': 'cmpAtt', YDS: 'passYds', TD: 'passTD', INT: 'int' },
  rushing: { CAR: 'car', YDS: 'rushYds', TD: 'rushTD' },
  receiving: { REC: 'rec', YDS: 'recYds', TD: 'recTD', TGTS: 'tgt' },
};
const STATKEYS = ['passYds', 'passTD', 'int', 'cmp', 'att', 'rushYds', 'car', 'rushTD', 'recYds', 'rec', 'recTD', 'tgt', 'td'];

function parseBox(sum) {
  const players = new Map();
  for (const tb of sum.boxscore?.players || []) {
    const abbr = tb.team?.abbreviation;
    for (const cat of tb.statistics || []) {
      const map = CAT[cat.name]; if (!map) continue;
      const labels = cat.labels || [];
      for (const a of cat.athletes || []) {
        const at = a.athlete || {};
        let p = players.get(at.id);
        if (!p) {
          p = { id: String(at.id), name: at.displayName, short: at.shortName || '', jersey: at.jersey || '', team: abbr, pos: at.position?.abbreviation || '', stats: Object.fromEntries(STATKEYS.map(k => [k, 0])) };
          players.set(at.id, p);
        }
        labels.forEach((lab, i) => {
          const key = map[lab]; if (!key) return;
          if (key === 'cmpAtt') { const [c, t] = String(a.stats[i]).split('/'); p.stats.cmp = num(c); p.stats.att = num(t); }
          else p.stats[key] = num(a.stats[i]);
        });
        if (!p.pos) p.pos = cat.name === 'passing' ? 'QB' : '';
      }
    }
  }
  for (const p of players.values()) p.stats.td = p.stats.rushTD + p.stats.recTD;
  return players;
}

// --- play-by-play reconstruction (gives each player's stat curve over game time) ---
const NAME = "([A-Z][a-z]{0,2}\\.\\s?[A-Z][A-Za-z'\\-]+(?:\\s(?:St\\.\\s?)?[A-Z][A-Za-z'\\-]+)?)";
const RE_PASS = new RegExp(NAME + '\\s+pass\\b.*?\\bto\\s+' + NAME);
const RE_FIRST = new RegExp('^' + NAME);
function stripLead(t) { return String(t || '').replace(/^(\([^)]*\)\s*)+/, '').replace(/^\d+-[A-Z]\.[A-Za-z'\-]+\s+/, '').trim(); }

function nameIndex(players) {
  const idx = [];
  for (const p of players.values()) {
    const parts = (p.name || '').replace(/\s+(Jr\.?|Sr\.?|II|III|IV)$/i, '').split(/\s+/);
    idx.push({ p, first: (parts[0] || '').toLowerCase().replace(/[^a-z]/g, ''), last: parts.slice(1).join(' ').toLowerCase().replace(/[^a-z ]/g, '') });
  }
  return token => {
    if (!token) return null;
    const m = token.match(/^([A-Za-z]{1,3})\.\s?(.+)$/); if (!m) return null;
    const pre = m[1].toLowerCase(), last = m[2].toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+(jr|sr|ii|iii|iv)$/, '');
    const hits = idx.filter(x => (x.last === last || x.last.replace(/ /g, '') === last.replace(/ /g, '')) && x.first.startsWith(pre));
    return hits[0]?.p || null;
  };
}

function collectPlays(sum) {
  const seen = new Set(), out = [];
  const drives = [...(sum.drives?.previous || []), ...(sum.drives?.current ? [sum.drives.current] : [])];
  for (const d of drives) for (const pl of d.plays || []) {
    if (seen.has(pl.id)) continue; seen.add(pl.id);
    out.push({ ...pl, _team: d.team?.abbreviation });
  }
  for (const pl of sum.plays || []) if (!seen.has(pl.id)) { seen.add(pl.id); out.push(pl); }
  return out.map(p => ({ ...p, _t: elapsed(p.period?.number, p.clock?.displayValue) })).sort((a, b) => a._t - b._t || num(a.sequenceNumber) - num(b.sequenceNumber));
}

function buildSeries(sum, players, nowT, close = true) {
  const find = nameIndex(players);
  const run = new Map(); // id -> running stats
  const series = new Map(); // id -> {key: [[t,v],...]}
  const bump = (p, t, delta) => {
    if (!p) return;
    const r = run.get(p.id) || Object.fromEntries(STATKEYS.map(k => [k, 0]));
    const s = series.get(p.id) || Object.fromEntries(STATKEYS.map(k => [k, [[0, 0]]]));
    for (const [k, v] of Object.entries(delta)) { r[k] += v; s[k].push([t, r[k]]); }
    run.set(p.id, r); series.set(p.id, s);
  };
  for (const pl of collectPlays(sum)) {
    const type = (pl.type?.text || '').toLowerCase();
    const txt = stripLead(pl.text);
    if (/no play|nullified|reversed/i.test(pl.text || '') && !/reversed.*touchdown/i.test(pl.text || '')) continue;
    const y = num(pl.statYardage), t = pl._t;
    if (type.startsWith('pass') && (type.includes('reception') || type.includes('touchdown') || type === 'pass')) {
      const m = txt.match(RE_PASS); if (!m) continue;
      if (/incomplete/i.test(txt)) { bump(find(m[1]), t, { att: 1 }); continue; }
      const td = type.includes('touchdown') || /touchdown/i.test(txt) ? 1 : 0;
      bump(find(m[1]), t, { passYds: y, cmp: 1, att: 1, passTD: td });
      bump(find(m[2]), t, { recYds: y, rec: 1, tgt: 1, recTD: td, td });
    } else if (type.includes('incompletion')) {
      const m = txt.match(RE_PASS); if (m) { bump(find(m[1]), t, { att: 1 }); bump(find(m[2]), t, { tgt: 1 }); }
    } else if (type === 'rush' || type.includes('rushing touchdown')) {
      const m = txt.match(RE_FIRST); if (!m) continue;
      const td = type.includes('touchdown') ? 1 : 0;
      bump(find(m[1]), t, { rushYds: y, car: 1, rushTD: td, td });
    } else if (type.includes('interception')) {
      const m = txt.match(RE_FIRST); if (m) bump(find(m[1]), t, { int: 1, att: 1 });
    }
  }
  // close every curve at the box-score truth at "now"
  const out = {};
  for (const p of players.values()) {
    const s = series.get(p.id) || Object.fromEntries(STATKEYS.map(k => [k, [[0, 0]]]));
    for (const k of STATKEYS) {
      if (!close) continue;
      const arr = s[k], last = arr[arr.length - 1];
      if (nowT != null && nowT > last[0]) arr.push([nowT, p.stats[k]]);
      else if (last[1] !== p.stats[k]) arr.push([last[0], p.stats[k]]);
    }
    out[p.id] = s;
  }
  return out;
}

// ---------- providers (live) ----------
const live = {
  async scoreboard(dates) {
    const j = await cached('sb' + (dates || ''), 15000, () => getJSON(`${ESPN}/scoreboard${dates ? '?dates=' + dates : ''}`));
    return { week: j.week?.number, season: j.season?.year, games: (j.events || []).map(e => gameMeta(e)) };
  },
  async summary(id) { return cached('sum' + id, 12000, () => getJSON(`${ESPN}/summary?event=${id}`)); },
  async pm(p, q) { return getJSON(`${PM}${p}${q ? '?' + qs(q) : ''}`); },
};

// ---------- Polymarket US matching + recorder ----------
const tracked = new Map(); // gameId -> {event, markets:[], odds:[], checkedAt}
function loadTrack(id) {
  if (tracked.has(id)) return tracked.get(id);
  let tr = { event: null, markets: [], odds: [], checkedAt: 0 };
  try { tr = { ...tr, ...JSON.parse(fs.readFileSync(path.join(DATA_DIR, id + '.json'), 'utf8')) }; } catch {}
  if (tr.markets.length && !('kind' in tr.markets[0])) tr.markets = []; // old format
  tracked.set(id, tr); return tr;
}
function saveTrack(id) {
  const tr = tracked.get(id); if (!tr) return;
  fs.writeFile(path.join(DATA_DIR, id + '.json'), JSON.stringify(tr), () => {});
}
const low = s => String(s || '').toLowerCase();
const normName = s => low(s).replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, '').replace(/[^a-z]/g, '');
function mentions(text, tm) { const t = low(text); return [tm.nick, tm.name, tm.abbr && ` ${tm.abbr} `].some(x => x && t.includes(low(x))); }
const ABBR = { WSH: ['was', 'wsh'], LAR: ['lar', 'la'], JAX: ['jax', 'jac'], LV: ['lv', 'oak'] };
const sameTeam = (pmAbbr, tm) => pmAbbr && [low(tm.abbr), ...(ABBR[tm.abbr] || [])].includes(low(pmAbbr));

async function findEvent(g, P) {
  const tr = loadTrack(g.id);
  if (tr.event?.slug) return tr;
  if (Date.now() - tr.checkedAt < 5 * 60e3) return tr;
  tr.checkedAt = Date.now();
  let evs = [];
  for (const query of [`${g.away.nick} ${g.home.nick}`, g.home.nick]) {
    try { const r = await P.pm('/v1/search', { query, limit: 25 }); evs.push(...(r.events || [])); } catch (e) { console.warn('[pm search]', e.message); }
    if (evs.length) break;
  }
  const start = new Date(g.date).getTime();
  const near = e => !e.startTime || Math.abs(new Date(e.startTime).getTime() - start) < 36 * 3600e3;
  const txt = e => ` ${e.title} ${String(e.slug).replace(/-/g, ' ')} `;
  const both = [...new Map(evs.map(e => [e.slug, e])).values()].filter(e => !e.closed && near(e) && mentions(txt(e), g.home) && mentions(txt(e), g.away));
  const main = both.find(e => /^nfl-/.test(e.slug)) || both[0];
  if (main) { tr.event = { slug: main.slug, title: main.title, startTime: main.startTime }; saveTrack(g.id); }
  return tr;
}

const STATMAP = { football_player_passing_yards: 'passYds', football_player_rushing_yards: 'rushYds', football_player_receiving_yards: 'recYds',
  football_player_receptions: 'rec', football_player_passing_touchdowns: 'passTD', football_player_touchdowns: 'td', football_player_interceptions_thrown: 'int',
  football_player_rushing_attempts: 'car', football_player_passing_completions: 'cmp', football_player_passing_attempts: 'att' };
function px(a) { if (a == null) return null; const n = parseFloat(a.value ?? a); return Number.isFinite(n) ? n : null; }
function normMarket(m) {
  const sides = m.marketSides || []; let bid = px(m.bestBidQuote), ask = px(m.bestAskQuote);
  let mid = bid != null && ask != null ? (bid + ask) / 2 : ask ?? bid;
  if (mid == null) { try { mid = num(JSON.parse(m.outcomePrices || '[]')[0]); } catch {} }
  const type = m.sportsMarketType || '';
  // spreads: Polymarket's first (priced) side is often the underdog "+x" while the title names the favourite "-x"
  if (m.marketType === 'spreads' && /^\+/.test(sides[0]?.description || '')) {
    const b = bid, a = ask; bid = a == null ? null : 1 - a; ask = b == null ? null : 1 - b; if (mid != null) mid = 1 - mid;
  }
  return { slug: m.slug, title: m.titleShort || m.title, full: m.title, type, kind: m.marketType || '', line: m.line ?? null,
    player: m.metadata?.playerName || null, stat: STATMAP[type] || null,
    teamA: sides[0]?.team?.abbreviation || null, teamB: sides[1]?.team?.abbreviation || null, sideA: sides[0]?.description || 'Yes', sideB: sides[1]?.description || 'No',
    bid, ask, mid: mid == null ? null : +mid.toFixed(4) };
}
const isGameLine = m => m.kind === 'moneyline' || /full_game_(spread|total)$/.test(m.type) || m.type === 'football_team_full_game_total';

async function pollOdds(g, P) {
  const tr = await findEvent(g, P);
  if (!tr.event) return tr;
  const r = await P.pm(`/v1/events/slug/${tr.event.slug}`);
  const rawMkts = r.event?.markets || [];
  tr.marketState = {};
  for (const rm of rawMkts) {
    // Polymarket US fields: status (MARKET_STATUS_*), closed, hidden. Not Gamma's resolved/umaResolutionStatus/winner.
    const status = String(rm.status || rm.marketStatus || '');
    const resolved = status === 'MARKET_STATUS_RESOLVED';
    const resolving = status === 'MARKET_STATUS_RESOLVING';
    const halted = status === 'MARKET_STATUS_HALTED' || !!(rm.halted || rm.halt);
    const closed = !!rm.closed || status === 'MARKET_STATUS_CLOSED' || resolved || resolving;
    const hidden = !!rm.hidden;
    let resolution = null;
    try { resolution = PK.parsePmResolution(rm); } catch {}
    tr.marketState[rm.slug] = { closed, hidden, halted, resolved, resolving, status, outcomePrices: rm.outcomePrices || null, resolution };
  }
  tr.markets = rawMkts.filter(m => {
    if (m.closed || m.hidden) return false;
    const st = String(m.status || '');
    if (st === 'MARKET_STATUS_CLOSED' || st === 'MARKET_STATUS_RESOLVING' || st === 'MARKET_STATUS_RESOLVED' || st === 'MARKET_STATUS_HALTED') return false;
    return true;
  }).map(normMarket);
  const snap = {};
  for (const m of tr.markets) {
    if (m.mid == null || !(isGameLine(m) || m.stat)) continue;
    snap[m.slug] = m.mid;
    if (m.kind === 'moneyline') snap[m.slug + '#b'] = +(1 - m.mid).toFixed(4);
    if (m.stat && m.bid != null && m.ask != null) { snap[m.slug + '|b'] = +(+m.bid).toFixed(3); snap[m.slug + '|a'] = +(+m.ask).toFixed(3); } // real bid/ask (YES terms) for the trade-vs-hold test
  }
  if (Object.keys(snap).length) { tr.odds.push({ t: Date.now(), gt: g.t, p: snap }); if (tr.odds.length > 2500) tr.odds.splice(0, tr.odds.length - 2500); }
  saveTrack(g.id);
  return tr;
}

function winProb(g, tr) {
  const ml = tr?.markets?.find(m => m.kind === 'moneyline' && m.mid != null); if (!ml) return null;
  const aIsAway = sameTeam(ml.teamA, g.away) || low(ml.sideA) === low(g.away.nick);
  return { away: aIsAway ? ml.mid : 1 - ml.mid, home: aIsAway ? 1 - ml.mid : ml.mid, slug: ml.slug, aIsAway };
}
function gameLines(g, tr) {
  const out = [];
  for (const m of tr.markets.filter(isGameLine)) {
    if (m.kind === 'moneyline') {
      out.push({ key: m.slug, label: `${m.sideA} to win`, sub: m.title, mid: m.mid, bid: m.bid, ask: m.ask, ord: 0 });
      out.push({ key: m.slug + '#b', label: `${m.sideB} to win`, sub: m.title, mid: m.mid == null ? null : +(1 - m.mid).toFixed(4), bid: m.ask == null ? null : 1 - m.ask, ask: m.bid == null ? null : 1 - m.bid, ord: 0 });
    } else out.push({ key: m.slug, label: m.title, sub: m.full, mid: m.mid, bid: m.bid, ask: m.ask, ord: m.kind === 'spreads' ? 1 : 2, line: Math.abs(num(m.line)) });
  }
  return out.sort((a, b) => a.ord - b.ord || (Math.abs((a.mid ?? 0) - 0.5) - Math.abs((b.mid ?? 0) - 0.5))).slice(0, 40);
}

// props: Polymarket ladders ("Josh Allen 250+ passing yards") -> per-player, per-stat
function attachProps(players, markets, g) {
  const byName = new Map([...players.values()].map(p => [normName(p.name), p]));
  for (const m of markets) {
    if (!m.stat || !m.player || m.line == null) continue;
    let p = byName.get(normName(m.player));
    if (!p) { // player has props but no box-score line yet (pre-game, or hasn't touched the ball)
      const team = sameTeam(m.teamA, g.home) ? g.home.abbr : sameTeam(m.teamA, g.away) ? g.away.abbr : (m.teamA || '').toUpperCase();
      p = { id: 'pm-' + normName(m.player), name: m.player, short: '', team, pos: '', stats: Object.fromEntries(STATKEYS.map(k => [k, 0])), pmOnly: true };
      players.set(p.id, p); byName.set(normName(m.player), p);
    }
    (p.props ||= []).push({ slug: m.slug, stat: m.stat, line: num(m.line), mid: m.mid, bid: m.bid, ask: m.ask, label: m.title });
  }
  for (const p of players.values()) (p.props ||= []).sort((a, b) => a.stat.localeCompare(b.stat) || a.line - b.line);
}

// ---------- demo provider (simulated game so you can see it without a live slate) ----------
const demo = (() => {
  const T0 = Date.now(), SPEED = 25; // 25 game seconds per real second
  const R = { BUF: [['3918298', 'Josh Allen', 'QB'], ['4379399', 'James Cook', 'RB'], ['4373678', 'Khalil Shakir', 'WR'], ['4385690', 'Dalton Kincaid', 'TE'], ['4635008', 'Keon Coleman', 'WR']],
    KC: [['3139477', 'Patrick Mahomes', 'QB'], ['4361529', 'Isiah Pacheco', 'RB'], ['15847', 'Travis Kelce', 'TE'], ['4683062', 'Xavier Worthy', 'WR'], ['4428331', 'Rashee Rice', 'WR']] };
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const short = n => n.split(' ')[0][0] + '.' + n.split(' ').slice(1).join(' ');
  const plays = []; let tt = 0, id = 1, off = 'KC', score = { BUF: 0, KC: 0 };
  while (tt < 3600) {
    const r = R[off], qb = r[0], pick = arr => arr[Math.floor(rnd() * arr.length)];
    const drive = 4 + Math.floor(rnd() * 7);
    for (let i = 0; i < drive && tt < 3600; i++) {
      tt += 25 + Math.floor(rnd() * 20); const per = Math.min(4, Math.floor(tt / 900) + 1), cl = Math.max(0, per * 900 - tt);
      const clock = `${Math.floor(cl / 60)}:${String(cl % 60).padStart(2, '0')}`;
      const td = i === drive - 1 && rnd() < 0.45;
      if (rnd() < 0.58) {
        const tgt = pick(r.slice(1)); const inc = !td && rnd() < 0.33; const y = inc ? 0 : Math.max(-2, Math.round(rnd() * rnd() * 38));
        plays.push({ id: id++, _off: off, _gt: tt, period: { number: per }, clock: { displayValue: clock }, statYardage: y,
          type: { text: inc ? 'Pass Incompletion' : td ? 'Passing Touchdown' : 'Pass Reception' },
          text: `(Shotgun) ${short(qb[1])} pass ${inc ? 'incomplete short right' : 'short middle'} to ${short(tgt[1])}${inc ? '.' : ` for ${y} yards${td ? ', TOUCHDOWN.' : '.'}`}` });
      } else {
        const rb = rnd() < 0.8 ? r[1] : r[0]; const y = Math.round(rnd() * rnd() * 22) - 1;
        plays.push({ id: id++, _off: off, _gt: tt, period: { number: per }, clock: { displayValue: clock }, statYardage: y,
          type: { text: td ? 'Rushing Touchdown' : 'Rush' }, text: `${short(rb[1])} up the middle to ${off} 40 for ${y} yards${td ? ', TOUCHDOWN.' : '.'}` });
      }
      if (td) score[off] += 7;
    }
    off = off === 'KC' ? 'BUF' : 'KC';
  }
  const gt = () => Math.min(3600, Math.floor((Date.now() - T0) / 1000 * SPEED) + 120);
  const team = (abbr, nick, city, color, home) => ({ homeAway: home ? 'home' : 'away', score: 0, team: { id: abbr, abbreviation: abbr, displayName: city + ' ' + nick, name: nick, location: city, color } });
  function summary() {
    const now = gt(), done = plays.filter(p => p._gt <= now), sc = { BUF: 0, KC: 0 };
    done.forEach(p => { if (/TOUCHDOWN/.test(p.text)) sc[p._off] += 7; });
    const per = Math.min(4, Math.floor(now / 900) + 1), cl = Math.max(0, per * 900 - now);
    const status = { period: per, displayClock: `${Math.floor(cl / 60)}:${String(cl % 60).padStart(2, '0')}`, type: { state: now >= 3600 ? 'post' : 'in', shortDetail: now >= 3600 ? 'Final' : `${Math.floor(cl / 60)}:${String(cl % 60).padStart(2, '0')} - ${['1st', '2nd', '3rd', '4th'][per - 1]}` } };
    const comps = [team('KC', 'Chiefs', 'Kansas City', 'e31837', true), team('BUF', 'Bills', 'Buffalo', '00338d', false)];
    comps[0].score = sc.KC; comps[1].score = sc.BUF;
    const sum0 = { drives: { previous: [{ team: { abbreviation: 'X' }, plays: done }] } };
    // box score = same plays, aggregated (so demo box and curves agree)
    const fake = new Map(); for (const [abbr, ros] of Object.entries(R)) for (const [pid, n, pos] of ros) fake.set(pid, { id: pid, name: n, team: abbr, pos, stats: Object.fromEntries(STATKEYS.map(k => [k, 0])) });
    const ser = buildSeries(sum0, fake, null, false);
    const box = Object.entries(R).map(([abbr, ros]) => ({ team: { abbreviation: abbr }, statistics: [
      { name: 'passing', labels: ['C/ATT', 'YDS', 'TD', 'INT'], athletes: ros.filter(x => x[2] === 'QB').map(([pid, n]) => ({ athlete: { id: pid, displayName: n, position: { abbreviation: 'QB' } }, stats: [`${lastv(ser, pid, 'cmp')}/${lastv(ser, pid, 'att')}`, lastv(ser, pid, 'passYds'), lastv(ser, pid, 'passTD'), lastv(ser, pid, 'int')] })) },
      { name: 'rushing', labels: ['CAR', 'YDS', 'TD'], athletes: ros.filter(x => lastv(ser, x[0], 'car')).map(([pid, n, pos]) => ({ athlete: { id: pid, displayName: n, position: { abbreviation: pos } }, stats: [lastv(ser, pid, 'car'), lastv(ser, pid, 'rushYds'), lastv(ser, pid, 'rushTD')] })) },
      { name: 'receiving', labels: ['REC', 'YDS', 'TD', 'TGTS'], athletes: ros.filter(x => lastv(ser, x[0], 'tgt')).map(([pid, n, pos]) => ({ athlete: { id: pid, displayName: n, position: { abbreviation: pos } }, stats: [lastv(ser, pid, 'rec'), lastv(ser, pid, 'recYds'), lastv(ser, pid, 'recTD'), lastv(ser, pid, 'tgt')] })) },
    ] }));
    return { header: { id: 'demo1', competitions: [{ id: 'demo1', date: new Date(T0 - 600e3).toISOString(), status, competitors: comps }] }, boxscore: { players: box }, drives: sum0.drives, _now: now, _sc: sc };
  }
  function lastv(ser, pid, k) { const a = ser[pid]?.[k]; return a ? a[a.length - 1][1] : 0; }
  const LAD = [['Josh Allen', 'football_player_passing_yards', 'Pass Yds', 'buf', [175, 200, 225, 250, 275, 300], 240],
    ['Patrick Mahomes', 'football_player_passing_yards', 'Pass Yds', 'kc', [200, 225, 250, 275, 300], 255],
    ['Travis Kelce', 'football_player_receiving_yards', 'Rec Yds', 'kc', [40, 50, 60, 70, 80], 58],
    ['James Cook', 'football_player_rushing_yards', 'Rush Yds', 'buf', [50, 60, 70, 80, 90], 68],
    ['Khalil Shakir', 'football_player_receptions', 'Rec', 'buf', [3, 4, 5, 6, 7], 5],
    ['Isiah Pacheco', 'football_player_touchdowns', 'TD', 'kc', [1, 2], 0.6]];
  const sig = x => 1 / (1 + Math.exp(-x));
  const q = v => ({ value: Math.min(0.99, Math.max(0.01, v)).toFixed(2), currency: 'USD' });
  const mk = (o, v) => ({ ...o, closed: false, hidden: false, bestBidQuote: q(v - 0.01), bestAskQuote: q(v + 0.01) });
  const P = {
    async scoreboard() {
      const s = summary(); const ev = { id: 'demo1', name: 'Buffalo Bills at Kansas City Chiefs', shortName: 'BUF @ KC', date: s.header.competitions[0].date, competitions: s.header.competitions };
      const pre = { id: 'demo2', name: 'Detroit Lions at Philadelphia Eagles', shortName: 'DET @ PHI', date: new Date(Date.now() + 3 * 3600e3).toISOString(),
        competitions: [{ status: { period: 0, displayClock: '0:00', type: { state: 'pre', shortDetail: 'Today 3:25 PM' } }, competitors: [team('PHI', 'Eagles', 'Philadelphia', '004c54', true), team('DET', 'Lions', 'Detroit', '0076b6', false)] }] };
      return { week: 12, season: 2026, games: [gameMeta(ev), gameMeta(pre)] };
    },
    async summary(gid) { if (gid !== 'demo1') throw new Error('no data'); return summary(); },
    async pm(p) {
      if (p === '/v1/search') return { events: [{ slug: 'nfl-buf-kc-demo', title: 'BUF Bills vs. KC Chiefs', startTime: new Date(T0).toISOString(), closed: false }] };
      const s = summary(), prog = s._now / 3600, box = [...parseBox(s).values()];
      const stat = (n, k) => box.find(x => x.name === n)?.stats[k] ?? 0;
      const d = s._sc.BUF - s._sc.KC, pb = sig(d * (0.08 + 0.25 * prog) - 0.2);
      const markets = [mk({ slug: 'aec-nfl-buf-kc-demo', title: 'BUF Bills vs KC Chiefs', titleShort: 'BUF vs KC', marketType: 'moneyline', sportsMarketType: 'football_team_full_game_winner',
        marketSides: [{ description: 'Bills', team: { abbreviation: 'buf' } }, { description: 'Chiefs', team: { abbreviation: 'kc' } }] }, pb)];
      for (const ln of [1.5, 2.5, 3.5]) markets.push(mk({ slug: 'asc-kc-' + ln, title: `Chiefs win by over ${ln}`, titleShort: `KC -${ln}`, marketType: 'spreads', sportsMarketType: 'football_team_full_game_spread', line: ln,
        marketSides: [{ description: '-' + ln, team: { abbreviation: 'kc' } }, { description: '+' + ln, team: { abbreviation: 'buf' } }] }, sig(-d * 0.15 - ln * 0.12)));
      markets.push(mk({ slug: 'tot-48', title: 'Total points over 48.5', titleShort: 'O 48.5', marketType: 'totals', sportsMarketType: 'football_team_full_game_total', line: 48.5, marketSides: [{ description: 'Over' }, { description: 'Under' }] }, sig((s._sc.BUF + s._sc.KC - 48.5 * prog) / 8)));
      const key = { football_player_passing_yards: 'passYds', football_player_receiving_yards: 'recYds', football_player_rushing_yards: 'rushYds', football_player_receptions: 'rec', football_player_touchdowns: 'td' };
      for (const [name, type, lab, tm, lines, proj] of LAD) {
        const cur = stat(name, key[type]), exp = cur + proj * (1 - prog);
        for (const L of lines) markets.push(mk({ slug: `prop-${name}-${L}`.replace(/\s/g, ''), title: `${name} ${L}+ ${lab.toLowerCase()}`, titleShort: `${name} ${L}+ ${lab}`, marketType: 'props', sportsMarketType: type, line: L,
          metadata: { playerName: name, statLabel: lab }, marketSides: [{ description: 'Yes', team: { abbreviation: tm } }, { description: 'No', team: { abbreviation: tm } }] }, cur >= L ? 0.995 : sig((exp - L) / (proj * 0.25 + 0.6))));
      }
      return { event: { slug: 'nfl-buf-kc-demo', title: 'BUF Bills vs. KC Chiefs', markets } };
    },
  };
  return P;
})();

const P = DEMO ? demo : live;

// ---------- API ----------
const f1 = (v, d = 1) => v == null || !Number.isFinite(v) ? '–' : v.toFixed(d);
const pc = v => v == null || !Number.isFinite(v) ? '–' : v.toFixed(0) + '%';
const ord = n => n == null ? '' : n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');
function posStats(p, opp, injOpp) {
  if (!p) return [];
  const R = opp?.rank || {};
  const cbOut = (injOpp || []).filter(i => /CB|S\b|DB/.test(i.pos) && /out|doubt|quest/i.test(i.status)).length;
  if (p.pos === 'QB') return [['Dropbacks / g', f1(p.dbPg)], ['Air yds / att', f1(p.aypa)], ['CPOE', f1(p.cpoe)], ['Pressured', pc(p.pressPct)], ['Pressure → sack', pc(p.p2s)],
    ['Rush att / g', f1(p.carPg)], ['RZ rushes', p.qbRzRush ?? '–'], ['Opp pass D', `${ord(R.dEpaDb)} softest`, 'EPA/dropback allowed (DVOA stand-in)'], ['Opp DBs hurt', cbOut ? `${cbOut} on report` : 'none']];
  if (p.pos === 'RB' || p.pos === 'FB') return [['Snap share', pc(p.snapPct)], ['Carry share', pc(p.carShare)], ['Target share', pc(p.tgtShare)], ['Goal-line share', pc(p.glShare), 'carries inside the 10'],
    ['Inside-5 carries', p.in5Car ?? '–'], ['Yds before contact', f1(p.ybc)], ['Rush yds over exp', f1(p.ryoe, 2), 'per carry, Next Gen Stats'], ['Opp YPC allowed', `${f1(opp?.def?.ypc, 2)} (${ord(R.dYpc)} most)`], ['Opp stuff rate', `${pc(opp?.def?.stuff)}`]];
  const wopr = p.tgtShare != null && p.airShare != null ? (1.5 * p.tgtShare + 0.7 * p.airShare) / 100 : null;
  if (p.pos === 'WR') return [['WOPR', f1(wopr, 2), 'weighted opportunity: 1.5×target share + 0.7×air-yards share'], ['Target share', pc(p.tgtShare)], ['Air yds share', pc(p.airShare)], ['Tgt / team dropback', f1(p.tpd, 2), 'TPRR stand-in (routes are paid data)'], ['Yds / team dropback', f1(p.ypd, 2), 'YPRR stand-in'],
    ['Snap share', pc(p.snapPct), 'routes-run stand-in'], ['RZ target share', pc(p.rzTgtShare)], ['aDOT', f1(p.adot)], ['Separation', f1(p.sep), 'yards, Next Gen Stats'], ['Opp vs WR', `${ord(R.vsWR)} most yds allowed`]];
  if (p.pos === 'TE') return [['WOPR', f1(wopr, 2), 'weighted opportunity rating'], ['Snap share', pc(p.snapPct), 'route-participation stand-in'], ['Target share', pc(p.tgtShare)], ['RZ target share', pc(p.rzTgtShare)], ['Tgt / team dropback', f1(p.tpd, 2), 'TPRR stand-in'],
    ['Yds / team dropback', f1(p.ypd, 2)], ['aDOT', f1(p.adot)], ['Opp vs TE', `${ord(R.vsTE)} most yds allowed`]];
  return [];
}
function teamCtx(t, opp, mkt, abbr) {
  if (!t) return null; const R = t.rank, O = opp?.rank || {};
  const g = k => M.grade(O[k]);
  return {
    abbr, implied: mkt?.implied?.[abbr] ?? null,
    offense: [['Plays / g', f1(t.playsPg), R.playsPg], ['Sec / play (neutral)', f1(t.secPerPlay), R.secPerPlay], ['Pass rate over exp', (t.proe > 0 ? '+' : '') + f1(t.proe) + '%', R.proe], ['Neutral pass rate', pc(t.neutralPass), R.neutralPass],
      ['RZ trips / g', f1(t.rzTripsPg), R.rzTripsPg], ['RZ TD rate', pc(t.rzTdPct), R.rzTdPct], ['Sack rate allowed', pc(t.sackRate), R.sackRate], ['Pressure allowed', pc(t.pressRate), R.pressRate], ['Points / g', f1(t.ptsPg), R.ptsPg]],
    defense: [['EPA / dropback', f1(t.def.epaDb, 3), R.dEpaDb], ['Yds / carry', f1(t.def.ypc, 2), R.dYpc], ['Stuff rate', pc(t.def.stuff), R.dStuff], ['Sack rate', pc(t.def.sackRate), R.dSack], ['Pressure rate', pc(t.def.pressRate), R.dPress], ['Takeaways / g', f1(t.def.toPg), R.dTo], ['20+ yd passes allowed / g', f1(t.def.explPassPg), R.dExplPass], ['15+ yd runs allowed / g', f1(t.def.explRushPg), R.dExplRush]],
    vsPos: ['QB', 'RB', 'WR', 'TE'].map(k => ({ pos: k, ydsPg: t.def.vs[k].ydsPg, tdPg: t.def.vs[k].tdPg, rank: R['vs' + k], tdRank: R['vs' + k + 'td'] })),
    grades: { QB: g('vsQB'), RB: g('vsRB'), WR: g('vsWR'), TE: g('vsTE') }, // this offence's matchup vs the opposing defence (A = softest)
    kicker: [['FGA / g', f1(t.fgaPg)], ['FG %', pc(t.fgPct)], ['40+ yds', t.fg40], ['Long', t.fgLong || '–'], ['Drives ending in FG', pc(t.fgDrivePct)]],
    dst: [['Opp sack rate allowed', pc(opp?.sackRate)], ['Opp turnovers / drive', pc(opp?.toPerDrive)], ['Own pressure rate', pc(t.def.pressRate)], ['Returns / g', f1(t.returnsPg)], ['Return yds / g', f1(t.retYdsPg, 0)]],
    roof: t.roof, injuries: t.injuries,
  };
}

async function gameDetail(id) {
  const sum = await P.summary(id);
  const comp = sum.header?.competitions?.[0] || {};
  const meta = gameMeta({ id, name: sum.header?.name, date: comp.date, competitions: [comp] }, comp);
  const players = parseBox(sum);
  const endT = meta.state === 'in' ? meta.t : meta.state === 'post' ? Math.max(3600, ...collectPlays(sum).map(p => p._t)) : 0;
  const series = buildSeries(sum, players, endT);
  const tr = meta.state === 'post' && loadTrack(id).markets.length && !PK.needsGradeGid(id) ? loadTrack(id) : await pollOdds(meta, P).catch(e => (console.warn('[odds]', e.message), loadTrack(id)));
  attachProps(players, tr.markets, meta);
  const flat = Object.fromEntries(STATKEYS.map(k => [k, [[0, 0], [endT || 0, 0]]]));
  // ---- model layer ----
  let model = null; try { model = await M.load(); } catch (e) { console.warn('[model]', e.message); }
  const H = M.nflv(meta.home.abbr), A = M.nflv(meta.away.abbr);
  const mkt = M.marketContext(tr.markets, H, A);
  const T = model?.teams || {};
  const gi = sum.gameInfo || {};
  const espnInj = {}; for (const ti of sum.injuries || []) espnInj[M.nflv(ti.team?.abbreviation)] = (ti.injuries || []).map(i => ({ name: i.athlete?.displayName, pos: i.athlete?.position?.abbreviation, status: i.status, injury: i.details?.type || '' }));
  const ctx = { market: mkt, home: teamCtx(T[H], T[A], mkt, H), away: teamCtx(T[A], T[H], mkt, A),
    venue: gi.venue ? { name: gi.venue.fullName, indoor: !!gi.venue.indoor, grass: !!gi.venue.grass } : null,
    weather: gi.weather ? { temp: gi.weather.temperature, text: gi.weather.displayValue || '', wind: gi.weather.gust ?? null } : null, modelWeek: model?.week, season: model?.season };
  for (const k of ['home', 'away']) if (ctx[k]) { const ab = k === 'home' ? H : A; if (espnInj[ab]?.length) ctx[k].injuries = espnInj[ab]; }
  const prog = meta.state === 'in' ? Math.min(1, meta.t / 3600) : meta.state === 'post' ? 1 : 0;
  mkt.weather = { wind: ctx.weather?.wind ?? null, indoor: !!ctx.venue?.indoor };
  let books = null; // fetched below only if this game has a candidate play (saves Odds API credits)
  const OUT = /out|doubt|injured reserve|\bir\b|pup|suspend/i;
  const sch = model?.sched?.[id] || null;
  if (sch) ctx.rest = { [M.nflv(sch.away)]: sch.awayRest, [M.nflv(sch.home)]: sch.homeRest, div: sch.div, qbs: { [M.nflv(sch.away)]: sch.awayQbName, [M.nflv(sch.home)]: sch.homeQbName } };
  const teamExtra = {};
  for (const [side, tm] of [['home', H], ['away', A]]) {
    const inj = (ctx[side]?.injuries || []).filter(i => OUT.test(i.status || ''));
    const lastWk = Math.max(0, ...Object.values(model?.players || {}).filter(p => p.team === tm).map(p => p.lastWk || 0));
    let vt = 0, vc = 0; const names = [];
    for (const i of inj) { const gs = model?.nameIdx[tm + '|' + M.norm(i.name)]; const pp = gs && model.players[gs]; if (!pp || (pp.lastWk || 0) < lastWk - 1) continue; // only players who were active recently
      const t1 = (pp.tgtShare || 0) / 100, c1 = pp.pos === 'RB' ? (pp.carShare || 0) / 100 : 0; if (t1 + c1 < 0.08) continue; vt += t1; vc += c1; names.push(`${i.name} (${i.status})`); }
    vt = Math.min(vt, 0.6); vc = Math.min(vc, 0.7);
    const vac = { tgt: Math.min(1.45, 1 + 0.7 * vt / (1 - vt)), car: Math.min(1.6, 1 + 0.7 * vc / (1 - vc)), note: names.length ? `${names.join(', ')} out: ${Math.round(vt * 100)}% of targets${vc ? `, ${Math.round(vc * 100)}% of carries` : ''} to redistribute` : '' , out: new Set(inj.map(i => M.norm(i.name))) };
    const oppSide = side === 'home' ? 'away' : 'home';
    const dOut = (ctx[oppSide]?.injuries || []).filter(i => OUT.test(i.status || ''));
    const cov = dOut.filter(i => /^(CB|S|FS|SS|DB|NB)$/.test(i.pos)).length, front = dOut.filter(i => /^(DE|DT|DL|NT|LB|OLB|ILB|MLB|EDGE)$/.test(i.pos)).length;
    teamExtra[tm] = { vac, dInj: { cov: Math.min(1.1, 1 + 0.03 * cov), front: Math.min(1.08, 1 + 0.02 * front), note: `${cov} DBs, ${front} front-seven out for the opponent` } };
    if (ctx[side]) ctx[side].vacated = vac.note; if (ctx[side]) ctx[side].oppDefOut = { cov, front };
  }
  // price movement per prop since recording began (first snapshot vs now)
  const moves = {}; const first = tr.odds[0]?.p || {}, lastP = tr.odds[tr.odds.length - 1]?.p || {};
  for (const k of Object.keys(lastP)) if (first[k] != null) moves[k] = lastP[k] - first[k];
  // ---- live context (items 1-4): script, today's sample, in-game injuries ----
  const isLive = meta.state === 'in';
  const liveTeam = {};
  const frozenNames = new Set();
  if (isLive) {
    for (const [tm, me, op] of [[H, meta.home, meta.away], [A, meta.away, meta.home]]) {
      const tot = { tgt: 0, car: 0, att: 0 };
      for (const p of players.values()) if (M.nflv(p.team) === tm) { tot.tgt += p.stats.tgt || 0; tot.car += p.stats.car || 0; tot.att += p.stats.att || 0; }
      liveTeam[tm] = { margin: (me.score || 0) - (op.score || 0), tot };
    }
    // injuries announced in play-by-play ("... was injured", "injured during the play")
    const find = (() => { const idx = [...players.values()].map(p => ({ p, last: M.norm((p.name || '').split(' ').slice(1).join(' ')), first: M.norm((p.name || '').split(' ')[0]) })); return tok => { const m = String(tok).match(/^([A-Za-z]{1,3})\.\s?(.+)$/); if (!m) return null; const pre = m[1].toLowerCase(), last = M.norm(m[2]); return idx.find(x => x.last === last && x.first.startsWith(pre))?.p || null; }; })();
    for (const pl of collectPlays(sum).slice(-40)) { const tx = String(pl.text || ''); if (!/injur|carted off|being evaluated|ruled out/i.test(tx)) continue;
      for (const m of tx.matchAll(/([A-Z][a-z]{0,2}\.\s?[A-Z][A-Za-z'\-]+)\s+(?:was\s+)?(?:injured|is being evaluated|ruled out|carted)/g)) { const hit = find(m[1]); if (hit) frozenNames.add(M.norm(hit.name)); } }
  }
  const liveMult = (np, p, proj, tm) => {
    if (!isLive || !np || !proj) return null;
    const L = liveTeam[tm]; if (!L) return null;
    const margin = L.margin, pr = proj.passRate || 0.55;
    const livePR = Math.max(0.3, Math.min(0.85, pr - 0.010 * Math.max(-21, Math.min(21, margin)) * Math.min(1, prog * 1.4)));
    const passM = livePR / pr, rushM = (1 - livePR) / (1 - pr);
    const garbage = prog > 0.75 && Math.abs(margin) >= 21 ? (margin > 0 ? 0.6 : 0.85) : 1;
    const S = p.stats || {}, cl = (v, a, b) => Math.max(a, Math.min(b, v));
    const blend = (today, season, w) => season > 0 && Number.isFinite(today) ? cl((w * today + (1 - w) * season) / season, 0.5, 1.8) : 1;
    const shT = blend(L.tot.tgt ? (S.tgt || 0) / L.tot.tgt : NaN, (np.tgtShare || 0) / 100, L.tot.tgt / (L.tot.tgt + 30));
    const shC = blend(L.tot.car ? (S.car || 0) / L.tot.car : NaN, (np.carShare || 0) / 100, L.tot.car / (L.tot.car + 25));
    const effR = blend(S.tgt ? (S.recYds || 0) / S.tgt : NaN, np.ypt || 0, (S.tgt || 0) / ((S.tgt || 0) + 12));
    const effU = blend(S.car ? (S.rushYds || 0) / S.car : NaN, np.ypc || 0, (S.car || 0) / ((S.car || 0) + 15));
    const effP = blend(S.att ? (S.passYds || 0) / S.att : NaN, np.attPg ? np.passYdsPg / np.attPg : 0, (S.att || 0) / ((S.att || 0) + 20));
    const g = garbage;
    const mult = { rec: passM * shT * g, tgt: passM * shT * g, recYds: passM * shT * effR * g, car: rushM * shC * g, rushYds: rushM * shC * effU * g,
      att: passM * g, cmp: passM * g, passYds: passM * effP * g, passTD: passM * g, int: passM * g, td: g };
    const close = prog > 0.7 && Math.abs(margin) <= 8;
    const note = `Live: ${margin > 0 ? 'up' : margin < 0 ? 'down' : 'tied'} ${Math.abs(margin) || ''} · pass rate ${Math.round(livePR * 100)}%${garbage < 1 ? ' · garbage time' : ''}`.replace('  ', ' ');
    return { mult, sdMult: close ? 1.3 : 1, note, livePR, margin };
  };
  const injOf = (tm, name) => { const side = tm === H ? 'home' : 'away'; const n = M.norm(name); const hit = (ctx[side]?.injuries || []).find(i => M.norm(i.name) === n); return hit?.status || ''; };
  // QBs per team with priced passing props: more than one -> starter is uncertain
  const qbProps = {}; for (const p of players.values()) if ((p.props || []).some(x => x.stat === 'passYds' || x.stat === 'cmp' || x.stat === 'att')) (qbProps[M.nflv(p.team)] ||= new Set()).add(p.name);
  const list = [...players.values()].map(p => {
    const tm = M.nflv(p.team), opp = tm === H ? A : H;
    const gsis = model ? (model.espn[p.id] || model.nameIdx[tm + '|' + M.norm(p.name)] || model.nameIdx['*|' + M.norm(p.name)]) : null;
    const np = gsis ? model.players[gsis] : null;
    const ex = teamExtra[tm] || {};
    const proj = np ? M.project(np, T[tm], T[opp], model.lg, mkt, tm, { vac: ex.vac?.out?.has(M.norm(p.name)) ? null : ex.vac, dInj: ex.dInj }) : null;
    const listedQb = sch ? (tm === M.nflv(sch.home) ? sch.homeQb : sch.awayQb) : null;
    const notStarter = meta.state === 'pre' && np?.pos === 'QB' && listedQb && gsis && gsis !== listedQb;
    const status = injOf(tm, p.name);
    const qbBattle = (qbProps[tm]?.size || 0) > 1 && meta.state !== 'in' && np?.pos === 'QB';
    const live = liveMult(np, p, proj, tm), frozen = isLive && frozenNames.has(M.norm(p.name));
    const _risk = { status, live, frozen, qbBattle: qbBattle && !listedQb, notStarter, moves, vacTgt: ex.vac?.tgt > 1.01 && !ex.vac?.out?.has(M.norm(p.name)), vacCar: ex.vac?.car > 1.01 && !ex.vac?.out?.has(M.norm(p.name)) };
    const props = M.propEdges(proj, np, p.props || [], p.stats, prog, _risk);
    const best = props.filter(x => x.best).sort((a, b) => b.best.score - a.best.score)[0] || null;
    return { ...p, _risk, _proj: proj, _np: np, _rawProps: p.props || [], frozen, live: live ? { note: live.note, margin: live.margin } : null, status, why: props.find(x => x.why)?.why || '', pos: p.pos || np?.pos || '', series: series[p.id] || flat, props, score: best?.best?.score ?? null, verdict: best?.verdict ?? null,
      ctx: posStats(np, T[opp], ctx[opp === H ? 'home' : 'away']?.injuries), proj: proj ? { mean: proj.mean, steps: proj.steps } : null, season: np ? { gp: np.gp, snapPct: np.snapPct } : null };
  });
  if (meta.state === 'pre' && B.config().oddsApiKey) {
    const cand = list.flatMap(p => p.props.filter(x => x.best && x.best.score >= 60).map(x => x.stat));
    if (cand.length) {
      books = await B.forGame(meta.home.name, meta.away.name, meta.date, cand).catch(() => null);
      if (books) for (const p of list) { const bk = books[B.norm(p.name)]; if (!bk || !p._risk) continue;
        p.props = M.propEdges(p._proj, p._np, p._rawProps, p.stats, prog, { ...p._risk, book: bk });
        const best = p.props.filter(x => x.best).sort((a, b) => b.best.score - a.best.score)[0] || null; p.score = best?.best?.score ?? null; p.verdict = best?.verdict ?? null; }
    }
  }
  // Kalshi: same projections and scoring, Kalshi prices and fee. Kept out of `top` so picks, alerts and autobet never see it.
  let kalshiTop = [];
  if (meta.state !== 'post') {
    try {
      const byName = new Map();
      for (const m of KAL.props(meta.date, A, H)) { const k = M.norm(m.player); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(m); }
      const seenK = new Set();
      kalshiTop = list.flatMap(p => {
        const mk = byName.get(M.norm(p.name)); if (!mk || !p._risk) return [];
        mk.sort((a, b) => a.stat.localeCompare(b.stat) || a.line - b.line);
        return M.propEdges(p._proj, p._np, mk, p.stats, prog, { ...p._risk, moves: {}, book: books?.[B.norm(p.name)] }).filter(x => x.best && x.best.score >= 65)
          .map(x => ({ market: 'kalshi', ticker: x.ticker, series: x.series, player: p.name, pid: p.id, team: p.team, pos: p.pos, stat: x.stat, line: x.line, label: x.label, slug: x.slug, live: isLive, held: null, mktMedian: x.mktMedian, steps: p.proj?.steps || [], prof: (p.ctx || []).slice(0, 5), cur: p.stats?.[x.stat] ?? 0, opp: M.nflv(p.team) === H ? A : H, implied: mkt.implied?.[M.nflv(p.team)] ?? null, spread: mkt.spread, fav: mkt.fav, gstate: meta.state, ...x.best, model: x.model, mid: x.mid, bid: x.bid, ask: x.ask, verdict: x.verdict, proj: x.proj }));
      }).sort((a, b) => b.score - a.score).filter(x => { const k = x.pid + x.stat; if (seenK.has(k)) return false; seenK.add(k); return true; }).slice(0, 25);
    } catch (e) { console.warn('[kalshi top]', e.message); }
  }
  for (const p of list) { delete p._risk; delete p._proj; delete p._np; delete p._rawProps; }
  // [guard] data-presence flags for autobet: ESPN injury section present, last market-quote time, live box score present
  const injFeed = Array.isArray(sum.injuries), pxAt = tr.odds[tr.odds.length - 1]?.t || null, statsOk = !isLive || (sum.boxscore?.players || []).length > 0;
  const seen = new Set();
  const top = list.flatMap(p => p.props.filter(x => x.best && x.best.score >= 65).map(x => ({ player: p.name, pid: p.id, team: p.team, pos: p.pos, stat: x.stat, line: x.line, label: x.label, slug: x.slug, live: isLive, held: heldMap()[x.slug] || null, mktMedian: x.mktMedian, steps: p.proj?.steps || [], prof: (p.ctx || []).slice(0, 5), cur: p.stats?.[x.stat] ?? 0, opp: M.nflv(p.team) === H ? A : H, implied: mkt.implied?.[M.nflv(p.team)] ?? null, spread: mkt.spread, fav: mkt.fav, gstate: meta.state, injFeed, pxAt, statsOk, ...x.best, model: x.model, mid: x.mid, bid: x.bid, ask: x.ask, verdict: x.verdict, proj: x.proj })))
    .sort((a, b) => b.score - a.score).filter(x => { const k = x.pid + x.stat; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 25);
  ctx.books = B.status(); ctx.booksMatched = !!books;
  return { meta, players: list, ctx, top, kalshiTop, market: { event: tr.event, win: winProb(meta, tr), lines: gameLines(meta, tr), odds: tr.odds.slice(-1500), count: tr.markets.length, marketState: tr.marketState || {} }, demo: DEMO, updated: Date.now() };
}
const detailCache = new Map();
function heldMap() { const out = {}; for (const p of lastAccount?.positions || []) if (p.qty > 0) out[p.slug] = { side: p.side, qty: p.qty }; return out; }
let lastAccount = null;
async function gameDetailCached(id) { if (String(id).startsWith('nba-')) return NBA.gameDetailCached(id); const c = detailCache.get(id); if (c && Date.now() - c.t < 20000) return c.v; const v = await gameDetail(id); detailCache.set(id, { t: Date.now(), v }); return v; }
function marketIndex() { // slug -> {market info, game, current model view}
  const idx = {};
  for (const [gid, tr] of tracked) for (const m of tr.markets || []) idx[m.slug] = { ...m, gid, eventTitle: tr.event?.title };
  for (const [gid, tr] of tracked) if (tr.marketState) for (const [slug, st] of Object.entries(tr.marketState)) { if (!idx[slug]) idx[slug] = { slug, gid }; Object.assign(idx[slug], { marketState: st, closed: st.closed, hidden: st.hidden, halted: st.halted, resolved: st.resolved, resolving: st.resolving, status: st.status }); }
  for (const { v: d } of detailCache.values()) for (const p of d.players) for (const x of p.props) if (idx[x.slug]) Object.assign(idx[x.slug], { player: p.name, pid: p.id, stat: x.stat, line: x.line, model: x.model, best: x.best, verdict: x.verdict, cur: p.stats?.[x.stat] ?? 0, game: `${d.meta.away.abbr} @ ${d.meta.home.abbr}`, state: d.meta.state, detail: d.meta.detail });
  return { ...NBA.marketIndex(), ...idx }; // NFL entries win on any slug clash
}
// /api/picks body, built once and cached (prod's graded log is slow or down at times; never make the phone wait on it)
let PICKS_SWR = { t: 0, v: null, busy: false }, PROD_PICKS = { t: 0, v: null }, FULL_PICKS = { t: 0, v: null };
async function buildPicks(force) {
  const account = await accountView(force);
  const amosSlugs = (account.positions || []).filter(p => p.by === 'Amos').map(p => p.slug);
  let picksView = null;
  if (B.config().viewerMode) { const base = String(B.config().garyOrdersUrl || '').replace(/\/api\/gary-orders.*$/, '');
    if (/^https?:\/\//.test(base) && (force || Date.now() - PROD_PICKS.t > 60e3 || !PROD_PICKS.v)) {
      try { const u0 = base + '/api/picks', r = await fetch(u0, { signal: AbortSignal.timeout(PROD_PICKS.v ? 10000 : 15000) }).catch(async () => { await new Promise(z => setTimeout(z, 5000)); return fetch(u0, { signal: AbortSignal.timeout(15000) }); }); if (r.ok) { const j = await r.json(); delete j.account; delete j.limits; delete j.books; delete j.updated; PROD_PICKS = { t: Date.now(), v: { ...j, source: 'prod' } }; PICKS_PROXY = { ok: true, t: Date.now() }; } else PICKS_PROXY = { ok: false, t: Date.now(), error: 'HTTP ' + r.status }; }
      catch (e) { PICKS_PROXY = { ok: false, t: Date.now(), error: e.message }; PROD_PICKS.t = Date.now(); } }
    picksView = PROD_PICKS.v ? { ...PROD_PICKS.v, ...(PICKS_PROXY?.ok === false ? { stale: true } : {}) } : null; }
  const out = { ...(picksView || PK.summary({ excludeSlugs: amosSlugs })), limits: ACC.limits(), books: B.status(), account, updated: Date.now() };
  if (!FULL_PICKS.v) { try { S2.refit(out.picks || []); } catch {} } // the full log, once fetched, gives the better fit
  return out;
}
async function weeklyLines(withTradeTest) {
  let picks = FULL_PICKS.v; if (!picks) { try { const base = String(B.config().garyOrdersUrl || '').replace(/\/api\/gary-orders.*$/, ''); const r = await fetch(base + '/api/picks?limit=all', { signal: AbortSignal.timeout(15000) }); if (r.ok) { const j = await r.json(); picks = j.picks || []; FULL_PICKS = { t: Date.now(), v: picks }; } } catch {} }
  picks = picks || (PICKS_SWR.v && PICKS_SWR.v.picks) || [];
  const nfl = picks.filter(p => p.sport ? p.sport === 'nfl' : !/nba/.test(String(p.slug || ''))), v = PICKS_SWR.v || await buildPicks(false).catch(() => null);
  return WK.build({ picks, account: (v && v.account) || {}, s2: { backtest: S2.backtest(nfl) }, withTradeTest });
}
async function weeklySend() { const lines = await weeklyLines(true);
  await require('./notify-style').send({ who: 'amos', verb: 'WEEKLY REPORT', what: new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }), priority: 3, tab: 'results', line1: lines.join('\n') });
  WK.markSent(lines); return lines; }
setInterval(() => { if (WK.due()) weeklySend().catch(e => console.warn('[weekly]', e.message)); }, 10 * 60e3);
async function taxSync() { const v = PICKS_SWR.v || await buildPicks(false).catch(() => null); return TAX.sync({ pmTrades: (v && v.account && v.account.trades) || [], owner: slug => { try { return OWNER.isArbSlug(slug) ? 'Artie' : null; } catch { return null; } } }); }
setInterval(() => taxSync().catch(e => console.warn('[taxlog]', e.message)), 30 * 60e3); setTimeout(() => taxSync().catch(() => {}), 20e3);
setTimeout(() => buildPicks(false).then(v => { PICKS_SWR = { t: Date.now(), v }; }).catch(() => {}), 4000); // warm it at startup so the first page load is instant
setInterval(() => { if (PICKS_SWR.busy) return; PICKS_SWR.busy = true; buildPicks(false).then(v => { PICKS_SWR = { t: Date.now(), v }; }).catch(() => {}).finally(() => { PICKS_SWR.busy = false; }); }, 90e3); // keep it fresh (and the watchdog's prod-link check honest) even when no one has the board open
async function accountView(force) {
  const a = await ACC.snapshot(force); if (!a.connected || a.error) return a; lastAccount = a;
  const idx = marketIndex();
  const positions = a.positions.map(p => { const m = idx[p.slug] || {}; const mid = m.mid == null ? null : p.side === 'yes' ? m.mid : 1 - m.mid;
    const value = p.value ?? (mid != null ? mid * p.qty : null);
    // Fair value = board blended P(held side) from model.best.pWin; never raw model (m.raw).
    const blendedYes = m.best && m.best.pWin != null ? (m.best.side === 'yes' ? +m.best.pWin : 1 - +m.best.pWin) : (m.model == null ? null : +m.model);
    const fair = blendedYes == null ? null : p.side === 'yes' ? blendedYes : 1 - blendedYes;
    const bid = m.bid == null ? null : p.side === 'yes' ? m.bid : (m.ask != null ? 1 - m.ask : null);
    const ask = m.ask == null ? null : p.side === 'yes' ? m.ask : (m.bid != null ? 1 - m.bid : null);
    return { ...p, label: m.title || p.title || p.slug, eventTitle: m.eventTitle, player: m.player, pid: m.pid, gid: m.gid, stat: m.stat, line: m.line, cur: m.cur, game: m.game, state: m.state, detail: m.detail,
      mark: mid, bid, ask, closed: !!m.closed, halted: !!m.halted, resolved: !!m.resolved, value, unreal: value != null && p.cost != null ? value - p.cost : null, avg: p.cost != null && p.qty ? p.cost / p.qty : null, modelProb: fair, fair,
      modelSays: m.best ? (m.best.side === p.side ? `${m.verdict} ${m.best.side.toUpperCase()}` : `Model now leans ${m.best.side.toUpperCase()}`) : null, by: OWNER.ownerOfPosition(p) }; });
  const open = positions.filter(p => p.qty > 0 && !p.expired);
  return { ...a, positions, summary: { openCount: open.length, openCost: open.reduce((s, p) => s + (p.cost || 0), 0), openValue: open.reduce((s, p) => s + (p.value || 0), 0),
    realized: positions.reduce((s, p) => s + (p.realized || 0), 0) }, trades: a.trades.slice(0, 150).map(tq => ({ ...tq, label: idx[tq.slug]?.title || tq.slug, game: idx[tq.slug]?.game || '', by: OWNER.ownerOfPosition({ slug: tq.slug }) })) };
}
function heldBidsFromIndex(positions, idx) {
  const bids = {};
  for (const p of positions || []) {
    if (!(p.qty > 0) || p.expired) continue;
    const m = (idx && idx[p.slug]) || {};
    const bid = m.bid == null ? null : (p.side === 'yes' ? m.bid : (m.ask != null ? 1 - m.ask : null));
    if (bid != null) bids[p.slug] = +bid;
  }
  return bids;
}
async function summaryView(force) {
  const snap = await ACC.snapshot(force);
  if (!snap.connected || snap.error) return SUM.computeSummary(snap, OWNER.ownerOfPosition, {});
  return SUM.computeSummary(snap, OWNER.ownerOfPosition, heldBidsFromIndex(snap.positions, marketIndex()));
}
// gate run at preview AND again at place: score rules, live rules, freshness
function marketUntradable(flags) {
  if (!flags) return false;
  const st = String(flags.status || '');
  if (flags.closed || flags.hidden || flags.halted || flags.resolved || flags.resolving) return true;
  return st === 'MARKET_STATUS_CLOSED' || st === 'MARKET_STATUS_RESOLVING' || st === 'MARKET_STATUS_RESOLVED' || st === 'MARKET_STATUS_HALTED';
}
function untradableReason(flags) {
  const st = flags && flags.status ? String(flags.status) : '';
  if (flags && flags.halted || st === 'MARKET_STATUS_HALTED') return 'Market is halted.';
  if (flags && flags.resolved || st === 'MARKET_STATUS_RESOLVED') return 'Market is resolved.';
  if (flags && flags.resolving || st === 'MARKET_STATUS_RESOLVING') return 'Market is resolving (settlement pending).';
  if (flags && flags.hidden) return 'Market is hidden.';
  if (flags && flags.closed || st === 'MARKET_STATUS_CLOSED') return 'Market is closed.';
  return 'Market is closed, halted, or resolved.';
}
async function exitGate(o) {
  const L = ACC.limits();
  if (!L.exitsEnabled) throw new Error('Exits are switched off.');
  if (o.side !== 'yes' && o.side !== 'no') throw new Error('Exit side must be yes or no.');
  const m = marketIndex()[o.slug] || {};
  const tr = m.gid ? tracked.get(m.gid) : null;
  const flags = (tr && tr.marketState && tr.marketState[o.slug]) || { closed: m.closed, hidden: m.hidden, halted: m.halted, resolved: m.resolved, resolving: m.resolving, status: m.status || (m.marketState && m.marketState.status) };
  if (marketUntradable(flags)) throw new Error(untradableReason(flags));
  if (!m.gid) throw new Error('Unknown market: open its game on the board first.');
  const d0 = await gameDetailCached(m.gid);
  const state = d0?.meta?.state;
  if (!state) throw new Error('Could not confirm the game state; try again.');
  if (state === 'post') throw new Error('Game is over.');
  const flags2 = (tracked.get(m.gid) && tracked.get(m.gid).marketState && tracked.get(m.gid).marketState[o.slug]) || flags;
  if (marketUntradable(flags2)) throw new Error(untradableReason(flags2));
  // Fresh qty from the account right now — never a cached figure.
  const avail = await ACC.qtyAvailable(o.slug, { force: true });
  if (avail.side !== o.side) throw new Error(`Exit side ${o.side} does not match the held side ${avail.side || 'none'}.`);
  if (!(+o.qty >= 0.01) || +o.qty > (avail.available + 1e-9)) throw new Error(`Exit qty ${o.qty} exceeds qtyAvailable ${avail.available}.`);
}
// one player = one bet: count your open Polymarket positions + Kalshi bets (last 36 h) on the same player
const MAX_PER_PLAYER = 2;
function playerBets(player) {
  if (!player) return 0; const key = String(player).toLowerCase();
  const pm = ((PICKS_SWR.v && PICKS_SWR.v.account && PICKS_SWR.v.account.positions) || []).filter(p => p.qty > 0 && (p.by || 'Amos') === 'Amos' && String(p.player || '').toLowerCase() === key).length;
  let k = 0; try { k = KBET.recent(60).filter(b => b.filled > 0 && Date.now() - b.t < 36 * 3600e3 && String(b.player || '').toLowerCase() === key).length; } catch {}
  return pm + k;
}
async function orderGate(o, opts) {
  if (ACC.isSell(o)) return exitGate(o);
  if (B.config().paused) throw new Error('Everything is paused (master pause). Selling and cancelling still work. Unpause in Settings to buy.');
  { const pl = marketIndex()[o.slug]?.player; const n = playerBets(pl); if (pl && n >= MAX_PER_PLAYER) throw new Error(`Max ${MAX_PER_PLAYER} open bets per player: you already hold ${n} on ${pl}. Stacking bets on one player is really one big bet.`); }
  const L = ACC.limits();
  let m = marketIndex()[o.slug];
  if (!m?.gid) throw new Error('Unknown market: open its game on the board first.');
  const d0 = await gameDetailCached(m.gid); // always resolve the real game state; never assume pre-game
  const state = d0?.meta?.state;
  if (!state) throw new Error('Could not confirm the game state; try again.');
  if (state === 'post') throw new Error('Game is over.');
  const isLive = state === 'in';
  if (!isLive) m = marketIndex()[o.slug];
  if (isLive) {
    if (!L.liveEnabled) throw new Error('Live betting is switched off (liveEnabled).');
    const nba = String(m.gid).startsWith('nba-');
    const d = nba ? await NBA.gameDetail(m.gid) : await gameDetail(m.gid); if (!nba) detailCache.set(m.gid, { t: Date.now(), v: d }); // fresh model + prices right now
    const tr = tracked.get(m.gid); const age = nba ? NBA.priceAge(m.gid) : Date.now() - (tr?.odds?.[tr.odds.length - 1]?.t || 0);
    if (age > 30000) throw new Error(`Live prices are ${Math.round(age / 1000)}s old (max 30s).`);
    m = marketIndex()[o.slug];
    const pl = d.players.find(p => p.props.some(x => x.slug === o.slug));
    if (pl?.frozen) throw new Error(`${pl.name} is flagged injured in this game: frozen.`);
  }
  const bot = !!(opts && opts.bot);
  let min;
  if (bot) { // Gary autobet only: autobet.minScore, pre-game and live, no upper cap. Amos's minScore/liveMinScore unchanged.
    const ab = (B.config().autobet || {}).minScore;
    if (ab == null || ab === '' || !Number.isFinite(+ab)) throw new Error('Blocked: autobet.minScore missing or not a number.');
    min = +ab;
  } else min = isLive ? (L.liveMinScore || 90) : L.minScore;
  const b = m?.best;
  // price band: outside minPrice..maxPrice only if the sportsbooks agree
  const px = +o.price;
  // sportsbook confirmation: on by default; no books (no key / quota out) means no buys.
  // PRE-GAME ONLY (Solomon/Amos 2026-11-22): book lines are only fetched pre-game, so live buys rely on liveMinScore
  // (90) + the strict band below (out-of-band still needs books, which live plays never have).
  if (L.requireBookAgree && !isLive && !(b && b.side === o.side && b.bookAgree === true)) throw new Error(b && b.side === o.side && b.bookAgree === false ? 'Blocked: the sportsbooks disagree with this play.' : 'Blocked: no sportsbook confirmation for this play (requireBookAgree is on).');
  if ((px < L.minPrice || px > L.maxPrice) && !(b && b.side === o.side && b.bookAgree === true)) throw new Error(`Blocked by your rule: price ${Math.round(px * 100)}¢ is outside ${Math.round(L.minPrice * 100)}–${Math.round(L.maxPrice * 100)}¢ and the sportsbooks haven't confirmed it.`);
  if (min && (!b || b.side !== o.side || (b.score ?? 0) < min)) throw new Error(`Blocked by your rule: ${isLive ? 'live' : 'pre-game'} plays need ${min}+ (this side scores ${b && b.side === o.side ? b.score : 0}).`);
}
async function slateTop(field = 'top') {
  const { games } = await P.scoreboard();
  const live = games.filter(g => g.state !== 'post' && tracked.get(g.id)?.markets?.length);
  const res = await pool(live, 3, g => gameDetailCached(g.id));
  const held = heldMap();
  return res.filter(Boolean).flatMap(d => (d[field] || []).map(t => ({ market: 'polymarket', ...t, held: held[t.slug] || null, game: d.meta.short || `${d.meta.away.abbr} @ ${d.meta.home.abbr}`, gid: d.meta.id, state: d.meta.state }))).sort((a, b) => b.score - a.score).slice(0, 30);
}

async function slate(dates) {
  const sb = await P.scoreboard(dates);
  for (const g of sb.games) {
    const w = winProb(g, tracked.get(g.id));
    g.odds = w ? [{ label: g.away.abbr, mid: w.away }, { label: g.home.abbr, mid: w.home }] : null;
  }
  return { ...sb, demo: DEMO };
}

// phone alerts via ntfy.sh (free app; subscribe to the topic shown in Results)
async function notify(p) {
  const topic = B.config().ntfyTopic; if (!topic) return;
  const label = { passYds: 'pass yds', rushYds: 'rush yds', recYds: 'rec yds', rec: 'receptions', td: 'TD', passTD: 'pass TD', cmp: 'completions', att: 'attempts', car: 'carries', int: 'INT' }[p.stat] || p.stat;
  try { await fetch(`https://ntfy.sh/${topic}`, { method: 'POST', body: `Bet ${p.side.toUpperCase()}: ${p.player} ${p.line}+ ${label} at ${Math.round(p.entry * 100)}¢\nModel ${Math.round(p.pWin * 100)}% vs market ${Math.round(p.entry * 100)}% · Score ${p.score} Strong\n${p.game}`,
    headers: { Title: 'WORTH BUYING - not bet yet', Tags: 'eyes', Priority: '4', Click: `http://localhost:${PORT}` } }); } catch (e) { console.warn('[ntfy]', e.message); }
}
let PICKS_PROXY = null; // last result of the viewer's proxy to prod's graded picks
let arbChild = null, arbStopping = false; const arbProc = { starts: 0, lastExit: null, pid: null };
function startArbBot() {
  if (B.config().arb?.enabled === false || arbChild) return;
  arbChild = require('child_process').fork(path.join(__dirname, 'arb-bot.js'), [], { stdio: 'inherit' }); arbProc.starts++; arbProc.pid = arbChild.pid;
  arbChild.on('exit', (code, sig) => { arbProc.lastExit = { code, sig, t: Date.now() }; arbChild = null; if (!arbStopping) setTimeout(startArbBot, 10e3); });
}
process.on('exit', () => { arbStopping = true; try { arbChild && arbChild.kill(); } catch {} });
function amosNtfyLog(e) {
  const raw = e && e.message != null ? e.message : (typeof e === 'string' ? e : String(e || ''));
  console.warn(AMOS_NTFY.redactTopic(raw.startsWith('[ntfy]') ? raw : '[ntfy] ' + raw));
}
function notifyAmosBet(r, req) {
  try {
    const slug = r && r.params && r.params.marketSlug;
    const market = slug ? (marketIndex()[slug] || {}) : {};
    const topic = B.config().ntfyTopic;
    Promise.resolve(AMOS_NTFY.notifyAmosPlaced(r, req, { topic, market, log: amosNtfyLog })).catch(amosNtfyLog);
  } catch (e) { amosNtfyLog(e); }
}
let lastPicks = 0;
async function pickLoop(games) {
  if (Date.now() - lastPicks < 55000) return; lastPicks = Date.now();
  accountView().catch(() => {});
  const open = new Set(PK.pendingGids());
  if (B.config().viewerMode) return; // viewing copy: no pick logging or grading here; Results shows the logger's (prod) graded log
  const want = games.filter(g => g.state === 'in' || (g.state === 'pre' && new Date(g.date) - Date.now() < 6 * 3600e3) || (g.state === 'post' && open.has(g.id)));
  const frozenSlugs = new Set();
  for (const g of want) { try { const d = await gameDetailCached(g.id); await PK.record(d, notify); for (const p of d.players) if (p.frozen) for (const x of p.props) frozenSlugs.add(x.slug); } catch (e) { console.warn('[picks]', g.short, e.message); } }
  if (frozenSlugs.size && ACC.creds().keyId) { try { for (const o of await ACC.openOrders()) if (frozenSlugs.has(o.marketSlug)) { await ACC.cancelOrder(o.id, o.marketSlug); console.log('[order] cancelled (player frozen)', o.marketSlug); } } catch (e) { console.warn('[cancel]', e.message); } }
  if (ACC.creds().keyId) { ACC.reconcileSpend().then(r => { if (r && r.length) console.log('[spend] credited', r.length, 'order(s)'); }).catch(e => console.warn('[spend]', e.message)); ACC.reconcileExits().then(r => { if (r && r.length) console.log('[exit] reconciled', r.length, 'order(s)'); }).catch(e => console.warn('[exit]', e.message)); }
}

// background recorder: keeps odds history for live games + games starting within 3h
// Idle mode: every 20 s (POLL_MS) while a game is live or within 3h of kickoff (+30 min grace after);
// otherwise one slate poll every 15 min, waking early at the next (kickoff - 3h).
// Also 20 s when a live NBA game has an open position (any owner) so reconcileExits can keep up;
// a live NBA game with no position, or NBA pre-window, does not wake the recorder.
const pollState = { fast: true, sleepMs: POLL_MS, reason: 'start', lastActiveAt: 0 };
async function recorder() {
  for (;;) {
    let wait = POLL_MS;
    try {
      const { games } = await P.scoreboard();
      const hot = games.filter(g => g.state === 'in' || (g.state === 'pre' && new Date(g.date) - Date.now() < 3 * 3600e3));
      for (const g of hot) await pollOdds(g, P).catch(e => console.warn('[rec]', g.short, e.message));
      await pickLoop(games);
      if (DEMO) { await sleep(POLL_MS); continue; }
      const now = Date.now();
      let nbaWake = false, nbaNextKickoff = null, nbaWakeReason = null;
      try {
        const nbaGames = ((await NBA.scoreboard()).games) || [];
        const idx = marketIndex();
        const labeled = ((lastAccount && lastAccount.positions) || []).map((p) => ({ ...p, gid: p.gid || (idx[p.slug] && idx[p.slug].gid) }));
        const nba = IDLE.nbaExitWake(nbaGames, labeled, now);
        nbaWake = nba.active; nbaNextKickoff = nba.nextHeldKickoff; nbaWakeReason = nba.reason;
      } catch (e) { console.warn('[poll] NBA exit-wake check failed', e.message); }
      if (IDLE.slateState(games, now).active || nbaWake) pollState.lastActiveAt = now;
      const plan = IDLE.pollPlan(games, now, { lastActiveAt: pollState.lastActiveAt, nbaWake, nbaWakeReason, nbaNextKickoff });
      if (plan.fast !== pollState.fast) console.log(`[poll] ${plan.fast ? 'game-day speed (20 s)' : 'idle: slate poll every ' + Math.round(plan.sleepMs / 60000) + ' min'} (${plan.reason})`);
      Object.assign(pollState, { fast: plan.fast, sleepMs: plan.sleepMs, reason: plan.reason });
      wait = plan.sleepMs;
    } catch (e) { console.warn('[recorder]', e.message); } // errors: retry at game-day speed
    await sleep(wait);
  }
}

// ---- Remote betting (Amos's iPad/iPhone over Tailscale serve). Off unless config.remoteEnabled. ----
// A request is remote if it came through a proxy (Tailscale serve adds these headers) or isn't addressed to localhost.
// Remote POSTs: only preview/place/cancel, only for config.remoteLogin (Tailscale-User-Login, set by serve), only with the PIN.
const REMOTE_PATHS = new Set(['/api/order/preview', '/api/order/place', '/api/order/cancel', '/api/kalshi/preview', '/api/kalshi/place', '/api/arb/mode', '/api/arb/clear-halt', '/api/arb/exit', '/api/pause', '/api/arb/pair']); // Mac: arb mode switch from the phone (caps + keys stay Mac-only)
const PIN_LOCK = { fails: 0, until: 0 };
function isRemoteReq(req) {
  const h = req.headers;
  return !!(h['tailscale-user-login'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded']) || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(h.host || '');
}
function pinHash(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
function pinOk(pin) {
  const stored = String(B.config().remotePinHash || ''); const [salt, hash] = stored.split(':');
  if (!salt || !hash || !pin) return false;
  const a = Buffer.from(pinHash(pin, salt), 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function remoteDenied(req, u) {
  const c = B.config(), h = req.headers;
  if (!c.remoteEnabled) return [403, 'Remote betting is off. Turn it on at the Mac (Results → Remote betting).'];
  if (!REMOTE_PATHS.has(u.pathname)) return [403, 'From this device you can bet, sell and cancel. Settings and limits change only at the Mac.'];
  const login = String(h['tailscale-user-login'] || '').trim().toLowerCase();
  if (!login || login !== String(c.remoteLogin || '').trim().toLowerCase()) return [403, 'This Tailscale login is not allowed to bet.'];
  const origin = h.origin; if (origin && origin !== 'http://' + h.host && origin !== 'https://' + h.host) return [403, 'Bad origin.'];
  if (h['x-edge-board'] !== '1') return [403, 'Missing board header.'];
  if (Date.now() < PIN_LOCK.until) return [429, `Too many wrong PINs. Locked for ${Math.ceil((PIN_LOCK.until - Date.now()) / 60000)} more min.`];
  if (!pinOk(h['x-edge-pin'])) { if (++PIN_LOCK.fails >= 5) { PIN_LOCK.fails = 0; PIN_LOCK.until = Date.now() + 15 * 60000; } return [401, 'PIN required']; }
  PIN_LOCK.fails = 0; return null;
}
// /api/autobet-status: autobet's last completed PASS (from its log) for the Mac's GARY QUIET check. GET only, read-only.
function autobetStatus() {
  const ROOT = path.join(__dirname, '..'), out = { lastPassAt: null, mode: 'active' };
  try {
    const fd = fs.openSync(path.join(ROOT, 'autobet.log'), 'r'), size = fs.fstatSync(fd).size, n = Math.min(size, 512 * 1024), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n'), when = l => { const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d):(\d\d) (CST|CDT)/.exec(l); return m ? Date.parse(`${m[3]}-${m[1]}-${m[2]}T${m[4] === '24' ? '00' : m[4]}:${m[5]}:${m[6]}${m[7] === 'CDT' ? '-05:00' : '-06:00'}`) : null; };
    let lastIdle = 0, lastRun = 0;
    for (const l of lines) { const t = when(l); if (!t) continue; if (l.includes(' PASS end')) out.lastPassAt = t; if (/ IDLE until /.test(l)) lastIdle = t; if (/ (PASS start|RESUME )/.test(l)) lastRun = t; }
    if (lastIdle && lastIdle >= lastRun) out.mode = 'idle';
  } catch (e) { out.error = 'autobet.log unreadable'; }
  try { if (JSON.parse(fs.readFileSync(path.join(ROOT, 'autobet-halt.json'), 'utf8')).halted) out.mode = 'halted'; } catch {}
  try { const st = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'stop-gary.json'), 'utf8')); if (st.day === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })) out.mode = 'halted'; } catch {}
  return out;
}

// Full pick log for GET /api/picks?limit=all (default path stays the last 300 from PK.summary).
function readPicksFile(file) {
  try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function picksLog(opts) {
  const sport = String((opts && opts.sport) || '').trim().toLowerCase();
  const exclude = new Set((opts && opts.excludeSlugs) || []);
  const tag = (row, sp) => {
    const p = { ...row, sport: sp };
    for (const k of ['pWin', 'entry', 'stat', 'side', 'live', 't', 'result', 'profit']) if (!(k in p)) p[k] = null;
    return exclude.has(p.slug) ? { ...p, amosManual: true } : p;
  };
  const nfl = (sport && sport !== 'nfl') ? [] : readPicksFile(path.join(DATA_DIR, 'picks.json')).map(p => tag(p, 'nfl'));
  const nba = (sport && sport !== 'nba') ? [] : readPicksFile(path.join(DATA_DIR, 'nba-picks.json')).map(p => tag(p, 'nba'));
  return nfl.concat(nba).sort((a, b) => (+b.t || 0) - (+a.t || 0));
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body, type = 'application/json') => { const txt = typeof body === 'string' ? body : JSON.stringify(body), gz = txt.length > 1400 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...(gz ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) }); res.end(gz ? require('zlib').gzipSync(txt, { level: 6 }) : txt); };
  try {
    // state-changing calls: only from the board's own page on this computer (custom header blocks cross-site requests)
    if (req.method === 'POST' && isRemoteReq(req)) {
      const deny = remoteDenied(req, u); if (deny) return send(deny[0], { error: deny[1] });
      console.log('[remote]', u.pathname, String(req.headers['tailscale-user-login'] || ''));
    } else if (req.method === 'POST') {
      const okHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '');
      const origin = req.headers.origin; const okOrigin = !origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      if (!okHost || !okOrigin || req.headers['x-edge-board'] !== '1') return send(403, { error: 'Only the board on this computer can do that' });
    }
    if (u.pathname === '/lovelo-black.otf') { const f = path.join(__dirname, 'lovelo-black.otf'); if (!fs.existsSync(f)) return send(404, { error: 'not found' }); res.writeHead(200, { 'content-type': 'font/otf', 'cache-control': 'max-age=2592000' }); return res.end(fs.readFileSync(f)); } // brand font (Fontfabric free license: web @font-face allowed)
    if (u.pathname === '/ui-logic.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(fs.readFileSync(path.join(__dirname, 'ui-logic.js'))); } // pure display logic shared with ui-tests.js
    if (['/icon.png', '/icon-512.png', '/manifest.webmanifest'].includes(u.pathname)) { const f = path.join(__dirname, u.pathname.slice(1)); if (!fs.existsSync(f)) return send(404, { error: 'not found' }); res.writeHead(200, { 'content-type': u.pathname.endsWith('.png') ? 'image/png' : 'application/manifest+json', 'cache-control': 'max-age=86400' }); return res.end(fs.readFileSync(f)); } // home-screen app icon
    if (u.pathname === '/' || u.pathname === '/index.html') return send(200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    if (u.pathname === '/api/games') return send(200, u.searchParams.get('sport') === 'nba' ? await NBA.scoreboard(u.searchParams.get('dates')) : await slate(u.searchParams.get('dates')));
    if (u.pathname === '/api/nba/picks') return send(200, NBA.pickSummary());
    if (u.pathname === '/api/arb') { let st; try { st = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'arb-state.json'), 'utf8')); } catch { st = { updated: 0, opps: [], gaps: [], games: 0, starting: true }; } let live = null; try { live = require('./arb-live').liveSummary(); } catch {} const ac = B.config().arb || {}; return send(200, { ...st, live, keys: { kalshiKeyId: ac.kalshiKeyId ? '…' + String(ac.kalshiKeyId).slice(-4) : null, pem: fs.existsSync(path.join(__dirname, ac.kalshiPemPath || 'kalshi.pem')) }, proc: { ...arbProc, running: !!arbChild }, breaker: { resetAt: (() => { try { return +JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'arb-breaker.json'), 'utf8')).t || null; } catch { return null; } })() } }); }
    if (u.pathname === '/api/kalshi/raw') { const p = String(u.searchParams.get('p') || ''); if (!/^\/(events|markets|series)(\/|\?|$)/.test(p)) return send(400, { error: 'bad path' }); try { return send(200, await KAL.kget(p)); } catch (e) { return send(502, { error: e.message }); } }
    const m = u.pathname.match(/^\/api\/game\/([\w-]+)$/);
    if (m) return send(200, await gameDetailCached(m[1]));
    if (u.pathname === '/api/score2') { // test on prod's FULL graded log when it offers ?limit=all (cached 10 min); else the 300 the board already has
      let picks = null, src = 'recent 300';
      if (B.config().viewerMode) { const base = String(B.config().garyOrdersUrl || '').replace(/\/api\/gary-orders.*$/, '');
        if (FULL_PICKS.v && Date.now() - FULL_PICKS.t < 10 * 60e3 && !u.searchParams.has('fresh')) { picks = FULL_PICKS.v; src = 'full log'; }
        else if (/^https?:\/\//.test(base)) { try { const r = await fetch(base + '/api/picks?limit=all', { signal: AbortSignal.timeout(15000) }); if (r.ok) { const j = await r.json(); const arr = Array.isArray(j) ? j : (j.picks || j.all || []); if (arr.length > 300) { FULL_PICKS = { t: Date.now(), v: arr }; picks = arr; src = 'full log'; try { fs.writeFileSync(path.join(DATA_DIR, 'full-picks.json'), JSON.stringify(arr)); } catch {} } else src = `recent 300 (full log returned ${arr.length}; keys ${Object.keys(j).slice(0, 8).join(',')})`; } else src = `recent 300 (full log HTTP ${r.status})`; } catch (e) { src = `recent 300 (full log: ${e.message})`; } } }
      if (!picks) { const v = PICKS_SWR.v || await buildPicks(false).catch(() => null); picks = (v && v.picks) || []; }
      const sp = u.searchParams.get('sport') === 'nba' ? 'nba' : 'nfl', isNba = p => p.sport ? p.sport === 'nba' : /nba/.test(String(p.slug || p.gid || ''));
      const nfl = picks.filter(p => !isNba(p)), mine = sp === 'nba' ? picks.filter(isNba) : nfl;
      try { if (src === 'full log') S2.refit(nfl); } catch {} // the live v2 fit is NFL's; the NBA view is a test only
      return send(200, { sport: sp, fit: S2.fit(), offStats: S2.OFF_STATS, minPrice: S2.MIN_PRICE, source: src, count: mine.length, backtest: S2.backtest(mine) }); }
    if (u.pathname === '/api/college-shadow') return send(200, COLLEGE.view(B.config(), COLLEGE_FILE)); // read-only: the shadow list + graded results
    if (u.pathname === '/api/top' && u.searchParams.get('sport') === 'college') { const tp = COLLEGE.topPlays(B.config(), COLLEGE_FILE); if (tp) return send(200, { sport: 'college', version: 2, shadow: false, calibration: 'none (raw edge)', top: tp, updated: Date.now() }); } // only when collegePicks.enabled AND showInTop; otherwise falls through unchanged
    if (u.pathname === '/api/top') { const sp = u.searchParams.get('sport') === 'nba' ? 'nba' : 'nfl', vq = u.searchParams.get('v'),
        v2On = vq === '1' ? false : vq === '2' ? true : sp === 'nba'; // V2 top plays are ON for NBA by default; ?v=1 gives the old V1 list, ?v=2 previews V2 on NFL
      const s2 = xs => sp === 'nba' ? xs : xs.map(t => ({ ...t, ...S2.score(t) }));
      if (v2On) { const raw = sp === 'nba' ? await NBA.top(200) : await slateTop(), sel = S2.selectTopV2(raw, sp); // V2 picks from every V1-qualified play (not just V1's top 30)
        return send(200, { sport: sp, version: 2, rule: sel.rule, top: sel.top, v1: sel.v1, kalshi: sp === 'nba' ? [] : s2(await slateTop('kalshiTop')), kalshiStatus: KAL.status, updated: Date.now(), books: B.status() }); }
      return send(200, { sport: sp, version: 1, top: s2(sp === 'nba' ? await NBA.top() : await slateTop()), kalshi: sp === 'nba' ? [] : s2(await slateTop('kalshiTop')), kalshiStatus: KAL.status, updated: Date.now(), books: B.status() }); }
    if (u.pathname === '/api/top-old') return send(200, { sport: u.searchParams.get('sport') === 'nba' ? 'nba' : 'nfl', top: u.searchParams.get('sport') === 'nba' ? await NBA.top() : await slateTop(), kalshi: u.searchParams.get('sport') === 'nba' ? [] : await slateTop('kalshiTop'), kalshiStatus: KAL.status, updated: Date.now(), books: B.status() });
    if (u.pathname === '/api/picks' && String(u.searchParams.get('limit') || '').toLowerCase() === 'all') { // full graded log (Gary's box is the logger)
      const v = PICKS_SWR.v || await buildPicks(false), amosSlugs = ((v && v.account && v.account.positions) || []).filter(p => p.by === 'Amos').map(p => p.slug), sport = String(u.searchParams.get('sport') || '').trim().toLowerCase();
      return send(200, { ...v, picks: picksLog({ sport: sport === 'nba' || sport === 'nfl' ? sport : '', excludeSlugs: amosSlugs }) }); }
    if (u.pathname === '/api/roi-summary') { // read-only: ROI by V1 score bucket and by sport over the full graded log (same rules as the Results tab: provisional grades excluded, n<30 flagged small)
      const v = PICKS_SWR.v || await buildPicks(false), amosSlugs = ((v && v.account && v.account.positions) || []).filter(p => p.by === 'Amos').map(p => p.slug), picks = picksLog({ sport: '', excludeSlugs: amosSlugs });
      return send(200, { ...require('./ui-logic').roiBuckets(picks), picks: picks.length, source: 'full log', updated: Date.now() }); }
    if (u.pathname === '/api/picks') {
      const force = u.searchParams.has('refresh'), age = Date.now() - PICKS_SWR.t;
      if (!force && PICKS_SWR.v && age < 5 * 60e3) { if (age > 20e3 && !PICKS_SWR.busy) { PICKS_SWR.busy = true; buildPicks(false).then(v => { PICKS_SWR = { t: Date.now(), v }; }).catch(() => {}).finally(() => { PICKS_SWR.busy = false; }); } return send(200, PICKS_SWR.v); }
      const v = await buildPicks(force); PICKS_SWR = { t: Date.now(), v }; return send(200, v);
    }
    if (u.pathname === '/api/config' && req.method === 'POST') {
      let body = ''; for await (const ch of req) body += ch; const j = JSON.parse(body || '{}');
      const patch = {}; if (typeof j.oddsApiKey === 'string') patch.oddsApiKey = j.oddsApiKey.trim();
      if (typeof j.pmKeyId === 'string') patch.pmKeyId = j.pmKeyId.trim(); if (typeof j.pmSecret === 'string') patch.pmSecret = j.pmSecret.trim();
      if (typeof j.tradingEnabled === 'boolean') patch.tradingEnabled = j.tradingEnabled; if (j.maxOrderUsd != null) patch.maxOrderUsd = Math.max(1, Math.min(1000, +j.maxOrderUsd || 25));
      if (j.totalBudgetUsd != null) patch.totalBudgetUsd = Math.max(0, +j.totalBudgetUsd || 0); if (j.dailyCapUsd != null) patch.dailyCapUsd = Math.max(0, +j.dailyCapUsd || 0); if (j.minScore != null) patch.minScore = Math.max(0, Math.min(100, +j.minScore || 0));
      if (typeof j.requireBookAgree === 'boolean') patch.requireBookAgree = j.requireBookAgree; if (j.minPrice != null) patch.minPrice = Math.max(0.01, Math.min(0.99, +j.minPrice)); if (j.maxPrice != null) patch.maxPrice = Math.max(0.01, Math.min(0.99, +j.maxPrice));
      if (typeof j.liveEnabled === 'boolean') patch.liveEnabled = j.liveEnabled; if (j.liveMinScore != null) patch.liveMinScore = Math.max(0, Math.min(100, +j.liveMinScore || 90)); if (j.oddsRefreshMin) patch.oddsRefreshMin = Math.max(5, +j.oddsRefreshMin || 15);
      if (typeof j.exitsEnabled === 'boolean') patch.exitsEnabled = j.exitsEnabled;
      if (j.exitsAmosMode === 'auto' || j.exitsAmosMode === 'ask') patch.exitsAmosMode = j.exitsAmosMode;
      if (j.maxExitsPerDay != null) patch.maxExitsPerDay = Math.max(1, Math.min(100, +j.maxExitsPerDay || 20));
      B.saveConfig(patch); detailCache.clear(); return send(200, B.status());
    }
    const readBody = async () => { let body = ''; for await (const ch of req) body += ch; return JSON.parse(body || '{}'); };
    if (u.pathname === '/api/order/preview' && req.method === 'POST') { try { const bot = String(req.headers['x-edge-bot'] || '') === 'gary'; return send(200, await ACC.previewOrder(await readBody(), o => orderGate(o, { bot }))); } catch (e) { return send(400, { error: e.message }); } }
    if (u.pathname === '/api/limits') return send(200, ACC.limits());
    if (u.pathname === '/api/weekly') { if (u.searchParams.has('send') && !isRemoteReq(req)) return send(200, { sent: true, lines: await weeklySend() }); return send(200, { preview: true, lines: await weeklyLines(false), last: WK.last() }); }
    if (u.pathname === '/api/taxlog') { const r = await taxSync().catch(e => ({ error: e.message })); return send(200, { ...r, rows: TAX.count() }); }
    if (u.pathname === '/api/taxlog.csv') { await taxSync().catch(() => {}); res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="desks-edge-tax-log-${new Date().toISOString().slice(0, 10)}.csv"`, 'cache-control': 'no-store' }); return res.end(TAX.csv()); }
    // ---- master pause: one switch stops every new buy (yours, Artie's, posted orders; Gary reads it too). Sells, cash-outs and exits keep working. ----
    if (u.pathname === '/api/pause' && req.method === 'GET') { const c = B.config(); return send(200, { paused: !!c.paused, at: c.pausedAt || null, by: c.pausedBy || null }); }
    if (u.pathname === '/api/pause' && req.method === 'POST') { const j = await readBody(), on = !!j.paused, by = isRemoteReq(req) ? 'phone' : 'Mac';
      B.saveConfig({ paused: on, pausedAt: Date.now(), pausedBy: by }); console.log('[pause]', on ? 'PAUSED' : 'resumed', by);
      let cancelled = 0; if (on) { const L = readMaker(); for (const o of L) { try { await ACC.cancelOrder(o.id, o.slug); cancelled++; } catch {} } if (L.length) fs.writeFileSync(MAKER, '[]'); }
      require('./notify-style').send({ who: 'amos', verb: on ? 'ALL BUYING PAUSED' : 'BUYING RESUMED', what: on ? 'master pause on' : 'master pause off', priority: on ? 5 : 4, tab: 'settings',
        line1: on ? `No new buys: you, Artie${cancelled ? `, ${cancelled} posted order(s) cancelled` : ''}. Gary stops when he next checks. Sells and cash-outs still work.` : 'You and Artie can buy again. Gary resumes on his next check.', line2: `From your ${by}.` }).catch(() => {});
      return send(200, { paused: on, cancelled }); }
    if (u.pathname === '/api/pm/order' && !isRemoteReq(req)) { try { return send(200, await ACC.fetchOrder(String(u.searchParams.get('id') || ''))); } catch (e) { return send(400, { error: e.message }); } } // read-only, Mac only: fee check
    // ---- Amos's manual Kalshi bets (Top plays → Kalshi card). Same limits as Polymarket; daily cap + budget shared across both. ----
    if (u.pathname === '/api/kalshi/balance') return send(200, await KBET.balance());
    if (u.pathname === '/api/kalshi/bets') return send(200, { bets: KBET.recent(30), spent: KBET.spent(), results: KBET.results() });
    if (u.pathname === '/api/kalshi/preview' && req.method === 'POST' && B.config().paused) return send(400, { error: 'Everything is paused (master pause). Unpause in Settings to buy.' });
    if (u.pathname === '/api/kalshi/preview' && req.method === 'POST') { try { { const jb = await readBody(); req._kb = jb; } const pl = (await gameDetailCached(req._kb.gid).catch(() => null))?.kalshiTop?.find(x => x.ticker === req._kb.ticker)?.player; if (pl && playerBets(pl) >= MAX_PER_PLAYER) return send(400, { error: `Max ${MAX_PER_PLAYER} open bets per player: you already hold ${playerBets(pl)} on ${pl}.` }); } catch {}
      try { const L0 = () => ACC.limits(); return send(200, await KBET.preview(req._kb || await readBody(), { gameDetail: gameDetailCached, limits: L0, pmSpent: () => { const l = ACC.limits(); return { today: +l.spentToday || 0, total: +l.spentTotal || 0 }; } })); } catch (e) { return send(400, { error: e.message }); } }
    if (u.pathname === '/api/kalshi/place' && req.method === 'POST') { try { const j = await readBody(); const r = await KBET.place(j.token, { remote: isRemoteReq(req) }); console.log('[kalshi bet]', r.filled + '/' + r.asked, r.avg, r.orderId || ''); return send(200, r); } catch (e) { return send(400, { error: e.message }); } }
    if (u.pathname === '/api/order/place' && req.method === 'POST') {
      try {
        const j = await readBody();
        const r = await ACC.placeOrder(j.token);
        if (!r.exit) logBetContext(r, isRemoteReq(req));
        if (!r.exit) noteMaker(r);
        console.log(r.exit ? '[exit] placed' : '[order] placed', r.params.marketSlug, r.params.intent, r.params.price.value, r.params.quantity, r.id || '');
        send(200, r);
        // Fire-and-forget Amos (board UI) buy alert. Must never block or fail the order response.
        // Gary/autobet hits this same path but is skipped (no browser Origin); it has its own ntfy.
        notifyAmosBet(r, req);
        return;
      } catch (e) { return send(400, { error: e.message }); }
    }
    if (u.pathname === '/api/order/cancel' && req.method === 'POST') { try { const j = await readBody(); return send(200, await ACC.cancelOrder(j.id, j.slug)); } catch (e) { return send(400, { error: e.message }); } }
    if (u.pathname === '/api/orders') { try { return send(200, { orders: (await ACC.openOrders()).map(o => ({ ...o, by: OWNER.ownerOfOrder(o) })) }); } catch (e) { return send(200, { orders: [], error: e.message }); } }
    if (u.pathname === '/api/remote-config' && req.method === 'GET') { const c = B.config(); return send(200, { enabled: !!c.remoteEnabled, login: c.remoteLogin || '', hasPin: !!c.remotePinHash, youAreRemote: isRemoteReq(req), yourLogin: String(req.headers['tailscale-user-login'] || '') || null }); }
    if (u.pathname === '/api/arb/mode' && req.method === 'POST') { // Off / Paper / Live from the phone (PIN). Uses the caps + key already saved at the Mac; changes nothing else.
      const j = await readBody(), a = { ...(B.config().arb || {}) }, x = { ...(a.exec || {}) };
      if (!['off', 'paper', 'live'].includes(j.mode)) return send(400, { error: 'bad mode' });
      if (j.mode === 'live') { if (!(x.maxPerSideUsd > 0 && x.dailyCapUsd > 0 && x.maxOpenUsd > 0)) return send(400, { error: 'Caps are not set. Set them at the Mac first.' }); try { require('./arb-live').kalshiKey(); } catch (e) { return send(400, { error: e.message }); } }
      x.mode = j.mode; a.exec = x; B.saveConfig({ arb: a }); console.log('[arb] mode ->', j.mode, isRemoteReq(req) ? '(remote)' : '(Mac)'); return send(200, { ok: true, exec: x });
    }
    if (u.pathname === '/api/arb/exit' && req.method === 'POST') { // Amos taps "Cash out" on a lock (phone needs the PIN)
      const exLog = x => { try { const f = path.join(DATA_DIR, 'arb-exit-log.json'); let L = []; try { L = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {} L.push({ t: Date.now(), ...x }); fs.writeFileSync(f, JSON.stringify(L.slice(-200), null, 1)); } catch {} };
      let j = {}; try { j = await readBody(); const r = await require('./arb-live').earlyExit(String(j.key || ''), { by: 'Amos' }); exLog({ key: j.key, remote: isRemoteReq(req), result: r }); return send(r.ok ? 200 : 409, r.ok ? r : { error: r.reason, steps: r.steps }); } catch (e) { exLog({ key: j.key, remote: isRemoteReq(req), error: e.message, stack: String(e.stack || '').split('\n').slice(0, 3).join(' | ') }); return send(400, { error: e.message }); } }
    if (u.pathname === '/api/arb/exec' && req.method === 'POST') { // Amos's live controls (Mac only: remote POSTs to this path are refused above)
      const j = await readBody(), a = { ...(B.config().arb || {}) }, x = { ...(a.exec || {}) };
      if (['off', 'paper', 'live'].includes(j.mode)) x.mode = j.mode;
      if (['off', 'alert', 'auto'].includes(j.earlyExit)) x.earlyExit = j.earlyExit; // cash locks out early: off / ask me / automatic
      for (const k of ['maxPerSideUsd', 'dailyCapUsd', 'maxOpenUsd']) if (j[k] != null && j[k] !== '') x[k] = Math.max(0, Math.min(5000, +j[k] || 0));
      if (j.minLockCents != null && j.minLockCents !== '') a.minLockCents = Math.max(0.5, Math.min(20, +j.minLockCents || 2));
      if (typeof j.kalshiKeyId === 'string' && j.kalshiKeyId.trim()) a.kalshiKeyId = j.kalshiKeyId.trim();
      if (typeof j.kalshiPem === 'string' && j.kalshiPem.trim()) { // pasted on the board like the Polymarket secret: saved to kalshi.pem (owner-only), never sent back
        const m = j.kalshiPem.trim().match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/);
        if (!m) return send(400, { error: 'That is not a private key. Paste everything from -----BEGIN … to … KEY-----.' });
        const body = m[2].replace(/\s+/g, ''), pem = `-----BEGIN ${m[1]}-----\n${(body.match(/.{1,64}/g) || []).join('\n')}\n-----END ${m[1]}-----\n`;
        let kt; try { kt = require('crypto').createPrivateKey(pem).asymmetricKeyType; } catch { return send(400, { error: 'Kalshi key did not load. Copy the whole key again and re-paste.' }); }
        const f = path.join(__dirname, 'kalshi.pem'); fs.writeFileSync(f, pem, { mode: 0o600 }); try { fs.chmodSync(f, 0o600); } catch {}
        delete a.kalshiPemPath; console.log('[arb] Kalshi private key saved (' + kt + ')');
      }
      if (x.mode === 'live' && !(x.maxPerSideUsd > 0 && x.dailyCapUsd > 0 && x.maxOpenUsd > 0)) return send(400, { error: 'Set per-side, daily and open caps before going live.' });
      if (x.mode === 'live') { try { require('./arb-live').kalshiKey(); } catch (e) { return send(400, { error: e.message }); } }
      a.exec = x; B.saveConfig({ arb: a }); console.log('[arb] exec settings', JSON.stringify(x)); return send(200, { ok: true, exec: x });
    }
    if (u.pathname === '/api/arb/kalshi-test-order' && req.method === 'POST') { // Mac only: proves the Kalshi order format with an order that cannot fill
      try { const KL = require('./kalshi'); const ms = (await KL.kget('/markets?series_ticker=KXNBAGAME&status=open&limit=50')).markets || [];
        const m = ms.find(x => +x.yes_ask_dollars >= 0.10 && +x.yes_bid_dollars >= 0.05); if (!m) return send(200, { ok: false, error: 'no suitable market open right now' });
        const r = await require('./arb-live').kalshiTestOrder(m.ticker); return send(200, { ...r, ticker: m.ticker, note: r.filled ? 'filled (unexpected)' : 'accepted and killed: format works, nothing bought' }); }
      catch (e) { return send(200, { ok: false, error: e.message }); } }
    if (u.pathname === '/api/arb/kalshi-transfer' && req.method === 'POST') { // Mac only (not in REMOTE_PATHS): Amos moves his own Kalshi cash between engines
      const j = await readBody(); const amt = +j.amount, from = +j.from, to = +j.to;
      if (!(amt > 0 && amt <= 5000) || ![0, 1, 2, 3].includes(from) || ![0, 1, 2, 3].includes(to) || from === to) return send(400, { error: 'bad amount or shard' });
      try { const r = await require('./arb-live').kalshiShardTransfer(amt, from, to); console.log(`[arb] Kalshi transfer $${amt} shard ${from} -> ${to}`, r.transfer_id); return send(200, { ok: true, transferId: r.transfer_id }); }
      catch (e) { return send(200, { ok: false, error: e.message }); } }
    if (u.pathname === '/api/arb/pmranges') { const g = (w, q) => fetch('https://gateway.polymarket.us' + q, { signal: AbortSignal.timeout(15000) }).then(r => r.json()); return send(200, await require('./brackets').scanPmRanges(g)); }
    if (u.pathname === '/api/arb/clear-halt' && req.method === 'POST') { require('./arb-live').clearHalt(); return send(200, { ok: true }); }
    if (u.pathname === '/api/arb/kalshi-check' && req.method === 'POST') { try { const L = require('./arb-live'); let detail = null; try { detail = await L.kalshiBalanceDetail(); } catch (e) { detail = { error: e.message }; } return send(200, { ok: true, balance: await L.kalshiBalance(), detail }); } catch (e) { return send(200, { ok: false, error: e.message }); } }
    if (u.pathname === '/api/arb/pair' && req.method === 'POST') { const j = await readBody(); if (!/^[\w.-]+\|[\w.-]+$/.test(String(j.id || '')) || !['confirm', 'reject', 'clear'].includes(j.verdict)) return send(400, { error: 'bad pair' }); return send(200, require('./arb-futures').setPair(j.id, j.verdict)); }
    if (u.pathname === '/api/remote-config' && req.method === 'POST') { // reachable only from the Mac itself (remote POSTs to this path are refused above)
      const j = await (async () => { let b = ''; for await (const ch of req) b += ch; return JSON.parse(b || '{}'); })(); const patch = {};
      if (typeof j.enabled === 'boolean') patch.remoteEnabled = j.enabled;
      if (typeof j.login === 'string') patch.remoteLogin = j.login.trim();
      if (j.pin != null && j.pin !== '') { if (!/^\d{4,10}$/.test(String(j.pin))) return send(400, { error: 'PIN must be 4–10 digits.' }); const salt = crypto.randomBytes(16).toString('hex'); patch.remotePinHash = salt + ':' + pinHash(j.pin, salt); }
      if (patch.remoteEnabled && !(patch.remotePinHash || B.config().remotePinHash)) return send(400, { error: 'Set a PIN first.' });
      if (patch.remoteEnabled && !(patch.remoteLogin || B.config().remoteLogin)) return send(400, { error: 'Enter your Tailscale login first.' });
      B.saveConfig(patch); return send(200, { ok: true });
    }
    if (u.pathname === '/api/compare') { // logged pick vs the real buy of the same play: did we pay more than the log assumed, and does the real record match the log?
      const v = PICKS_SWR.v || await buildPicks(false).catch(() => null); const picks = (v && v.picks) || [];
      const byKey = new Map(); for (const p of picks) { const k = p.slug + '|' + p.side; const cur = byKey.get(k); if (!cur || p.t < cur.t) byKey.set(k, p); }
      const rd = f => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')); } catch { return null; } };
      const g = rd('gary-orders.json'), garyBuys = ((g && (g.orders || g)) || []).map(x => ({ by: 'Gary', t: +x.time || Date.parse(x.time), slug: x.slug, side: x.side, price: +x.price, qty: +x.qty, score: x.score ?? null }));
      const amosBuys = (rd('bet-context.json') || []).filter(x => OWNER.ownerOfOrder({ id: x.orderId, slug: x.slug }) !== 'Gary').map(x => ({ by: 'Amos', t: x.t, slug: x.slug, side: x.side, price: +x.price, qty: +x.qty, score: x.score ?? null }));
      const fee = p => 0.07 * p * (1 - p);
      // what actually happened on the account, per market: settlement + any early sells; open positions count as filled
      const acct = v?.account || {}, settle = {}, sold = {}, held = new Set((acct.positions || []).filter(x => x.qty > 0).map(x => x.slug));
      for (const t of acct.trades || []) { if (t.kind === 'resolution') settle[t.slug] = (settle[t.slug] || 0) + (+t.pnl || 0); else if (t.kind === 'trade') sold[t.slug] = (sold[t.slug] || 0) + (+t.pnl || 0); }
      const rows = [...garyBuys, ...amosBuys].filter(b => b.slug && b.price > 0).map(b => { const p = byKey.get(b.slug + '|' + b.side);
        const res = p?.result || null, perDollar = res === 'win' ? (1 - b.price - fee(b.price)) / b.price : res === 'loss' ? -1 : res === 'push' || res === 'void' ? 0 : null;
        return { ...b, logged: !!p, player: p?.player || null, stat: p?.stat || null, line: p?.line ?? null, game: p?.game || null, live: p ? !!p.live : null, logPrice: p?.entry ?? null, logScore: p?.score ?? null,
          filled: settle[b.slug] != null || held.has(b.slug) || (sold[b.slug] != null && sold[b.slug] !== 0), realUsd: settle[b.slug] != null || sold[b.slug] != null ? +((settle[b.slug] || 0) + (sold[b.slug] || 0)).toFixed(2) : null, open: held.has(b.slug),
          slip: p?.entry != null ? +(b.price - p.entry).toFixed(3) : null, delayMin: p?.t ? Math.round((b.t - p.t) / 60000) : null, result: res, realPer1: perDollar, logPer1: p?.profit ?? null }; }).sort((a, b) => b.t - a.t);
      const agg = xs => { const m = xs.filter(x => x.logged), gr = m.filter(x => x.realPer1 != null && x.logPer1 != null), sl = m.filter(x => x.slip != null);
        const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
        return { buys: xs.length, logged: m.length, offLog: xs.length - m.length, graded: gr.length, avgSlipC: sl.length ? +(avg(sl.map(x => x.slip)) * 100).toFixed(1) : null, worse: sl.length ? Math.round(sl.filter(x => x.slip > 0.005).length / sl.length * 100) : null,
          medDelay: (() => { const d = m.map(x => x.delayMin).filter(x => x != null).sort((a, b) => a - b); return d.length ? d[Math.floor(d.length / 2)] : null; })(),
          realRoi: gr.length ? +(avg(gr.map(x => x.realPer1)) * 100).toFixed(1) : null, logRoi: gr.length ? +(avg(gr.map(x => x.logPer1)) * 100).toFixed(1) : null,
          // the gap: $ the log says these bets made (held to the end, full size) vs $ the account actually booked
          logUsd: +m.filter(x => x.realPer1 != null).reduce((s, x) => s + x.qty * x.price * x.realPer1, 0).toFixed(2), realUsd: +m.filter(x => x.realUsd != null).reduce((s, x) => s + x.realUsd, 0).toFixed(2),
          unfilledWins: m.filter(x => x.result === 'win' && !x.filled).length, unfilledLosses: m.filter(x => x.result === 'loss' && !x.filled).length,
          voidButSettled: m.filter(x => (x.result === 'void' || x.result === 'push') && x.realUsd != null && Math.abs(x.realUsd) > 0.05).length, voidUsd: +m.filter(x => (x.result === 'void' || x.result === 'push') && x.realUsd != null).reduce((s, x) => s + x.realUsd, 0).toFixed(2) }; };
      const split = by => { const xs = rows.filter(r => r.by === by); return { all: agg(xs), live: agg(xs.filter(r => r.live === true)), pre: agg(xs.filter(r => r.live === false)) }; };
      return send(200, { source: v?.source || 'local', gary: split('Gary'), amos: split('Amos'), rows: rows.slice(0, 60) });
    }
    if (u.pathname === '/api/bet-context') { let L = []; try { L = JSON.parse(fs.readFileSync(BETLOG, 'utf8')); } catch {} return send(200, { bets: L.map(x => ({ ...x, by: OWNER.ownerOfOrder({ id: x.orderId, slug: x.slug }) })) }); }
    if (u.pathname === '/api/gary-orders') return send(200, OWNER.loadGaryOrders());
    if (u.pathname === '/api/health') { const W = require('./watchdog'); if (u.searchParams.has('now')) await W.once({ account: () => accountView(), garySync: () => GARY_SYNC, picksProxy: () => PICKS_PROXY, gameWindow: () => !!pollState.fast, garyStatus: async () => { const base = String(B.config().garyOrdersUrl || '').replace(/\/api\/gary-orders.*$/, ''); const r = await fetch(base + '/api/autobet-status', { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); } }).catch(() => {}); return send(200, W.state); }
    if (u.pathname === '/api/gary-sync') return send(200, GARY_SYNC || { ok: null, note: 'no sync attempted (garyOrdersUrl unset or not run yet)' });
    if (u.pathname === '/api/summary') return send(200, await summaryView(u.searchParams.has('refresh')));
    if (u.pathname === '/api/autobet-status' && req.method === 'GET') return send(200, autobetStatus());
    if (u.pathname === '/api/test-alert' && req.method === 'POST') { await notify({ player: 'Test alert', stat: 'it works', line: '', side: 'yes', entry: 0.5, pWin: 0.6, score: 99, game: "Desk's Edge" }); return send(200, { ok: true }); }
    send(404, { error: 'not found' });
  } catch (e) { console.error(e); send(502, { error: e.message }); }
});
for (const f of ['server.js', 'model.js', 'picks.js', 'books.js', 'account.js', 'summary.js', 'amos-notify.js', 'nba.js', 'idle.js', 'kalshi.js', 'arb-bot.js', 'arb-futures.js', 'arb-exec.js', 'arb-live.js', 'watchdog.js', 'notify-style.js', 'owner.js', 'watch.js', 'kalshi-bet.js', 'score2.js', 'taxlog.js', 'rules.js', 'brackets.js', 'weekly.js', 'college.js']) if (fs.existsSync(path.join(__dirname, f))) fs.watch(path.join(__dirname, f), () => { console.log('\n  Code updated, restarting…'); process.exit(75); });
server.listen(PORT, () => {
  B.config();
  M.load().catch(e => console.warn('[model]', e.message));
  console.log(`\n  NFL Live Board ${DEMO ? '(DEMO MODE) ' : ''}→ http://localhost:${PORT}\n`);
  recorder();
  NBA.setHeld(heldMap); NBA.loop().catch(e => console.warn('[nba]', e.message));
  require('./watchdog').start({ account: () => accountView(), garySync: () => GARY_SYNC, picksProxy: () => PICKS_PROXY, gameWindow: () => !!pollState.fast,
    garyStatus: async () => { const base = String(B.config().garyOrdersUrl || '').replace(/\/api\/gary-orders.*$/, ''); if (!/^https?:\/\//.test(base)) return null;
      const r = await fetch(base + '/api/autobet-status', { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); } });
  startArbBot();
  if (ACC.creds().keyId) { ACC.reconcileSpend().catch(e => console.warn('[spend]', e.message)); ACC.reconcileExits().catch(e => console.warn('[exit]', e.message)); }
});
// Viewer copies (e.g. Amos's Mac): pull Gary's order list from the production board so Gary vs Amos splits stay right.
// Set config.garyOrdersUrl to e.g. http://<prod-tailscale-name>:8787/api/gary-orders. Merges by orderId; never deletes.
// Bet context log: what the board showed at the moment each buy was placed (any device, any owner).
// Used to find which conditions Amos's winning bets share, so Gary can copy a proven method. Read-only analysis; never affects orders.
const BETLOG = path.join(DATA_DIR, 'bet-context.json');
// Pre-game orders posted BELOW the ask rest on the book (maker: no Polymarket fee, better price). If one is still unfilled at
// kickoff it gets cancelled, because a resting order during a live game mostly fills when the price is moving against you.
const MAKER = path.join(DATA_DIR, 'maker-orders.json');
const readMaker = () => { try { return JSON.parse(fs.readFileSync(MAKER, 'utf8')); } catch { return []; } };
function noteMaker(r) {
  try { const p = r.params || {}, slug = p.marketSlug, m = marketIndex()[slug] || {}, no = /SHORT/.test(p.intent || ''), wire = +(p.price && p.price.value);
    const price = no ? 1 - wire : wire, ask = no ? (m.bid != null ? 1 - m.bid : null) : m.ask;
    if (!r.id || m.state !== 'pre' || ask == null || price >= ask - 0.005) return;
    const L = readMaker(); L.push({ id: r.id, slug, gid: m.gid || null, t: Date.now(), price: +price.toFixed(2) }); fs.writeFileSync(MAKER, JSON.stringify(L)); console.log('[maker] resting pre-game order', slug, price);
  } catch (e) { console.warn('[maker]', e.message); }
}
async function gameStates() { const st = {}; try { for (const g of (await P.scoreboard()).games || []) st[g.id] = g.state; } catch {} try { for (const g of (await NBA.scoreboard()).games || []) st[g.id] = g.state; } catch {} return st; }
setInterval(async () => { const L = readMaker(); if (!L.length) return; const keep = [], GS = await gameStates();
  for (const o of L) { const m = marketIndex()[o.slug] || {}, state = GS[o.gid || m.gid] || m.state;
    if (state === 'in' || state === 'post' || Date.now() - o.t > 3 * 864e5 || (!(o.gid || m.gid) && Date.now() - o.t > 6 * 3600e3)) { try { await ACC.cancelOrder(o.id, o.slug); console.log('[maker] cancelled at kickoff', o.slug); } catch (e) { /* already filled or gone */ } }
    else keep.push(o); }
  if (keep.length !== L.length) fs.writeFileSync(MAKER, JSON.stringify(keep)); }, 60e3);
function logBetContext(r, remote) {
  try {
    const p = r.params || {}, slug = p.marketSlug, side = /SHORT/.test(p.intent || '') ? 'no' : 'yes';
    const wire = +(p.price && p.price.value), price = side === 'no' ? Math.round((1 - wire) * 100) / 100 : wire; // wire is always YES terms
    const m = marketIndex()[slug] || {}, b = m.best || null, same = b && b.side === side;
    const row = { t: Date.now(), orderId: r.id || null, slug, side, price, wire, qty: p.quantity, remote: !!remote,
      player: m.player || null, stat: m.stat || null, line: m.line ?? null, game: m.game || null, state: m.state || null, live: m.state === 'in', cur: m.cur ?? null,
      modelSide: b ? b.side : null, sameSideAsModel: b ? same : null, score: same ? b.score : null, verdict: same ? (m.verdict || null) : null,
      pWin: b && b.pWin != null ? (same ? +b.pWin : 1 - +b.pWin) : null, bookAgree: same ? (b.bookAgree ?? null) : null, bookP: b && b.bookP != null ? (same ? +b.bookP : 1 - +b.bookP) : null,
      ev: same ? (b.ev ?? null) : null, move: same ? (b.move ?? null) : null, hit10: same && b.n10 ? `${b.h10}/${b.n10}` : null };
    let L = []; try { L = JSON.parse(fs.readFileSync(BETLOG, 'utf8')); } catch {}
    L.push(row); fs.writeFileSync(BETLOG, JSON.stringify(L, null, 1));
  } catch (e) { console.warn('[betlog]', e.message); }
}
let GARY_SYNC = null;
{ let last = Date.now(); setInterval(() => { const lag = Date.now() - last - 1000; if (lag > 1500) console.warn(`[lag] ${new Date().toLocaleTimeString('en-US',{timeZone:'America/Chicago'})} event loop blocked ${(lag/1000).toFixed(1)}s`); last = Date.now(); }, 1000).unref(); }
async function syncGaryOrders() {
  const url = String(B.config().garyOrdersUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return;
  try {
    let r; try { r = await fetch(url, { signal: AbortSignal.timeout(20000) }); } catch (e) { await new Promise(z => setTimeout(z, 5000)); r = await fetch(url, { signal: AbortSignal.timeout(20000) }); } // one retry: Gary's link blips for seconds during his Tailscale restarts
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j || !Array.isArray(j.orders)) throw new Error('bad payload');
    const L = OWNER.loadGaryOrders(), have = new Set(L.orders.map(o => o.orderId).filter(Boolean));
    let added = 0;
    for (const o of j.orders) {
      if (!o || typeof o.slug !== 'string' || !o.slug) continue;
      if (o.orderId ? have.has(o.orderId) : L.orders.some(x => !x.orderId && x.slug === o.slug && x.time === o.time)) continue;
      L.orders.push({ orderId: o.orderId || null, slug: o.slug, side: o.side, price: o.price, qty: o.qty, time: o.time, score: o.score ?? null, verdict: o.verdict ?? null }); if (o.orderId) have.add(o.orderId); added++;
    }
    if (added) { OWNER.saveGaryOrders(L); console.log(`[gary-sync] +${added} order(s)`); }
    GARY_SYNC = { ok: true, t: Date.now(), added, remote: j.orders.length, url };
  } catch (e) { console.warn('[gary-sync]', e.message); GARY_SYNC = { ok: false, t: Date.now(), error: String(e.cause?.code || e.cause?.message || e.message), url }; }
}
setInterval(syncGaryOrders, 5 * 60 * 1000); setTimeout(syncGaryOrders, 5000);
setInterval(() => { const c = B.config(); if (!c.collegePicks || c.collegePicks.enabled !== true) return; COLLEGE.tick({ cfg: c, file: COLLEGE_FILE, hasKey: !!c.oddsApiKey, ...COLLEGE.makeDeps(c.oddsApiKey) }).catch(e => console.warn('[college]', e.message)); }, 5 * 60e3); // shadow list: no-op while collegePicks.enabled is off; odds calls capped (collegePicks.maxOddsCallsPerDay, default 60)
setInterval(() => KBET.settle().catch(e => console.warn('[kalshi settle]', e.message)), 10 * 60e3); setTimeout(() => KBET.settle().catch(() => {}), 30e3); // grade your Kalshi bets for the charts
module.exports = { parseBox, buildSeries, attachProps, normMarket, elapsed };
