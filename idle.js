'use strict';
// idle.js: idle-mode schedule helpers (pure functions, no I/O, no network).
// Used by server.js (poll speed), books.js (Odds API refresh gate) and autobet.js (sleep plan).
// "Active" (NFL) = any game live, or a 'pre' game within 3h of kickoff.
// NBA is not on that clock: the loop goes active only when an NBA game is live AND an open
// position exists in that game (any owner). That is for exits only — this file never places buys.
// Nothing here touches limits, rules, or betting.

const PRE_WINDOW_MS = 3 * 60 * 60 * 1000;   // same 3h pre-game window autobet uses for buys
const STALE_PRE_MS = 12 * 60 * 60 * 1000;   // a 'pre' game whose kickoff passed >12h ago (postponed / stale feed) does not keep us awake
const ACTIVE_GRACE_MS = 30 * 60 * 1000;     // stay active 30 min after the last active moment (final cancels, fill alerts, grading)
const IDLE_RECHECK_MS = 30 * 60 * 1000;     // idle: re-read /api/games at most every 30 min (schedule changes)
const MIN_IDLE_SLEEP_MS = 60 * 1000;
const FAST_POLL_MS = 20 * 1000;             // server recorder: unchanged game-day speed
const SLOW_POLL_MS = 15 * 60 * 1000;        // server recorder: no game live / in pre window

function kickoff(g) {
  const t = new Date(g && g.date).getTime();
  return Number.isFinite(t) ? t : null;
}

// true when this game should keep everything at game-day speed
function gameActive(g, now = Date.now()) {
  if (!g) return false;
  if (g.state === 'in') return true;
  if (g.state === 'pre') {
    const k = kickoff(g);
    if (k == null) return false;
    const dt = k - now;
    return dt <= PRE_WINDOW_MS && dt > -STALE_PRE_MS; // includes "kickoff passed, ESPN not flipped to 'in' yet"
  }
  return false;
}

// earliest future (kickoff - 3h) among 'pre' games, or null
function nextWindow(games, now = Date.now()) {
  let best = null, game = null;
  for (const g of games || []) {
    if (!g || g.state !== 'pre') continue;
    const k = kickoff(g); if (k == null) continue;
    const w = k - PRE_WINDOW_MS;
    if (w > now && (best == null || w < best)) { best = w; game = g; }
  }
  return best == null ? null : { at: best, kickoff: best + PRE_WINDOW_MS, game };
}

function slateState(games, now = Date.now()) {
  const list = games || [];
  const live = list.filter((g) => g && g.state === 'in');
  const pre = list.filter((g) => g && g.state === 'pre' && gameActive(g, now));
  return { active: live.length > 0 || pre.length > 0, live: live.length, preWindow: pre.length, next: nextWindow(list, now) };
}

// autobet: should this tick run a full pass, or sleep?
// opts: lastActiveAt (ms), pendingOrders (Gary orders still resting that autobet may need to cancel/alert on),
//       recapWakeMs (ms until the 11:45 PM CT recap check is due today, or null)
function autobetPlan(games, now = Date.now(), opts = {}) {
  const s = slateState(games, now);
  if (s.live) return { mode: 'active', reason: `${s.live} game(s) live`, next: s.next };
  if (s.preWindow) return { mode: 'active', reason: `${s.preWindow} game(s) within 3h of kickoff`, next: s.next };
  if ((opts.pendingOrders || 0) > 0) return { mode: 'active', reason: `${opts.pendingOrders} resting Gary order(s)`, next: s.next };
  if (opts.lastActiveAt && now - opts.lastActiveAt < ACTIVE_GRACE_MS) return { mode: 'active', reason: 'grace after last game activity', next: s.next };
  if (opts.nbaWake) return { mode: 'active', reason: opts.nbaWakeReason || 'NBA game(s) live with open position(s)', next: s.next };
  let sleepMs = IDLE_RECHECK_MS;
  if (s.next) sleepMs = Math.min(sleepMs, s.next.at - now);
  if (opts.recapWakeMs != null && opts.recapWakeMs > 0) sleepMs = Math.min(sleepMs, opts.recapWakeMs);
  if (opts.nbaNextKickoff != null && opts.nbaNextKickoff > now) sleepMs = Math.min(sleepMs, opts.nbaNextKickoff - now);
  sleepMs = Math.max(MIN_IDLE_SLEEP_MS, sleepMs);
  return { mode: 'idle', reason: s.next ? 'no game live or within 3h' : 'no upcoming game on the slate', next: s.next, sleepMs };
}

