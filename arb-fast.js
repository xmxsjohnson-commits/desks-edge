'use strict';
// arb-fast.js — Artie's fast lane (phase 1).
// The slow discovery scan in arb-bot.js finds and matches Kalshi <-> Polymarket pairs (about 130s a pass).
// This module re-quotes only the ~50 matched pairs closest to locking every few seconds and hands a lock straight to
// arb-bot's existing execution path (alertLocks -> autoTrade -> paperTrade / liveTrade). It never places an order itself.
// Paper-only by default: while config arb.fastPaperOnly is not false, a fast-lane lock can only ever be paper-traded.
// Caps, the 2x Polymarket depth check, the breaker and the 5-contract / $0.10 minimums all stay in arb-live/arb-exec, untouched.
const fs = require('fs');

// ---------- per-exchange token-bucket limiter (burst 1: evenly spaced slots, so no 1s window can exceed the rate) ----------
const HARD_CAP_RPS = 19; // both exchanges: never 20 req/s or more, whatever the config says
const clampRate = r => Math.min(HARD_CAP_RPS, Math.max(0.5, Number.isFinite(+r) && +r > 0 ? +r : 10));
function makeLimiter({ rate = 10, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let gap = 1000 / clampRate(rate), next = 0, pausedUntil = 0;
  const log = []; let n429 = 0;
  return {
    get n429() { return n429; }, hit429() { n429++; }, // read-only counter of 429 responses seen on this limiter (status only; changes no pacing)
    get rate() { return 1000 / gap; },
    setRate(r) { gap = 1000 / clampRate(r); },
    async take() { // reserve the next slot synchronously, then wait for it: safe under any amount of concurrency
      const t = now(), slot = Math.max(t, next, pausedUntil); next = slot + gap;
      if (slot > t) await sleep(slot - t);
      log.push(slot); if (log.length > 1000) log.splice(0, log.length - 1000);
      return slot;
    },
    pausedMs() { return Math.max(0, pausedUntil - now()); },
    backoff(ms) { pausedUntil = Math.max(pausedUntil, now() + ms); }, // a 429 pauses every caller on this exchange
    log,
  };
}
const maxPerWindow = (times, win = 1000) => { const t = [...times].sort((a, b) => a - b); let best = 0, j = 0; for (let i = 0; i < t.length; i++) { while (t[i] - t[j] >= win) j++; best = Math.max(best, i - j + 1); } return best; };

// ---------- two lanes, two budgets ----------
// The slow scan and liveTrade's ladder reads share the 'live' limiters. The fast lane has its OWN pair, so a fast-lane 429 pauses only the fast lane.
// Combined request rate per exchange (live + fast) is held at or under COMBINED_CAP (< 20/s): the live lane is never reduced below its own setting
// (max 17), the fast lane gets what is left. Fast lane defaults: Polymarket 5/s (max 6), Kalshi 2/s (max 3).
const COMBINED_CAP = 18, FAST_P_MAX = 6, FAST_K_MAX = 3;
function laneRates(C = {}) {
  const live = { k: Math.min(COMBINED_CAP - 1, clampRate(C.kalshiRps ?? 5)), p: Math.min(COMBINED_CAP - 1, clampRate(C.pmRps ?? 10)) };
  const f = (v, d, max, liveRate) => Math.max(0.5, Math.min(max, COMBINED_CAP - liveRate, clampRate(v ?? d)));
  return { live, fast: { k: f(C.fastKalshiRps, 2, FAST_K_MAX, live.k), p: f(C.fastPmRps, 5, FAST_P_MAX, live.p) } };
}
// rate-limited public GET with the old 429 backoff (2.5s, 3 tries), now per exchange
function makeGet({ fetchFn = (...a) => fetch(...a), bases, limiters, backoffMs = 2500, timeoutMs = 15000, defaultTries = 3 }) {
  return async function get(which, p, tries = defaultTries) {
    const lim = limiters[which]; await lim.take();
    const r = await fetchFn(bases[which] + p, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 404) return null;
    if (r.status === 429) { if (lim.hit429) lim.hit429(); lim.backoff(backoffMs); if (tries > 1) return get(which, p, tries - 1); } // the pause lands on THIS getter's limiters only
    if (!r.ok) throw new Error(`${which === 'k' ? 'Kalshi' : 'Polymarket'} ${r.status} ${p.split('?')[0]}`);
    return r.json();
  };
}

// ---------- slug cache on disk (data/arb-slugs.json, gitignored) ----------
const SLUG_TTL = 48 * 3600e3, NULL_TTL = 6 * 3600e3, PAIR_TTL = 6 * 3600e3;
function saveSlugCache(file, { slugCache, slugEvents, fallback }, now = Date.now()) {
  const slugs = [...slugCache].filter(([, v]) => v && now - v.t < (v.slug ? SLUG_TTL : NULL_TTL));
  const pairs = [...slugEvents].map(([s, m]) => [s, [...m].filter(([, t]) => now - t < PAIR_TTL)]).filter(([, m]) => m.length);
  const live = new Set(slugs.map(([, v]) => v.slug).filter(Boolean));
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ v: 1, saved: now, slugs, pairs, fallback: [...fallback].filter(s => live.has(s)) })); fs.renameSync(tmp, file);
  return slugs.length;
}
function loadSlugCache(file, { slugCache, slugEvents, fallback }, now = Date.now()) {
  let j; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }
  let n = 0;
  for (const [ev, v] of j.slugs || []) if (v && now - v.t < (v.slug ? SLUG_TTL : NULL_TTL) && !slugCache.has(ev)) { slugCache.set(ev, v); n++; }
  for (const [s, list] of j.pairs || []) { const m = slugEvents.get(s) || new Map(); for (const [ev, t] of list) if (now - t < PAIR_TTL) m.set(ev, t); if (m.size) slugEvents.set(s, m); }
  for (const s of j.fallback || []) fallback.add(s);
  return n;
}

