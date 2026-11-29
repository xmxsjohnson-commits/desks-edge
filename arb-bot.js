'use strict';
// arb-bot.js — Bot #3: Kalshi ↔ Polymarket US arbitrage scanner.
// Runs as its own process (server.js forks it), with its own state, log and alerts.
// SCAN + ALERT ONLY: this file never places an order on either exchange.
const fs = require('fs');
const path = require('path');
const DIR = __dirname, DATA = path.join(DIR, 'data');
fs.mkdirSync(DATA, { recursive: true });
const STATE = path.join(DATA, 'arb-state.json'), LOG = path.join(DATA, 'arb-log.json');
const K = 'https://api.elections.kalshi.com/trade-api/v2', G = 'https://gateway.polymarket.us';
const cfg = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')); } catch { return {}; } };
const arbCfg = () => ({ enabled: true, minLockCents: 2, gapCents: 5, cycleSec: 90, daysAhead: 1, propsWithinHours: 30, futures: true, futuresMin: 15, minAnnualPct: 25,
  fast: true, fastSec: 4, fastPairs: 50, fastMaxQuoteMs: 1500, fastPaperOnly: true, kalshiRps: 5, pmRps: 10, fastCooldownSec: 25, fastFallbackMax: 5, ...(cfg().arb || {}) }); // fast lane: see arb-fast.js
const FUT = require('./arb-futures');
const EXEC = require('./arb-exec');
const LIVE = require('./arb-live');
const FAST = require('./arb-fast');
const sleep = ms => new Promise(r => setTimeout(r, ms));
if (process.send) process.on('disconnect', () => process.exit(0)); // die with the board

// ---------- polite fetch: one token-bucket limiter per exchange, shared by the slow scan and the fast lane ----------
// Defaults 5 req/s Kalshi (a reviewer saw 38 Kalshi 429s at 10/s, 5 at 6/s) and 10 req/s Polymarket (config arb.kalshiRps / arb.pmRps), hard-capped at 19/s in arb-fast.js. A 429 pauses that exchange 2.5s, 3 tries.
const LIM = { k: FAST.makeLimiter({ rate: 5 }), p: FAST.makeLimiter({ rate: 10 }) };
// The fast lane has its own limiters and its own 429 backoff (arb.fastKalshiRps default 2, arb.fastPmRps default 5, max 6), tries=1: its 429s can never pause the live lane.
const LIMF = { k: FAST.makeLimiter({ rate: 2 }), p: FAST.makeLimiter({ rate: 5 }) };
const applyRates = C => { const R = FAST.laneRates(C); LIM.k.setRate(R.live.k); LIM.p.setRate(R.live.p); LIMF.k.setRate(R.fast.k); LIMF.p.setRate(R.fast.p); };
const get = FAST.makeGet({ bases: { k: K, p: G }, limiters: LIM });
const getFast = FAST.makeGet({ bases: { k: K, p: G }, limiters: LIMF, defaultTries: 1 });

// ---------- league map: Kalshi game series -> Polymarket league slug (+ prop series by PM market type) ----------
const NBA_PROPS = { basketball_player_points: 'KXNBAPTS', basketball_player_rebounds: 'KXNBAREB', basketball_player_assists: 'KXNBAAST', basketball_player_threes: 'KXNBA3PT',
  basketball_player_points_rebounds_assists: 'KXNBAPRA', basketball_player_steals: 'KXNBASTL', basketball_player_blocks: 'KXNBABLK' };
const NFL_PROPS = { football_player_passing_yards: 'KXNFLPASSYDS', football_player_rushing_yards: 'KXNFLRSHYDS', football_player_receiving_yards: 'KXNFLRECYDS',
  football_player_receptions: 'KXNFLREC', football_player_touchdowns: 'KXNFLANYTD', football_player_passing_touchdowns: 'KXNFLPASSTDS', football_player_passing_completions: 'KXNFLPASSCOMP',
  football_player_passing_attempts: 'KXNFLPASSATT', football_player_rushing_attempts: 'KXNFLRSHATT', football_player_interceptions_thrown: 'KXNFLPASSINT' };
const SOCCER = new Set(['EPL', 'Champions Lg', 'Europa Lg', 'MLS', 'La Liga', 'Bundesliga', 'Serie A', 'Ligue 1']);
const LEAGUES = {
  KXNBAGAME: { lg: 'nba', name: 'NBA', props: NBA_PROPS }, KXNFLGAME: { lg: 'nfl', name: 'NFL', props: NFL_PROPS, note: 'NFL ties are possible: check how each side settles a tie.' },
  KXNHLGAME: { lg: 'nhl', name: 'NHL', note: 'Check both count overtime and shootout.' }, KXMLBGAME: { lg: 'mlb', name: 'MLB' }, KXWNBAGAME: { lg: 'wnba', name: 'WNBA' },
  // College: Kalshi series and Polymarket league codes verified on both public APIs 11/28 (e.g. KXNCAAFGAME-26NOV28MASSBGSU = cfb-umass-bowlgr-2026-11-28).
  // College team codes differ between the exchanges (MASS/umass, BGSU/bowlgr), so skip the slug guesses and go straight to the strict both-teams name search.
  KXNCAAFGAME: { lg: 'cfb', name: 'College FB', slugGuess: false, college: true }, KXNCAAMBGAME: { lg: 'cbb', name: 'College BB', slugGuess: false, college: true }, KXNCAAWBGAME: { lg: 'wcbb', name: "Women's CBB", slugGuess: false, college: true },
  KXEPLGAME: { lg: 'epl', name: 'EPL' }, KXUCLGAME: { lg: 'ucl', name: 'Champions Lg' }, KXUELGAME: { lg: 'uel', name: 'Europa Lg' }, KXMLSGAME: { lg: 'mls', name: 'MLS' },
  KXLALIGAGAME: { lg: 'lal', name: 'La Liga' }, KXBUNDESLIGAGAME: { lg: 'bun', name: 'Bundesliga' }, KXSERIEAGAME: { lg: 'sea', name: 'Serie A' }, KXLIGUE1GAME: { lg: 'lg1', name: 'Ligue 1' },
};

