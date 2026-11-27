// books.js: sharp sportsbook prop lines via The Odds API (https://the-odds-api.com), with the bookmaker margin removed.
// Off until an API key is saved (Settings on the board, or config.json -> oddsApiKey).
const fs = require('fs');
const path = require('path');
const CFG = path.join(__dirname, 'config.json');
const IDLE = require('./idle');
const CREDITS = path.join(__dirname, 'data', 'odds-credits.json'); // per-day Odds API usage (Chicago day), last 14 days
const API = 'https://api.the-odds-api.com/v4/sports/americanfootball_nfl';
const MARKETS = { player_pass_yds: 'passYds', player_rush_yds: 'rushYds', player_reception_yds: 'recYds', player_receptions: 'rec', player_pass_tds: 'passTD',
  player_pass_completions: 'cmp', player_pass_attempts: 'att', player_anytime_td: 'td', player_pass_interceptions: 'int', player_rush_attempts: 'car' };
const BOOKS = 'pinnacle,draftkings,fanduel,betmgm,caesars,espnbet,fanatics,betrivers,circasports,betonlineag';

function config() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch {}
  if (!c.ntfyTopic) { c.ntfyTopic = 'nfl-edge-' + Math.random().toString(36).slice(2, 10); fs.writeFileSync(CFG, JSON.stringify({ oddsApiKey: '', oddsRefreshMin: 60, ...c }, null, 2)); }
  return { oddsApiKey: '', oddsRefreshMin: 60, ...c };
}
function saveConfig(patch) { const c = { ...config(), ...patch }; fs.writeFileSync(CFG, JSON.stringify(c, null, 2)); return c; }

const state = { remaining: null, used: null, lastError: null, events: null, eventsAt: 0, odds: new Map(), byGame: new Map(), skipped: 0 };
function loadCredits() { try { return JSON.parse(fs.readFileSync(CREDITS, 'utf8')) || {}; } catch { return {}; } }
// Count credits per Chicago day from the Odds API headers: x-requests-last (cost of this call) if sent,
// else the change in x-requests-used, else 0 (failed / quota-out calls cost nothing).
function recordCredits(r) {
  try {
    const last = r.headers.get('x-requests-last'), usedH = r.headers.get('x-requests-used'), remH = r.headers.get('x-requests-remaining');
    let cost = last != null && Number.isFinite(+last) ? +last : null;
    if (cost == null && usedH != null && state.used != null && Number.isFinite(+usedH - +state.used)) cost = Math.max(0, +usedH - +state.used);
    const all = loadCredits(), day = IDLE.chicagoDay();
    const d = all[day] || (all[day] = { calls: 0, credits: 0, remaining: null, used: null });
    d.calls += 1; d.credits += cost || 0;
    if (remH != null) d.remaining = +remH; if (usedH != null) d.used = +usedH;
    for (const k of Object.keys(all).sort().slice(0, -14)) delete all[k];
    fs.mkdirSync(path.dirname(CREDITS), { recursive: true }); fs.writeFileSync(CREDITS, JSON.stringify(all, null, 2));
  } catch (e) { console.warn('[books] credit log', e.message); }
}
function creditsSummary() {
  const all = loadCredits(), today = IDLE.chicagoDay(), days = Object.keys(all).sort().slice(-7);
  return { today: all[today] || { calls: 0, credits: 0 }, last7: days.reduce((a, k) => a + (+all[k].credits || 0), 0), byDay: Object.fromEntries(days.map(k => [k, all[k]])) };
}
async function get(url) {
  const r = await fetch(url);
  recordCredits(r);
  state.remaining = r.headers.get('x-requests-remaining') ?? state.remaining; state.used = r.headers.get('x-requests-used') ?? state.used;
  if (!r.ok) { const t = await r.text(); throw new Error(`Odds API ${r.status}: ${t.slice(0, 120)}`); }
  return r.json();
}
const norm = s => String(s || '').toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '').replace(/[^a-z]/g, '');

async function events(key) {
  if (state.events && Date.now() - state.eventsAt < 30 * 60e3) return state.events;
  state.events = await get(`${API}/events?apiKey=${key}`); state.eventsAt = Date.now(); return state.events;
}