// ---------- the tight list: matched game/prop pairs closest to locking ----------
function tightList(rows, n = 50, now = Date.now()) {
  return (rows || []).filter(r => r && r.kind !== 'future' && r.k?.ticker && r.pm?.slug && r.best && !(r.start && Date.parse(r.start) < now - 4 * 3600e3))
    .sort((a, b) => b.best.profit - a.best.profit).slice(0, Math.max(1, Math.min(200, +n || 50)));
}
const chunks = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

// One re-quote of the tight list. Kalshi: batched GET /markets?tickers=a,b,c (falls back to per-ticker in parallel).
// Polymarket: batched GET /v1/markets?slug=a&slug=b (same bestBid/bestAsk fields the slow scan reads); any slug it misses
// is read in parallel from /v1/markets/{slug}/bbo. Every quote is stamped with the time its response arrived.
// Fallback single-market reads (Kalshi per ticker, Polymarket /bbo) are capped per cycle (fallbackMax, default 5 per exchange, config arb.fastFallbackMax),
// go in ranked order, and use tries=1 (no retries). A Polymarket market whose batch ask is null is skipped: with no ask it cannot be a lock.
async function requote(list, { get, kQuote, pmQuote, compare, now = Date.now, kBatch = 50, pBatch = 20, fallbackMax = 5 }) {
  const t0 = now(), kMk = new Map(), pMk = new Map(), stats = { kReqs: 0, pReqs: 0, kFallbacks: 0, pFallbacks: 0, noAskSkipped: 0, errors: [] };
  const fbMax = Math.max(0, Number.isFinite(+fallbackMax) ? +fallbackMax : 5);
  const tickers = [...new Set(list.map(r => r.k.ticker))], slugs = [...new Set(list.map(r => r.pm.slug))];
  const kSide = Promise.all(chunks(tickers, kBatch).map(async c => {
    stats.kReqs++; let r = null, hit429 = false; try { r = await get('k', `/markets?tickers=${c.map(encodeURIComponent).join(',')}&limit=${c.length}`); } catch (e) { stats.errors.push(e.message); hit429 = /\b429\b/.test(e.message); }
    const at = now(); for (const m of r?.markets || []) kMk.set(m.ticker, { m, at });
    await Promise.all(c.filter(t => !hit429 && !kMk.has(t) && stats.kFallbacks < fbMax && ++stats.kFallbacks).map(async t => { stats.kReqs++; try { const x = await get('k', '/markets/' + encodeURIComponent(t), 1); if (x?.market) kMk.set(t, { m: x.market, at: now() }); } catch (e) { stats.errors.push(e.message); } }));
  }));
  const pSide = Promise.all(chunks(slugs, pBatch).map(async c => {
    stats.pReqs++; let r = null, hit429 = false; try { r = await get('p', '/v1/markets?' + c.map(s => 'slug=' + encodeURIComponent(s)).join('&') + `&limit=${c.length}`); } catch (e) { stats.errors.push(e.message); hit429 = /\b429\b/.test(e.message); }
    const at = now(), seen = new Map(); for (const m of r?.markets || []) if (c.includes(m.slug)) { seen.set(m.slug, m); if (m.bestBidQuote != null && m.bestAskQuote != null) pMk.set(m.slug, { m, at }); }
    // the listing leaves some bids null that /bbo has: those (and markets the batch did not return) go to /bbo. Ask null in the batch = skip, no call.
    const need = c.filter(s => { if (hit429 || pMk.has(s)) return false; const m = seen.get(s); if (m && m.bestAskQuote == null) { stats.noAskSkipped++; return false; } return true; });
    await Promise.all(need.filter(() => stats.pFallbacks < fbMax && ++stats.pFallbacks).map(async s => { stats.pReqs++; try { const x = await get('p', `/v1/markets/${encodeURIComponent(s)}/bbo`, 1); const d = x?.marketData;
      if (d) pMk.set(s, { m: { slug: s, bestBidQuote: d.bestBid, bestAskQuote: d.bestAsk, closed: !!d.state && d.state !== 'MARKET_STATE_OPEN' }, at: now() }); } catch (e) { stats.errors.push(e.message); } }));
  }));
  await Promise.all([kSide, pSide]);
  const rows = [];
  for (const row of list) {
    const k = kMk.get(row.k.ticker), p = pMk.get(row.pm.slug);
    if (!k || !p || k.m.status && k.m.status !== 'active' || p.m.closed || p.m.active === false) continue;
    const kq = { ...kQuote(k.m), rules: row.kRules || '' };
    const pq = pmQuote({ ...p.m, description: p.m.description || row.pmRules || '' }, !!row.pm.invert);
    const r = compare(row.key, row.label, kq, pq, { game: row.game, league: row.league, kind: row.kind, note: row.note || '', start: row.start || null });
    if (!r) continue;
    rows.push(Object.assign(r, { fast: true, kAt: k.at, pAt: p.at, quotedAt: Math.min(k.at, p.at), receivedAt: Math.max(k.at, p.at) }));
  }
  stats.ms = now() - t0;
  return { rows, stats };
}