// ---------- helpers ----------
const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
const num = v => { const n = parseFloat(v && typeof v === 'object' ? v.value : v); return Number.isFinite(n) ? n : null; };
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, '').replace(/[^a-z]/g, '');
const lk = l => { const n = +l; return Number.isInteger(n) ? n - 0.5 : +n.toFixed(1); }; // "25+" and 24.5 both mean 25 or more
const kFee = p => 0.07 * p * (1 - p);              // Kalshi taker, per contract (rounded up per order; small orders pay a bit more)
const pmFee = (p, c = 0.07) => c * p * (1 - p);   // Polymarket US taker: 0.07 measured on real sports fills (API feeCoefficient says 0.11)
function parseSuffix(eventTicker) {
  const suf = eventTicker.split('-').slice(1).join('-');
  const m = suf.match(/^(\d\d)([A-Z]{3})(\d\d)(?:\d{4})?([A-Z]+)$/);
  if (!m || !MON[m[2]]) return null;
  return { suf, date: `20${m[1]}-${MON[m[2]]}-${m[3]}`, codes: m[4] };
}
const shiftDate = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// Both teams must appear in the other exchange's event title. Princeton vs UNC Wilmington must never pair with Princeton vs St. Thomas.
const GENERIC = new Set(['the','state','st','univ','university','college','of','and','fc','sc','cf','club','city','united','mn']);
// College (strict, the default): both teams must match by FULL name, in either order, each Kalshi team to a different Polymarket team.
// "Michigan at Michigan State" must not match "Michigan vs Ohio State"; "Miami (OH) at Ohio" must not match "Miami vs Ohio State".
// Kalshi writes "St." for State and Polymarket writes "(W)" after women's teams; both are normalised. Pro leagues pass strict=false (old any-word match).
const collegeTeam = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\((w|m)\)/g, ' ').replace(/['’.]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()
  .split(' ').filter(Boolean).map((w, i, a) => w === 'st' ? (i === a.length - 1 ? 'state' : 'saint') : w === 'saint' ? 'saint' : w).join(' ');
const collegeSplit = t => String(t || '').replace(/\s+(winner|wins?)\s*\??\s*$/i, '').split(/\s+(?:vs\.?|at|@|v)\s+/i);
function teamsMatch(kTitle, pTitle, strict = true) {
  if (strict) { const k = collegeSplit(kTitle).map(collegeTeam), p = collegeSplit(pTitle).map(collegeTeam);
    return k.length === 2 && p.length === 2 && k.every(Boolean) && k[0] !== k[1] && ((k[0] === p[0] && k[1] === p[1]) || (k[0] === p[1] && k[1] === p[0])); }
  const teams = String(kTitle || '').replace(/\(.*?\)/g, ' ').split(/\s+(?:vs\.?|at|@|v)\s+/i).map(t => t.toLowerCase().match(/[a-z]{3,}/g) || []);
  if (teams.length !== 2) return false;
  const p = ' ' + String(pTitle || '').toLowerCase().replace(/[^a-z]+/g, ' ') + ' ';
  return teams.every(ws => { const d = ws.filter(w => !GENERIC.has(w)); return (d.length ? d : ws).some(w => p.includes(' ' + w + ' ')); });
}


// ---------- LIVE safety gates (game markets). Every rule here exists because real money was lost without it. ----------
// 1. Both exchanges must price the same outcome within 10¢. Real locks are a few cents apart; the Princeton/St. Thomas and Paris/Brest mispairs were 15-25¢ apart.
// 2. The Polymarket game date must equal Kalshi's (both name games by their local date; Princeton/UNCW 11-27 vs Princeton/St. Thomas 11-28 fails here).
// 3. Breaker: any failed live trade (one-legged, unconfirmed, wrong pair) or $5+ realized loss in the last 24h stops new live trades until Amos clears it.
const PM_SLUG_EVENTS = new Map(); // Polymarket slug -> Kalshi event tickers that mapped to it (6h). Two Kalshi games on one Polymarket market = refuse.
function notePair(slug, kEvent) { if (!slug) return; const m = PM_SLUG_EVENTS.get(slug) || new Map(); m.set(kEvent, Date.now()); for (const [k, t] of m) if (Date.now() - t > 6 * 3600e3) m.delete(k); PM_SLUG_EVENTS.set(slug, m); }
// A Kalshi leg unwound while the Polymarket result was unclear (POST error / 429 / timeout / no final state) is a failed trade, not a clean miss:
// Polymarket may hold a naked leg. New rows carry pmUnclear; older rows are recognised by their step text.
const unclearUnwind = x => x.status === 'unwound' && (x.pmUnclear === true || (x.steps || []).some(s => /Polymarket answer unclear|POST_ERROR|Polymarket order result unclear|Polymarket error:/.test(String(s))));
function breaker() {
  let cleared = 0; try { cleared = +JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'arb-breaker.json'), 'utf8')).t || 0; } catch {}
  let A; try { A = LIVE.readLiveStrict(); } catch (e) { // fail CLOSED: a ledger we cannot read is not "no failed trades"
    if (!LIVE.halted()) LIVE.halt('Safety breaker: the trade ledger (data/arb-live.json) is unreadable or corrupt. Check it, then clear the halt to resume.', null);
    return 'safety breaker: trade ledger unreadable'; }
  const since = Math.max(Date.now() - 864e5, cleared);
  const bad = A.filter(x => (x.settledAt || x.t) > since && (/UNHEDGED|UNVERIFIED|MISPAIRED|BROKEN/.test(x.status || '') || unclearUnwind(x)));
  const lost = A.filter(x => (x.settledAt || x.t) > since && (x.status !== 'locked' || x.realized != null)).reduce((t, x) => t + (x.realized != null ? Math.max(0, -x.realized) : Math.abs(+x.loss || 0)), 0);
  if (bad.length || lost >= 5) { const why = `${bad.length ? bad.length + ' failed live trade(s)' : '$' + lost.toFixed(2) + ' lost'} in the last 24h`;
    if (!LIVE.halted()) LIVE.halt(`Safety breaker: ${why}. Check the Artie tab, then clear the halt to resume.`, bad[0] || null);
    return 'safety breaker: ' + why; }
  return null;
}
function liveSafety(o) {
  if (o.gap == null || Math.abs(o.gap) > 0.10) return `safety: exchanges ${o.gap == null ? 'not both priced' : Math.round(Math.abs(o.gap) * 100) + '¢ apart'} (live needs ≤10¢)`;
  const ev = String(o.k?.ticker || '').split('-').slice(0, 2).join('-'), info = parseSuffix(ev), pd = (String(o.pm?.slug || '').match(/(\d{4}-\d{2}-\d{2})/) || [])[1];
  if (!info || !pd) return 'safety: could not read both game dates';
  if (pd !== info.date) return `safety: Polymarket game is ${pd}, Kalshi game is ${info.date}`;
  const tm = (String(o.k?.ticker || '').split('-')[1] || '').match(/^\d\d[A-Z]{3}\d\d(\d{4})/); // Kalshi puts the start time in the ticker for doubleheaders
  if (tm) { if (!o.start) return 'safety: Kalshi game has a start time but Polymarket gave none';
    const et = new Date(o.start).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).replace(':', '');
    const mins = v => +v.slice(0, 2) * 60 + +v.slice(2); if (Math.abs(mins(et) - mins(tm[1])) > 90) return `safety: Kalshi game starts ${tm[1]} ET, Polymarket game ${et} ET (different games?)`; }
  const evs = PM_SLUG_EVENTS.get(o.pm?.slug); if (evs && evs.size > 1) return `safety: ${evs.size} Kalshi games map to one Polymarket market`;
  return breaker();
}