// server recorder: how long to wait before the next ESPN/Polymarket slate poll
// Fast (20s) when a game is live OR within the 3h pre window (pre-game picks, odds history and frozen-player cancels need it).
// Also fast when opts.nbaWake (a live NBA game has an open position) so reconcileExits can keep up with autobet exits.
function pollPlan(games, now = Date.now(), opts = {}) {
  const s = slateState(games, now);
  if (s.active) return { fast: true, sleepMs: FAST_POLL_MS, reason: s.live ? 'live' : 'pre-window' };
  if (opts.lastActiveAt && now - opts.lastActiveAt < ACTIVE_GRACE_MS) return { fast: true, sleepMs: FAST_POLL_MS, reason: 'grace' };
  if (opts.nbaWake) return { fast: true, sleepMs: FAST_POLL_MS, reason: 'nba-live-position' };
  let sleepMs = SLOW_POLL_MS;
  if (s.next) sleepMs = Math.min(sleepMs, s.next.at - now);
  if (opts.nbaNextKickoff != null && opts.nbaNextKickoff > now) sleepMs = Math.min(sleepMs, opts.nbaNextKickoff - now);
  return { fast: false, sleepMs: Math.max(FAST_POLL_MS, sleepMs), reason: 'idle' };
}

// gid on a position, or from an optional slug→gid / slug→{gid} map (marketIndex).
function positionGid(pos, slugToGid) {
  if (!pos) return '';
  if (pos.gid != null && String(pos.gid)) return String(pos.gid);
  if (slugToGid && pos.slug && slugToGid[pos.slug] != null) {
    const v = slugToGid[pos.slug];
    return String(v && typeof v === 'object' && v.gid != null ? v.gid : v);
  }
  return '';
}

function isOpenPosition(p) {
  return !!(p && p.qty > 0 && !p.expired);
}

// Active for exits when an NBA game is live AND an open position exists in that game (any owner).
// NBA pre-window does not count as active. If a pre game has a held position, nextHeldKickoff is
// that tip-off so the idle loop can recheck then (mode stays idle until the game is actually live).
// opts.positionsKnown === false and at least one NBA game is live: fail-open (wake) so unread
// positions cannot stall exits. slugToGid is optional (marketIndex or a gid map).
function nbaExitWake(nbaGames, positions, now = Date.now(), opts = {}) {
  const list = nbaGames || [];
  const live = list.filter((g) => g && g.state === 'in');
  const held = new Set();
  for (const p of positions || []) {
    if (!isOpenPosition(p)) continue;
    const gid = positionGid(p, opts.slugToGid);
    if (gid) held.add(gid);
  }
  const heldLive = live.filter((g) => held.has(String(g.id)));
  let nextHeldKickoff = null, nextHeldGame = null;
  for (const g of list) {
    if (!g || g.state !== 'pre') continue;
    if (!held.has(String(g.id))) continue;
    const k = kickoff(g);
    if (k == null || k <= now) continue;
    if (nextHeldKickoff == null || k < nextHeldKickoff) { nextHeldKickoff = k; nextHeldGame = g; }
  }
  if (opts.positionsKnown === false && live.length) {
    return { active: true, reason: `${live.length} NBA game(s) live; positions unread, staying active for exits`, live: live.length, heldLive: 0, nextHeldKickoff, nextHeldGame };
  }
  if (heldLive.length) {
    return { active: true, reason: `${heldLive.length} NBA game(s) live with open position(s)`, live: live.length, heldLive: heldLive.length, nextHeldKickoff, nextHeldGame };
  }
  return { active: false, reason: null, live: live.length, heldLive: 0, nextHeldKickoff, nextHeldGame };
}

// books: may we spend Odds API credits for this game right now? Only 'pre' and within 3h of kickoff.
function booksRefreshAllowed(startISO, now = Date.now()) {
  const k = new Date(startISO).getTime();
  if (!Number.isFinite(k)) return false;
  const dt = k - now;
  return dt > 0 && dt <= PRE_WINDOW_MS;
}

function chicagoDay(t = Date.now()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(t))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
}

// any game on the slate kicking off on this Chicago calendar day (or live now)
function gamesOnDay(games, day, now = Date.now()) {
  return (games || []).some((g) => g && (g.state === 'in' || (kickoff(g) != null && chicagoDay(kickoff(g)) === day)));
}

function fmtCT(t) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(t)) + ' CT';
}

module.exports = {
  PRE_WINDOW_MS, STALE_PRE_MS, ACTIVE_GRACE_MS, IDLE_RECHECK_MS, MIN_IDLE_SLEEP_MS, FAST_POLL_MS, SLOW_POLL_MS,
  kickoff, gameActive, nextWindow, slateState, autobetPlan, pollPlan, booksRefreshAllowed, chicagoDay, gamesOnDay, fmtCT,
  positionGid, isOpenPosition, nbaExitWake,
};