const STAT2MKT = Object.fromEntries(Object.entries(MARKETS).map(([k, v]) => [v, k]));
// returns { [normName]: { [stat]: { point, pOver, books, sharp } } } or null
// efficient: only the stats asked for, pre-game only, refreshed every oddsRefreshMin (default 60)
async function forGame(homeName, awayName, startISO, stats) {
  const c = config(); if (!c.oddsApiKey) return null;
  if (Date.now() > new Date(startISO).getTime()) return null; // live: skip (lines don't map, saves credits)
  const want = [...new Set((stats || []).map(s => STAT2MKT[s]).filter(Boolean))].sort();
  if (!want.length) return null;
  // Idle mode: spend Odds API credits only for a 'pre' game within 3h of kickoff. Outside that window serve the
  // last lines we already have for this game (no request), or nothing.
  const gkey = norm(homeName) + '|' + norm(awayName);
  if (!IDLE.booksRefreshAllowed(startISO)) { state.skipped++; const id = state.byGame.get(gkey); return (id && state.odds.get(id)?.v) || null; }
  try {
    const evs = await events(c.oddsApiKey);
    const ev = evs.find(e => norm(e.home_team) === norm(homeName) && norm(e.away_team) === norm(awayName)) || evs.find(e => norm(e.home_team) === norm(homeName));
    if (!ev) return null;
    state.byGame.set(gkey, ev.id);
    const hit = state.odds.get(ev.id); const ttl = (c.oddsRefreshMin || 60) * 60e3;
    const missing = hit && Date.now() - hit.t < ttl ? want.filter(m => !hit.mk.includes(m)) : want;
    if (!missing.length) return hit.v;
    const j = await get(`${API}/events/${ev.id}/odds?apiKey=${c.oddsApiKey}&markets=${missing.join(',')}&bookmakers=${BOOKS}&oddsFormat=decimal`);
    const fresh = digest(j); const keep = hit && Date.now() - hit.t < ttl ? hit : { v: {}, mk: [] };
    for (const [n, st] of Object.entries(fresh)) keep.v[n] = { ...(keep.v[n] || {}), ...st };
    const v = keep.v; state.odds.set(ev.id, { t: hit && missing.length < want.length ? hit.t : Date.now(), v, mk: [...new Set([...keep.mk, ...missing])] }); state.lastError = null; return v;
  } catch (e) { state.lastError = e.message; console.warn('[books]', e.message);
    // [guard] only this game's own lines, and only while still fresh (was: the last cached lines of ANY game, any age)
    const id = state.byGame.get(gkey), h = id && state.odds.get(id), ttl = (c.oddsRefreshMin || 60) * 60e3;
    return h && Date.now() - h.t < ttl ? h.v : null; }
}

function digest(j) {
  const acc = {}; // name -> stat -> point -> [{book, pOver}]
  for (const bk of j.bookmakers || []) for (const mk of bk.markets || []) {
    const stat = MARKETS[mk.key]; if (!stat) continue;
    const grp = {};
    for (const o of mk.outcomes || []) { const k = (o.description || '') + '|' + (o.point ?? 0.5); (grp[k] ||= {})[o.name] = o.price; grp[k].name = o.description; grp[k].point = o.point ?? 0.5; }
    for (const g of Object.values(grp)) {
      let pOver = null;
      const over = g.Over ?? g.Yes, under = g.Under ?? g.No;
      if (over && under) pOver = (1 / over) / (1 / over + 1 / under); // remove the margin
      else if (over) pOver = (1 / over) / 1.07;                           // one-sided (e.g. anytime TD): assume ~7% margin
      if (pOver == null || !g.name) continue;
      ((acc[norm(g.name)] ||= {})[stat] ||= {})[g.point] ||= [];
      acc[norm(g.name)][stat][g.point].push({ book: bk.key, pOver });
    }
  }
  const out = {};
  for (const [name, stats] of Object.entries(acc)) for (const [stat, pts] of Object.entries(stats)) {
    // main line = the point most books offer
    const [point, arr] = Object.entries(pts).sort((a, b) => b[1].length - a[1].length)[0];
    const pin = arr.find(x => x.book === 'pinnacle');
    const sorted = arr.map(x => x.pOver).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    (out[name] ||= {})[stat] = { point: +point, pOver: pin ? pin.pOver : med, books: arr.length, sharp: !!pin };
  }
  return out;
}

function status() { const c = config(); return { tradingEnabled: !!c.tradingEnabled, maxOrderUsd: +c.maxOrderUsd || 25, pmConnected: !!(c.pmKeyId && c.pmSecret), pmKeyTail: (c.pmKeyId || '').slice(-4), enabled: !!c.oddsApiKey, remaining: state.remaining, used: state.used, error: state.lastError, refreshMin: c.oddsRefreshMin, ntfyTopic: c.ntfyTopic, credits: creditsSummary(), skippedOutsideWindow: state.skipped }; }
module.exports = { forGame, status, config, saveConfig, norm, creditsSummary, _state: state };