// ---------- find the Polymarket event for a Kalshi game ----------
const FALLBACK_SLUGS = new Set(); // slugs found by name search (not built from Kalshi's team codes) get a strict both-teams check
const pmSlugCache = new Map(); // kalshi event -> { slug|null, t }
async function findPmEvent(kev, L, info) {
  const c = pmSlugCache.get(kev.event_ticker);
  if (c && (c.slug || Date.now() - c.t < 6 * 3600e3)) return c.slug;
  let slug = null;
  // Kalshi and Polymarket use different codes for some teams; try the known aliases and a 2-letter trim
  const ALIAS = { nba: { NYK: 'ny', PHX: 'pho', GSW: 'gs', SAS: 'sa', NOP: 'no', BKN: 'bkn' }, nhl: { VGK: 'veg', WSH: 'was', NSH: 'nas', MTL: 'mon', TBL: 'tb', LAK: 'la', NJD: 'nj', SJS: 'sj' } }[L.lg] || {};
  const variants = c => [...new Set([c.toLowerCase(), ALIAS[c], c.length === 3 ? c.slice(0, 2).toLowerCase() : null].filter(Boolean))];
  const splits = []; for (let i = 2; i <= info.codes.length - 2; i++) splits.push(i);
  splits.sort((x, y) => Math.abs(x - info.codes.length / 2) - Math.abs(y - info.codes.length / 2)); // even split first
  const cands = [];
  for (const i of splits.slice(0, 3)) for (const x of variants(info.codes.slice(0, i))) for (const y of variants(info.codes.slice(i))) cands.push(`${L.lg}-${x}-${y}-${info.date}`);
  for (const s of L.slugGuess === false ? [] : [...new Set(cands)].slice(0, 12)) {
    if (await get('p', '/v1/events/slug/' + s).catch(() => null)) { slug = s; break; }
  }
  if (!slug) { // fallback: search by team names, same league, date within a day
    const q = String(kev.title || '').replace(/\(.*?\)|[^A-Za-z ]/g, ' ').replace(/\bvs\b|\bat\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const r = await get('p', `/v1/search?query=${encodeURIComponent(q)}&limit=20`).catch(() => null);
    const days = [info.date, shiftDate(info.date, -1), shiftDate(info.date, 1)];
    const hit = (r?.events || []).find(e => String(e.slug).startsWith(L.lg + '-') && days.some(d => String(e.slug).endsWith(d)) && !e.closed && teamsMatch(kev.title, e.title, !!L.college));
    slug = hit ? hit.slug : null; if (slug) FALLBACK_SLUGS.add(slug);
  }
  pmSlugCache.set(kev.event_ticker, { slug, t: Date.now() });
  return slug;
}

// ---------- build comparable YES/NO propositions on each side ----------
function kQuote(m) {
  return { yesAsk: num(m.yes_ask_dollars), yesBid: num(m.yes_bid_dollars), noAsk: num(m.no_ask_dollars), noBid: num(m.no_bid_dollars),
    ticker: m.ticker, rules: m.rules_primary || '', title: m.title || m.yes_sub_title || '' };
}
function pmQuote(m, invert) { // Polymarket quotes are in YES (long side) terms
  const bb = num(m.bestBidQuote), ba = num(m.bestAskQuote), c = 0.07; // game markets are sports: 0.07 is what Polymarket actually charged on Amos's fills (its feeCoefficient field says 0.11)
  const q = { yesAsk: ba, yesBid: bb, noAsk: bb == null ? null : +(1 - bb).toFixed(4), noBid: ba == null ? null : +(1 - ba).toFixed(4), slug: m.slug, fee: c,
    rules: String(m.description || m.question || '').replace(/\s+/g, ' '), title: m.question || m.title || '', invert: !!invert };
  if (!invert) return q;
  return { ...q, yesAsk: q.noAsk, yesBid: q.noBid, noAsk: q.yesAsk, noBid: q.yesBid };
}
function compare(key, label, k, p, meta) {
  if (k.yesAsk == null || k.noAsk == null || p.yesAsk == null || p.noAsk == null) return null;
  const legs = [
    { yesOn: 'Kalshi', noOn: 'Polymarket', yes: k.yesAsk, no: p.noAsk, fees: kFee(k.yesAsk) + pmFee(p.noAsk, p.fee) },
    { yesOn: 'Polymarket', noOn: 'Kalshi', yes: p.yesAsk, no: k.noAsk, fees: pmFee(p.yesAsk, p.fee) + kFee(k.noAsk) },
  ].map(l => ({ ...l, cost: +(l.yes + l.no).toFixed(4), profit: +(1 - l.yes - l.no - l.fees).toFixed(4) }));
  const best = legs.sort((a, b) => b.profit - a.profit)[0];
  const kMid = k.yesBid != null ? (k.yesAsk + k.yesBid) / 2 : null, pMid = p.yesBid != null ? (p.yesAsk + p.yesBid) / 2 : null;
  // Safety net: the same question can't trade 25¢+ apart on two big exchanges. That's a bad match, never a lock.
  const kRef = kMid ?? (k.yesAsk + (1 - k.noAsk)) / 2, pRef = pMid ?? (p.yesAsk + (1 - p.noAsk)) / 2;
  if (Math.abs(kRef - pRef) > 0.25) return null;
  // "yes" names the outcome the YES leg pays on, for plain-English alerts
  return { key, label, ...meta, best, k: { ticker: k.ticker, yesAsk: k.yesAsk, noAsk: k.noAsk, mid: kMid }, pm: { slug: p.slug, yesAsk: p.yesAsk, noAsk: p.noAsk, mid: pMid, invert: !!p.invert, fee: p.fee ?? 0.095 },
    gap: kMid != null && pMid != null ? +(kMid - pMid).toFixed(4) : null, kRules: k.rules.slice(0, 240), pmRules: p.rules.slice(0, 240) };
}

// ---------- one game ----------
async function scanGame(kev, series, L, info, out) {
  const slug = await findPmEvent(kev, L, info);
  if (!slug) { out.unmatched.push(`${L.name}: ${kev.title}`); return; }
  const [km, pe] = await Promise.all([get('k', `/markets?event_ticker=${kev.event_ticker}&limit=50`), get('p', '/v1/events/slug/' + slug)]);
  const ev = pe?.event || pe; if (!ev) return; notePair(slug, kev.event_ticker);
  if (FALLBACK_SLUGS.has(slug) && !teamsMatch(kev.title, ev.title || '', !!L.college)) { out.unmatched.push(`${L.name}: ${kev.title} (Polymarket event "${ev.title || slug}" is a different game)`); pmSlugCache.set(kev.event_ticker, { slug: null, t: Date.now() }); return; }
  const pms = (ev.markets || []).filter(m => m.active !== false && !m.closed && !m.hidden);
  const game = `${L.name}: ${kev.title}`, start = ev.startTime || pms[0]?.gameStartTime || null;
  out.games.push({ league: L.name, title: kev.title, kalshi: kev.event_ticker, pm: slug, start });
  if (start && Date.parse(start) < Date.now() - 4 * 3600e3) return; // long over

  // winners: Kalshi market per outcome (suffix = team code or TIE)
  const kOut = new Map();
  for (const m of km?.markets || []) if (m.status === 'active') kOut.set(m.ticker.split('-').pop(), kQuote(m));
  const kTeams = [...kOut.keys()].filter(c => c !== 'TIE').sort((a, b) => (info.codes.startsWith(b) ? 1 : 0) - (info.codes.startsWith(a) ? 1 : 0));
  const parts = slug.split('-'); const pmTeams = [parts[1], parts[2]];
  const winners = pms.filter(m => /_(full_game|full_time)_winner$/.test(m.sportsMarketType || ''));
  const pOut = new Map();
  // Pair teams by NAME, never by position (Polymarket sometimes lists the two teams in the other order).
  const nm = s => String(s || '').toLowerCase().replace(/\b(st|state)\b\.?/g, 'state').replace(/[^a-z ]/g, ' ').split(/\s+/).filter(w => w.length > 1);
  const nameHit = (kName, words) => { const k = nm(kName); return k.length > 0 && k.every(w => words.includes(w)); };
  if (winners.length === 1 && kTeams.length === 2) { // US style: one market; YES = the long side's team
    const m = winners[0], sides = m.marketSides || [];
    const longS = sides.find(s => s.long), shortS = sides.find(s => !s.long);
    const words = s => nm(`${s?.team?.name || ''} ${s?.team?.alias || ''} ${s?.team?.safeName || ''} ${s?.description || ''} ${s?.team?.abbreviation || ''}`);
    const kName = c => kOut.get(c)?.title.replace(/ wins?$/i, '') || c;
    const aLong = nameHit(kName(kTeams[0]), words(longS)) || nameHit(kTeams[0], words(longS));
    const bLong = nameHit(kName(kTeams[1]), words(longS)) || nameHit(kTeams[1], words(longS));
    const aShort = nameHit(kName(kTeams[0]), words(shortS)) || nameHit(kTeams[0], words(shortS));
    const bShort = nameHit(kName(kTeams[1]), words(shortS)) || nameHit(kTeams[1], words(shortS));
    if (aLong && !bLong && (bShort || !aShort)) { pOut.set(kTeams[0], pmQuote(m, false)); pOut.set(kTeams[1], pmQuote(m, true)); }
    else if (bLong && !aLong && (aShort || !bShort)) { pOut.set(kTeams[1], pmQuote(m, false)); pOut.set(kTeams[0], pmQuote(m, true)); }
    else out.unmatched.push(`${L.name}: ${kev.title} (team names unclear: skipped)`);
  } else { // soccer style: one YES/NO market per outcome; match the team code or name, "draw" = TIE
    for (const m of winners) { const tail = m.slug.split('-').pop(); const side = (m.marketSides || []).find(s => s.long);
      let code = tail === 'draw' ? 'TIE' : null;
      if (!code) { code = kTeams.find(c => c.toLowerCase() === tail) || null;
        if (!code) { const own = nm(`${side?.team?.name || ''} ${side?.team?.alias || ''} ${side?.team?.abbreviation || ''}`); const hits = own.length ? kTeams.filter(c => c !== 'TIE' && nameHit(kOut.get(c)?.title.replace(/ wins?$/i, ''), own)) : [];
          code = hits.length === 1 ? hits[0] : null; if (!code) out.unmatched.push(`${L.name}: ${kev.title} (${tail}: team unclear, skipped)`); } } // the question names BOTH teams, so it can't decide (Brest market got paired with Paris FC, 11/26)
      if (code && !pOut.has(code)) pOut.set(code, pmQuote(m, false)); }
  }
  for (const [code, k] of kOut) { const p = pOut.get(code); if (!p) continue;
    const who = code === 'TIE' ? 'Draw' : (k.title.replace(/ wins?$/i, '') || code);
    const r = compare(`${kev.event_ticker}|${code}`, `${who} to win`, k, p, { game, league: L.name, kind: 'winner', note: L.note || '', start }); if (r) out.rows.push(r); }

  // player props (only near game time)
  if (!L.props || (start && Date.parse(start) - Date.now() > arbCfg().propsWithinHours * 3600e3)) return;
  const byType = {};
  for (const m of pms) if (L.props[m.sportsMarketType]) (byType[m.sportsMarketType] ||= []).push(m);
  for (const [type, list] of Object.entries(byType)) {
    const r = await get('k', `/markets?event_ticker=${L.props[type]}-${info.suf}&limit=500`).catch(() => null);
    const kp = new Map();
    for (const m of r?.markets || []) if (m.status === 'active' && m.floor_strike != null) kp.set(norm(String(m.title).split(':')[0]) + '|' + lk(m.floor_strike), kQuote(m));
    if (!kp.size) continue;
    for (const m of list) {
      const q = String(m.question || '').match(/Will (.+?) (?:record|have|score|throw|make) at least (\d+)/i);
      const player = m.metadata?.playerName || q?.[1]; const line = m.line != null ? lk(m.line) : q ? +q[2] - 0.5 : null;
      if (!player || line == null) continue;
      const k = kp.get(norm(player) + '|' + line); if (!k) continue;
      const stat = type.replace(/^(basketball|football)_player_/, '').replace(/_/g, ' ');
      const row = compare(`${k.ticker}`, `${player} ${line + 0.5}+ ${stat}`, k, pmQuote(m, false), { game, league: L.name, kind: 'prop', note: '', start });
      if (row) out.rows.push(row);
    }
  }
}

// ---------- cycle ----------
const alerted = new Map();
function logArb(o) { try { let A = []; try { A = JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch {} A.push({ t: Date.now(), ...o }); fs.writeFileSync(LOG, JSON.stringify(A.slice(-3000))); } catch {} }
async function notify(o) {
  if (arbCfg().notify !== true) return; // lock alerts OFF unless Amos turns them on (config arb.notify)
  const b = o.best, c = x => Math.round(x * 100) + '¢';
  await require('./notify-style').send({ who: 'arb', verb: 'ARB LOCK', what: `${(b.profit * 100).toFixed(1)}c/pair`, priority: 3, tab: 'arb',
    line1: `${o.label} (${o.game}): YES ${b.yesOn} ${c(b.yes)} + NO ${b.noOn} ${c(b.no)}`, line2: `Locks ${(b.profit * 100).toFixed(1)}¢ per $1 pair after fees.`, why: o.note || '' });
}
const S = { games: {}, futures: {} };
const execCfg = () => ({ mode: 'paper', maxPerSideUsd: 50, ...(arbCfg().exec || {}) }); // daily/open caps: Amos sets them on the board
function save(part, s) { S[part] = s; let paper = null; try { paper = EXEC.paperSummary(); } catch {}
  const all = { ...S.games, heartbeat: Date.now(), futures: S.futures, exits: S.exits || null, brackets: S.brackets || null, paper, exec: execCfg(), skips: SKIPS.slice(0, 40).map(({ k, ...x }) => x) };
  const tmp = STATE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(all)); fs.renameSync(tmp, STATE); }

function annualize(o, closes) { // a lock that settles in a year is worth far less than one that settles tonight
  const t = Math.max(...closes.filter(Boolean).map(d => Date.parse(d)).filter(Number.isFinite), Date.now());
  const days = Math.max(1, (t - Date.now()) / 864e5); o.days = Math.round(days);
  o.annualPct = o.best.cost > 0 ? Math.round((o.best.profit / (o.best.cost + o.best.fees)) * (365 / days) * 100) : null; return o;
}
async function alertLocks(opps, gate, opts) {
  const C = arbCfg();
  for (const o of opps) {
    if (o.best.profit < C.minLockCents / 100 || (gate && !gate(o))) continue;
    const k = o.key + '|' + o.best.yesOn, prev = alerted.get(k);
    if (prev && Date.now() - prev.t < 60 * 60e3 && o.best.profit < prev.p + 0.01) continue;
    alerted.set(k, { t: Date.now(), p: o.best.profit }); logArb(o); await notify(o);
  }
  await autoTrade(opps, gate, opts);
}
// Bot buys only clean locks: no rule warnings (NFL ties / NHL OT), futures only when sure or confirmed by Amos
const slugHits = new Map();
const SKIPS = []; // why the bot passed on a lock (shown on the Arb tab)
function skipped(o, why) { const k = o.label + '|' + why, prev = SKIPS.find(x => x.k === k); if (prev && Date.now() - prev.t < 10 * 60e3) return;
  SKIPS.unshift({ k, t: Date.now(), label: o.label, game: o.game, why, cents: +(o.best.profit * 100).toFixed(1) }); if (SKIPS.length > 60) SKIPS.length = 60; }
const slugBusy = s => Date.now() - (slugHits.get(s) || 0) < 30 * 60e3;
async function autoTrade(opps, gate, opts) {
  const X = { ...arbCfg(), ...execCfg() };
  const realMode = X.mode; X.mode = FAST.fastMode(X.mode, opts, arbCfg()); // fast-lane locks are paper-only while arb.fastPaperOnly is on (default)
  if (X.mode !== 'paper' && X.mode !== 'live') return;
  // A fast lock forced to paper does NOTHING but log: no paperTrade, no slugHits, so it can never block a slow live trade on that market.
  // The live safety gates below still run as in live mode, so 'would fire' means live would have fired it.
  const forced = realMode === 'live' && X.mode === 'paper', gm = forced ? 'live' : X.mode;
  if (cfg().paused) { for (const o of opps) skipped(o, 'everything is paused (master pause)'); return; }
  for (const o of opps) {
    if (slugBusy(o.pm.slug)) { skipped(o, 'already traded this market in the last 30 min'); continue; }
    if (o.best.profit < X.minLockCents / 100) { skipped(o, `under ${X.minLockCents}¢ per contract after fees`); continue; }
    if (o.note && o.kind !== 'future') { skipped(o, 'rule risk: ' + o.note); continue; }
    if (o.conf === 'check') { skipped(o, 'futures match not confirmed (tap ✓ Same question)'); continue; }
    if (gm === 'live' && o.kind === 'winner' && SOCCER.has(o.league)) { skipped(o, 'soccer games: paper only until the draw-matching fix is verified'); continue; }
    if (gate && !gate(o)) { skipped(o, 'settles too far out for the %/yr bar'); continue; }
    // Futures go LIVE only on pairs Amos confirmed on the board, and only when both exchanges price them within 10¢ (paper still tests 'sure' ones)
    if (gm === 'live' && o.kind === 'future' && (o.conf !== 'confirmed' || o.gap == null || Math.abs(o.gap) > 0.10)) { skipped(o, 'futures: live only for pairs you confirmed'); continue; }
    if (gm === 'live') { const why = o.kind === 'future' ? (o.boundUnknown ? 'futures: edge wording unclear on one side' : breaker()) : liveSafety(o); if (why) { skipped(o, why); continue; } }
    if (forced) { noteWouldFire(o); continue; }
    try {
      if (X.mode === 'live') {
        const r = await LIVE.liveTrade(get, o, X, EXEC, notifyLive);
        if (r && r.status && r.status !== 'missed') slugHits.set(o.pm.slug, Date.now());
        if (r && r.status) { console.log(`[arb LIVE] ${r.label}: ${r.status} ${r.contracts} pairs ${r.status === 'locked' ? '+$' + r.profit : ''} | ${r.steps.join(' → ')}`); if (r.status === 'locked') await notifyLive({ rec: r }); else if (/error/.test(r.status)) await notifyLive({ rec: r, failed: true }); }
        else if (r && r.skipped) { skipped(o, r.skipped); console.log(`[arb LIVE] skip ${o.label}: ${r.skipped}`); }
      } else { const r = await EXEC.paperTrade(get, o, X); if (r && r.skipped) skipped(o, r.skipped); if (r && !r.skipped) slugHits.set(o.pm.slug, Date.now()); if (r && !r.skipped) console.log(`[arb paper] ${r.label}: ${r.contracts} pairs, +$${r.profit}`); }
    } catch (e) { console.warn('[arb exec]', e.message); }
  }
}
const WOULD_FIRE = []; // fast locks that live mode would have fired but fastPaperOnly held back (shown in the fast status block)
function noteWouldFire(o) { WOULD_FIRE.unshift({ t: Date.now(), label: o.label, game: o.game, cents: +(o.best.profit * 100).toFixed(1), lockToFireMs: o.lockToFireMs ?? null }); if (WOULD_FIRE.length > 20) WOULD_FIRE.length = 20;
  console.log(`[arb fast] would fire (paper-only, nothing placed): ${o.label} +${(o.best.profit * 100).toFixed(1)}¢`); }
let lastFailAlert = 0;
async function notifyLive({ rec, halt, failed }) {
  if (!rec) return; const S = require('./notify-style'), $ = x => '$' + (+x || 0).toFixed(2);
  if (halt) return S.send({ who: 'arb', verb: 'ARB HALTED', what: 'one leg needs you', priority: 5, tab: 'arb', tags: ['rotating_light'], // never auto-unwinds: Amos decides
    line1: LIVE.haltDetail(rec) || `${rec.label}: check both exchanges.`, line2: `${rec.label}. Check both exchanges, then clear the halt on the Arb tab.`, why: (rec.steps || []).join(' > ') });
  if (failed) { if (Date.now() - lastFailAlert < 60 * 60e3) return; lastFailAlert = Date.now(); // at most one per hour
    return S.send({ who: 'arb', verb: 'ARB ORDER FAILED', what: 'nothing bought', priority: 3, tab: 'arb',
      line1: `Nothing was bought. The bot keeps trying.`, line2: rec.label, why: (rec.steps || []).join(' > ') }); }
  return S.send({ who: 'arb', verb: 'ARB LOCKED', what: `+${$(rec.profit)}`, priority: 4, tab: 'arb',
    line1: `${rec.contracts} pairs: YES on ${rec.yesOn} + NO on ${rec.noOn}. Hold both to settlement.`,
    line2: `In ${$(rec.yCost + rec.nCost + rec.fees)} -> pays ${$(rec.contracts)} win or lose.`, why: rec.label });
}

// ---------- futures / everything-else cycle ----------
const SKIP = new Set([...Object.keys(LEAGUES), ...Object.values(LEAGUES).flatMap(L => Object.values(L.props || {}))]);
async function futuresCycle() {
  const C = arbCfg(), t0 = Date.now();
  save('futures', { ...S.futures, scanning: 'loading Kalshi' });
  const K = await FUT.kalshiUniverse(get, s => SKIP.has(s) || /^KXMVE/.test(s));
  save('futures', { ...S.futures, scanning: 'loading Polymarket' });
  const P = await FUT.pmUniverse(get);
  save('futures', { ...S.futures, scanning: 'matching' });
  const ix = FUT.buildIndex(K), M = FUT.match(P, K, ix);
  const rows = [];
  for (const m of M) {
    const k = { yesAsk: m.k.yesAsk, yesBid: m.k.yesBid, noAsk: m.k.noAsk, noBid: m.k.noBid, ticker: m.k.ticker, rules: m.k.rules, title: m.k.title };
    const p = { yesAsk: m.p.yesAsk, yesBid: m.p.yesBid, noAsk: m.p.yesBid == null ? null : +(1 - m.p.yesBid).toFixed(4), noBid: m.p.yesAsk == null ? null : +(1 - m.p.yesAsk).toFixed(4), slug: m.p.slug, fee: m.p.fee, rules: m.p.rules };
    const label = `${m.p.eventTitle}${m.p.outcome ? ': ' + m.p.outcome : ''}`;
    const r = compare(m.id, label, k, p, { game: `${m.p.cat || ''} · Kalshi: ${m.k.eventTitle}${m.k.outcome ? ' → ' + m.k.outcome : ''}`, league: m.p.cat, kind: 'future',
      conf: m.conf, score: +m.score.toFixed(2), dateGapDays: m.days, pairId: m.id, kTitle: m.k.title, boundUnknown: !!m.boundUnknown, note: m.boundUnknown ? 'Edge wording unclear on one side (can\'t tell "above X" from "X or more"). Live is blocked until it\'s readable.' : m.boundary ? 'Edge-number mismatch: one side is "above X", the other "X or more". If it lands exactly on X, both legs lose. Not a lock.' : m.conf === 'check' ? 'Auto-matched by text: confirm it is the same question before buying.' : '', boundary: !!m.boundary });
    if (r) { try { const rc = require('./rules').check(m.k.rules, m.p.rules, m.k.close, m.p.close); r.ruleCheck = rc;
        if (!rc.ok) { r.conf = 'check'; r.note = 'Rules differ: ' + rc.issues.join(' ') + (r.note ? ' ' + r.note : ''); } else if (rc.warnings.length) r.note = (r.note ? r.note + ' ' : '') + 'Heads-up: ' + rc.warnings.join(' '); } catch {}
      rows.push(annualize(r, [m.p.close, m.k.close])); }
  }
  const opps = rows.filter(r => r.best.profit > 0).sort((a, b) => (b.annualPct ?? 0) - (a.annualPct ?? 0));
  const gaps = rows.filter(r => r.gap != null && Math.abs(r.gap) >= C.gapCents / 100 && r.conf !== 'check').sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
  const cats = {}; for (const r of rows) cats[r.league || '?'] = (cats[r.league || '?'] || 0) + 1;
  save('futures', { scanning: null, updated: Date.now(), ms: Date.now() - t0, kalshiMarkets: K.length, pmMarkets: P.length, matched: rows.length,
    high: rows.filter(r => r.conf !== 'check').length, cats, opps: opps.slice(0, 60), gaps: gaps.slice(0, 40),
    toReview: rows.filter(r => r.conf === 'check' && r.best.profit > -0.02).sort((a, b) => b.best.profit - a.best.profit).slice(0, 40) });
  await alertLocks(opps, o => o.conf !== 'check' && (o.days <= 30 || (o.annualPct ?? 0) >= C.minAnnualPct));
  console.log(`[arb futures] Kalshi ${K.length} · Polymarket ${P.length} · matched ${rows.length} (${rows.filter(r => r.conf !== 'check').length} sure) · ${opps.length} locks (${Math.round((Date.now() - t0) / 1000)}s)`);
}

async function cycle() {
  const C = arbCfg(), t0 = Date.now();
  const out = { rows: [], games: [], unmatched: [], errors: [] };
  const today = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10), until = shiftDate(today, C.daysAhead);
  for (const [series, L] of Object.entries(LEAGUES)) {
    try { save('games', { ...S.games, scanning: L.name, scanGames: out.games.length }); } catch {}
    let evs = [];
    try { evs = (await get('k', `/events?series_ticker=${series}&status=open&limit=200`))?.events || []; } catch (e) { out.errors.push(e.message); continue; }
    for (const kev of evs) {
      const info = parseSuffix(kev.event_ticker); if (!info || info.date < today || info.date > until) continue;
      try { await scanGame(kev, series, L, info, out); } catch (e) { out.errors.push(`${kev.event_ticker}: ${e.message}`); }
    }
  }
  const opps = out.rows.filter(r => r.best.profit > 0).sort((a, b) => b.best.profit - a.best.profit);
  const gaps = out.rows.filter(r => r.gap != null && Math.abs(r.gap) >= C.gapCents / 100).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
  const leagues = {}; for (const g of out.games) leagues[g.league] = (leagues[g.league] || 0) + 1;
  save('games', { scanning: null, updated: Date.now(), ms: Date.now() - t0, mode: 'alerts only', games: out.games.length, leagues, compared: out.rows.length, matched: out.rows.length,
    opps: opps.slice(0, 50), gaps: gaps.slice(0, 50), nearMisses: out.rows.filter(r => r.best.profit <= 0).sort((a, b) => b.best.profit - a.best.profit).slice(0, 10),
    unmatched: out.unmatched.slice(0, 40), errors: out.errors.slice(0, 20), error: out.errors[0] || null });
  for (const o of opps) annualize(o, [o.start]);
  FAST_PAIRS = out.rows.filter(r => r.kind !== 'future'); // the fast lane re-quotes the closest of these every few seconds
  try { FAST.saveSlugCache(SLUG_FILE, SLUG_MAPS); } catch (e) { console.warn('[arb slugs]', e.message); }
  await alertLocks(opps);
  console.log(`[arb] ${out.games.length} games, ${out.rows.length} compared, ${opps.length} locks, ${gaps.length} gaps, ${out.unmatched.length} unmatched (${Math.round((Date.now() - t0) / 1000)}s)`);
}