// per-market cooldown after a fast fire: arb.fastCooldownSec, default 25s, clamped to 20-30s
const cooldownMs = C => Math.min(30, Math.max(20, Number.isFinite(+C.fastCooldownSec) && +C.fastCooldownSec > 0 ? +C.fastCooldownSec : 25)) * 1000;
// One fast-lane cycle. deps: pairs() -> matched rows from the last slow pass; fire(locks, opts) -> arb-bot's alertLocks;
// breaker() -> reason string or null; halted() -> truthy when Artie is halted; cfg = arb config.
async function fastCycle(deps) {
  const { cfg: C = {}, now = Date.now } = deps, t0 = now();
  const list = tightList(deps.pairs(), C.fastPairs ?? 50, t0);
  // the fast lane is in its own 429 backoff: sit this cycle out rather than queue behind the pause (live lane is unaffected either way)
  if (deps.paused && list.length && (deps.paused('k') > 0 || deps.paused('p') > 0)) return { t: t0, ms: 0, list: list.length, quoted: 0, locks: 0, fired: [], rejected: [], cooling: 0, paused: true, rows: [], stats: null };
  if (!list.length) return { t: t0, ms: 0, list: 0, quoted: 0, locks: 0, fired: [], rejected: [], rows: [], stats: null };
  const { rows, stats } = await requote(list, deps);
  const minLock = (+C.minLockCents || 2) / 100, maxAge = Math.max(250, +C.fastMaxQuoteMs || 1500);
  const locks = rows.filter(r => r.best.profit >= minLock).sort((a, b) => b.best.profit - a.best.profit);
  const fired = [], rejected = [], ok = []; let cooling = 0;
  if (locks.length) {
    const stop = deps.halted && deps.halted() ? 'halted' : deps.breaker ? deps.breaker() : null;
    for (const r of locks) {
      const age = now() - r.quotedAt, cd = cooldownMs(C), mk = r.pm.slug;
      if (!stop && deps.cooldown && now() - (deps.cooldown.get(mk) || 0) < cd) { cooling++; continue; } // fired recently (filled, skipped or missed): not again every 4s
      if (stop) rejected.push({ key: r.key, label: r.label, why: String(stop) });
      else if (age > maxAge) rejected.push({ key: r.key, label: r.label, why: `stale quote: ${age}ms old (max ${maxAge}ms)` });
      else ok.push(r);
    }
    if (ok.length) {
      const firedAt = now();
      if (deps.cooldown) { for (const r of ok) deps.cooldown.set(r.pm.slug, firedAt); for (const [k, t] of deps.cooldown) if (firedAt - t > 3600e3) deps.cooldown.delete(k); }
      for (const r of ok) { r.firedAt = firedAt; r.lockToFireMs = firedAt - r.receivedAt; fired.push({ key: r.key, label: r.label, cents: +(r.best.profit * 100).toFixed(1), lockToFireMs: r.lockToFireMs }); }
      await deps.fire(ok, { fast: true, paperOnly: C.fastPaperOnly !== false });
    }
  }
  return { t: t0, ms: now() - t0, list: list.length, quoted: rows.length, locks: locks.length, fired, rejected, cooling, rows, stats };
}

// fast mode decision used by arb-bot autoTrade: a fast-lane lock is paper unless BOTH the caller and config say otherwise
function fastMode(mode, opts, arbConfig) {
  if (!opts || !opts.fast || mode !== 'live') return mode;
  return opts.paperOnly === false && arbConfig && arbConfig.fastPaperOnly === false ? 'live' : 'paper';
}

module.exports = { laneRates, COMBINED_CAP, cooldownMs, HARD_CAP_RPS, clampRate, makeLimiter, maxPerWindow, makeGet, saveSlugCache, loadSlugCache, tightList, requote, fastCycle, fastMode };
