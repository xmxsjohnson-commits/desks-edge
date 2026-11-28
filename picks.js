// picks.js: logs every Lean/Strong play, records its last pre-kickoff price (closing line),
// grades it from Polymarket market resolution first (box-score only as fallback).
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'data', 'picks.json');
const PM = 'https://gateway.polymarket.us';
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
let picks = [];
try { picks = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(picks), () => {}); } }, 5000).unref();

const sidePrice = (pr, side) => !pr ? null : side === 'yes' ? (pr.ask ?? pr.mid) : pr.bid != null ? 1 - pr.bid : pr.mid != null ? 1 - pr.mid : null;
const sideMid = (pr, side) => !pr || pr.mid == null ? null : side === 'yes' ? pr.mid : 1 - pr.mid;
const normName = s => String(s || '').toLowerCase().replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, '').replace(/[^a-z]/g, '');
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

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
function pendingGids() {
  return [...new Set(picks.filter(needsGrade).map(p => p.gid).filter(Boolean))];
}
function needsGradeGid(id) {
  return picks.some(p => String(p.gid) === String(id) && needsGrade(p));
}

function parseJsonArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; } }
  return null;
}

// Parse a Polymarket US market object (gateway /v1/events or /v1/markets) into a grade resolution.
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

async function pmGet(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Polymarket ${r.status} for ${url.replace(PM, '')}`);
  return r.json();
}

async function fetchEventMarkets(eventSlug) {
  const j = await pmGet(`${PM}/v1/events/slug/${encodeURIComponent(eventSlug)}`);
  return (j.event && j.event.markets) || j.markets || [];
}

async function fetchMarketBySlug(slug) {
  const j = await pmGet(`${PM}/v1/markets?slug=${encodeURIComponent(slug)}`);
  return (j.markets || [])[0] || null;
}

const CAT = { // ESPN box-score label -> our stat key (fallback only)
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
  for (const p of players.values()) p.stats.td = (p.stats.rushTD || 0) + (p.stats.recTD || 0);
  return [...players.values()];
}

// Is the ESPN game final? Missing/unknown status counts as NOT final (fail closed).
function summaryIsFinal(sum) {
  const t = sum && sum.header && sum.header.competitions && sum.header.competitions[0] && sum.header.competitions[0].status && sum.header.competitions[0].status.type;
  return !!(t && (t.state === 'post' || t.completed === true));
}
async function fetchBoxGame(gid) {
  const r = await fetch(`${ESPN}/summary?event=${encodeURIComponent(gid)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`ESPN summary ${r.status}`);
  const sum = await r.json();
  return { players: parseBox(sum), final: summaryIsFinal(sum) };
}
async function fetchBoxPlayers(gid) {
  const r = await fetch(`${ESPN}/summary?event=${encodeURIComponent(gid)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`ESPN summary ${r.status}`);
  return parseBox(await r.json());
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

function setWinLoss(p, won, extra) {
  p.result = won ? 'win' : 'loss';
  const entry = +p.entry;
  const fee = Number.isFinite(entry) ? 0.07 * (1 - entry) : 0; // Polymarket sports taker fee measured on real fills, 2026-11-27
  p.profit = Number.isFinite(entry) && entry > 0 ? (won ? (1 - entry) / entry : -1) - fee : 0;
  Object.assign(p, extra || {});
}

// opts.gameFinal === true is REQUIRED for the box-score fallback (and for stamping p.final): a game that is not final must
// stay pending, never be graded off a mid-game box score. Fails closed when omitted.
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
    return 'polymarket-void';
  }
  if (boxPlayer && gameFinal) {
    const v = boxPlayer.stats?.[p.stat] ?? 0;
    const hit = v >= p.line, won = p.side === 'yes' ? hit : !hit;
    setWinLoss(p, won, { final: v, gradeSource: 'boxscore', finalGame: true });
    return 'boxscore';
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

// Pull PM resolutions for a set of picks: use any already-attached marketState, then one event fetch per game, then per-slug fallback.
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
      console.warn('[picks] event resolve failed', ev, e.message);
    }
  }
  const still = missing.filter(p => !out[p.slug] || (out[p.slug].state !== 'resolved' && out[p.slug].state !== 'void'));
  for (const p of still) {
    try {
      const m = await fetchMarketBySlug(p.slug);
      if (m) out[p.slug] = parsePmResolution(m);
    } catch (e) {
      console.warn('[picks] market resolve failed', p.slug, e.message);
    }
  }
  return out;
}

function gradeList(pickList, resolutions, players, gameFinal) {
  let n = 0;
  for (const p of pickList) {
    const prev = p.result;
    const src = applyResolution(p, resolutions[p.slug], findBoxPlayer(players, p), { gameFinal: gameFinal === true });
    if (p.result !== prev || p.gradeSource) { dirty = true; n++; }
    p.gradeSource = p.gradeSource || (src === 'pending' ? undefined : src);
  }
  return n;
}

// called with a full game detail every minute or so
async function record(d, notify) {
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
  // 3) grade at final: Polymarket resolution first, box-score by id OR name as fallback. Never void on a missed box-score row.
  if (m.state === 'post') {
    const pending = picks.filter(x => x.gid === m.id && needsGrade(x));
    if (pending.length) {
      let resolutions = {};
      try { resolutions = await fetchResolutions(pending, d); } catch (e) { console.warn('[picks] pm resolve', e.message); }
      gradeList(pending, resolutions, d.players || [], m.state === 'post');
    }
  }
}

async function regradeSince(day, opts) {
  const since = String(day || '2026-11-22');
  const force = !!(opts && opts.force);
  const list = (opts && opts.picks) || picks;
  const targets = list.filter(p => {
    const d = pickDay(p);
    if (!d || d < since) return false;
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
      console.warn('[picks] regrade pm', gid, e.message);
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
        console.warn('[picks] regrade box', gid, e.message);
        boxByGid[gid] = []; finalByGid[gid] = false;
      }
    }
    for (const p of group) {
      const res = resolutions[p.slug];
      const hasPm = res && (res.state === 'resolved' || res.state === 'void');
      if (!force && p.result && p.result !== 'void' && !hasPm) continue;
      if (!hasPm && (p.result === 'win' || p.result === 'loss') && force) {
        // PM unavailable: leave existing win/loss, do not invent a void.
        continue;
      }
      const src = applyResolution(p, res, findBoxPlayer(boxByGid[gid] || [], p), { gameFinal: finalByGid[gid] === true });
      dirty = true;
      if (src === 'polymarket') summary.pm++;
      else if (src === 'polymarket-void') summary.pmVoid++;
      else if (src === 'boxscore') summary.box++;
      else summary.pending++;
    }
  }
  if (opts && opts.flush) flushSync();
  return summary;
}

function flushSync() {
  dirty = false;
  fs.writeFileSync(FILE, JSON.stringify(picks));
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

// Occasional catch-up: re-check leftover voids/pending once PM has resolved (games may have left the scoreboard).
let catchingUp = false;
setInterval(() => {
  if (catchingUp) return;
  const pending = picks.filter(needsGrade);
  if (!pending.length) return;
  catchingUp = true;
  regradeSince('2026-11-01', { force: false }).catch(e => console.warn('[picks] catch-up', e.message)).finally(() => { catchingUp = false; });
}, 15 * 60e3).unref();

module.exports = {
  record, summary, parsePmResolution, regradeSince, pendingGids, needsGradeGid, needsGrade,
  eventSlugFromPick, findBoxPlayer, applyResolution, summaryIsFinal, fetchBoxGame, setWinLoss, flushSync, chicagoDay, pickDay,
};