async function futuresLoop() {
  await sleep(20e3);
  for (;;) {
    const C = arbCfg();
    if (C.enabled !== false && C.futures !== false) { try { await futuresCycle(); } catch (e) { console.warn('[arb futures]', e.message); save('futures', { ...S.futures, scanning: null, error: e.message }); } }
    await sleep(Math.max(2, +C.futuresMin || 5) * 60e3);
  }
}
async function bracketLoop() { // one-exchange locks on Kalshi bracket / multi-outcome events (scan + alert only)
  await sleep(90e3);
  for (;;) { const C = arbCfg(); if (C.enabled !== false && C.brackets !== false) { try { S.brackets = await require('./brackets').scan(get); try { S.brackets.pm = await require('./brackets').scanPmRanges(get); console.log(`[arb brackets] Polymarket ranges: ${S.brackets.pm.rangeMarkets} range markets, ${S.brackets.pm.complete}/${S.brackets.pm.ladders} proven complete ladders, ${S.brackets.pm.found} locks (${S.brackets.pm.secs}s)`); } catch (e) { console.warn('[arb pm ranges]', e.message); } save('brackets', S.brackets);
      console.log(`[arb brackets] ${S.brackets.mutuallyExclusive} bracket events, ${S.brackets.found} locks (${S.brackets.secs}s)`); } catch (e) { console.warn('[arb brackets]', e.message); } }
    await sleep(Math.max(10, +C.bracketMin || 20) * 60e3); }
}
async function exitLoop() { // open live locks: can both legs be sold now for at least the settlement profit?
  await sleep(45e3);
  for (;;) { try { const L0 = require('./arb-live'); const n = await L0.settleLocks(); if (n) console.log('[arb] settled', n, 'lock(s)'); } catch (e) { console.warn('[arb settle]', e.message); } // Artie lives here, so he marks his own locks settled
    try { const n = await EXEC.settlePaper(get, execCfg()); if (n) console.log('[arb paper] settled', n, 'paper lock(s)'); } catch (e) { console.warn('[arb paper settle]', e.message); } // paper P&L is booked only here, after both markets resolve
    try { const X = { ...arbCfg(), ...execCfg() }; if (X.mode === 'live') { const L = require('./arb-live'); S.exits = { t: Date.now(), mode: X.earlyExit || 'alert', list: await L.earlyExitScan(X, get, require('./notify-style')) }; save('exits', S.exits); } } catch (e) { console.warn('[arb exit scan]', e.message); }
    await sleep(5 * 60e3); }
}
// ---------- fast lane: re-quote the ~50 pairs closest to locking every few seconds; fire a lock at once ----------
const SLUG_FILE = path.join(DATA, 'arb-slugs.json'), SLUG_MAPS = { slugCache: pmSlugCache, slugEvents: PM_SLUG_EVENTS, fallback: FALLBACK_SLUGS };
let FAST_PAIRS = []; const COOL = new Map(); // market -> last fast fire time (fast-lane cooldown, arb.fastCooldownSec)
function mergeFast(rows, r) { // fresh quotes into the Artie tab lists (opps / near misses), so they refresh on the fast cycle
  const fresh = new Map(rows.map(x => [x.key, x])), base = [...(S.games.opps || []), ...(S.games.nearMisses || [])].filter(x => !fresh.has(x.key));
  const all = [...base, ...rows];
  return { ...S.games, opps: all.filter(x => x.best.profit > 0).sort((a, b) => b.best.profit - a.best.profit).slice(0, 50),
    nearMisses: all.filter(x => x.best.profit <= 0).sort((a, b) => b.best.profit - a.best.profit).slice(0, 10),
    fast: { t: r.t, ms: r.ms, pairs: r.list, quoted: r.quoted, locks: r.locks, fired: r.fired.slice(0, 10), rejected: r.rejected.slice(0, 10), cooling: r.cooling || 0, wouldFire: WOULD_FIRE.slice(0, 10), kReqs: r.stats?.kReqs, pReqs: r.stats?.pReqs, paperOnly: arbCfg().fastPaperOnly !== false } };
}
async function fastCycle() {
  const C = arbCfg();
  const r = await FAST.fastCycle({ cfg: C, get: getFast, kQuote, pmQuote, compare, pairs: () => FAST_PAIRS, fallbackMax: C.fastFallbackMax, paused: w => LIMF[w].pausedMs(), breaker, halted: () => LIVE.halted(), cooldown: COOL,
    fire: async (locks, opts) => { for (const o of locks) annualize(o, [o.start]); await alertLocks(locks, null, opts); } });
  if (r.list) save('games', mergeFast(r.rows, r));
  if (r.fired.length || r.rejected.length) console.log(`[arb fast] ${r.list} pairs in ${r.ms}ms: ${r.fired.length} fired${r.fired.length ? ' (lock->fire ' + r.fired.map(f => f.lockToFireMs + 'ms').join(', ') + ')' : ''}, ${r.rejected.length} rejected`);
  return r;
}
async function fastLoop() {
  await sleep(5e3);
  for (;;) {
    const C = arbCfg(), t = Date.now(); applyRates(C);
    if (C.enabled !== false && C.fast !== false && FAST_PAIRS.length) { try { await fastCycle(); } catch (e) { console.warn('[arb fast]', e.message); } }
    await sleep(Math.max(250, Math.min(30, Math.max(3, +C.fastSec || 4)) * 1000 - (Date.now() - t)));
  }
}
async function main() {
  console.log('[arb] Kalshi ↔ Polymarket arb bot started (alerts only)');
  try { const n = FAST.loadSlugCache(SLUG_FILE, SLUG_MAPS); if (n) console.log(`[arb] slug cache: ${n} games loaded from disk`); } catch (e) { console.warn('[arb slugs]', e.message); }
  futuresLoop(); exitLoop(); bracketLoop(); fastLoop();
  for (;;) {
    const C = arbCfg(); applyRates(C);
    if (C.enabled === false) { await sleep(60e3); continue; }
    try { await cycle(); } catch (e) { console.warn('[arb]', e.message); }
    await sleep(Math.max(30, +C.cycleSec || 90) * 1000);
  }
}
if (require.main === module) main();
module.exports = { scanGame, teamsMatch, liveSafety, breaker, unclearUnwind, notifyLive, cycle, futuresCycle, parseSuffix, compare, pmQuote, kQuote, lk, autoTrade, alertLocks, fastCycle, LEAGUES, LIM, LIMF, _get: get, _getFast: getFast, _applyRates: applyRates,
  _setPairs: rows => { FAST_PAIRS = rows; }, _state: () => S };
