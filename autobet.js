'use strict';
// Standalone autobet loop for the NFL Edge Board.
// Does not change server limits or order safety. Never logs secrets.
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = process.env.AUTOBET_ROOT || '/workspace/nfl-live'; // env override for sandboxed tests only; prod never sets it
const CODE = path.join(ROOT, 'nfl-live');
const LOG = path.join(ROOT, 'autobet.log');
const LEDGER_PATH = path.join(ROOT, 'autobet-ledger.json');
const OWNER = require(path.join(CODE, 'owner'));
const IDLE = require(path.join(CODE, 'idle'));
const BASE = 'http://127.0.0.1:8787';
const INTERVAL_MS = 1 * 60 * 1000;
const PRE_WINDOW_MS = 3 * 60 * 60 * 1000;
const LIVE_CANCEL_MS = 10 * 60 * 1000;
const EXIT_CANCEL_MS = 10 * 60 * 1000;
const FEE_THETA = 0.095; // Θ=0.095; fee per contract = Θ·p·(1−p). Same rate as model.js (no 70% rebate).
const ASK_COOLDOWN_MS = 30 * 60 * 1000;
const ASK_ALERT_PATH = path.join(ROOT, 'exits-ask-alerts.json');
// Fast fill v2 (Solomon "buy faster", approved with changes 2026-11-22): eligible buys price at up to ask+2c (EV>0 at
// the limit, inside the band, <= $1); requireBookAgree is pre-game only; 20s light /api/top check between 1-min passes.
const STRONG_TAKE_SCORE = 85; // score >= this: ask-ladder pricing or skip. Below: bid+1c (unreachable while minScore >= 85).
const ASK_LADDER = [0.02, 0.01, 0]; // try ask+2c, then ask+1c, then the ask; first step with EV after fee > 0 wins
const LIGHT_MS = 20 * 1000; // light check cadence: GET /api/top only (no account reads, no Odds API calls of its own)
const FLAGS_PATH = path.join(ROOT, 'autobet-flags.json'); // first time each play (day|slug|side) was seen eligible
const MAX_ORDER_USD = 1;
const MIN_SCORE = 85;
const LIVE_MIN_DEFAULT = 90;
// Price band now comes from the server (PR #1: /api/limits minPrice/maxPrice, enforced in orderGate for
// pre-game and live, out-of-band allowed only when the sportsbooks agree). Manual 20-80c skip removed 2026-11-22.
const DRY_ONCE = process.argv.includes('--dry-once');
let BAND = { min: 0.20, max: 0.80 };
// PR #2: requireBookAgree defaults ON (same as account.limits). Refreshed from /api/limits each pass.
let REQUIRE_BOOK_AGREE = true;
let NO_BUYS_ON = false; // mirrors /api/limits noBuysEnabled each pass (server/account.js also enforce it)
const RECAP_SENT_PATH = path.join(ROOT, 'recap-last-sent.txt');
const HALT_PATH = path.join(ROOT, 'autobet-halt.json');
const RESTART_LOG = path.join(ROOT, 'supervise-restarts.log');
const STAT_LABEL = {
  passYds: 'pass yds', rushYds: 'rush yds', recYds: 'rec yds', rec: 'rec',
  td: 'TD', passTD: 'pass TD', cmp: 'cmp', att: 'att', car: 'car', int: 'INT',
};
const HEADERS = { 'X-Edge-Board': '1', 'Content-Type': 'application/json', Accept: 'application/json' };

function chicagoNow() {
  return new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', hour12: false });
}
function dayKey(t) {
  return new Date(t || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}
function ts() {
  return new Date().toLocaleString('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
  }).replace(',', '');
}
function log(msg) {
  const line = `${ts()} ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  // Supervisor already redirects stdout to the same log; avoid duplicate lines.
}

// [auditfix B3] Atomic JSON write: tmp file + fsync + rename, so a crash mid-write can never leave a truncated file.
function atomicWriteJSON(file, obj, space) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(obj, null, space)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
// [auditfix B3] Fail closed: a missing ledger is a fresh start, but a ledger that exists and won't parse is CORRUPT.
// Then buys are blocked (pass() checks L.corrupt) and saveLedger refuses to overwrite the file. Cancels and exits keep running.
let LEDGER_CORRUPT_LOGGED = 0;
function loadLedger() {
  let text;
  try { text = fs.readFileSync(LEDGER_PATH, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { noOrdersEnabled: false, orders: [] };
    return corruptLedger(`read failed: ${e.message}`);
  }
  try {
    const j = JSON.parse(text);
    if (j && Array.isArray(j.orders)) return j;
    return corruptLedger('no orders array');
  } catch (e) {
    return corruptLedger(`parse failed: ${e.message}`);
  }
}
function corruptLedger(why) {
  const msg = `LEDGER CORRUPT ${LEDGER_PATH} (${why}): NEW BUYS BLOCKED until it is repaired; cancels and exits still run.`;
  if (Date.now() - LEDGER_CORRUPT_LOGGED > 60 * 1000) { LEDGER_CORRUPT_LOGGED = Date.now(); log(msg); }
  return { noOrdersEnabled: false, orders: [], refusals: [], errors: [], corrupt: true, corruptReason: why };
}
function saveLedger(L) {
  if (L && L.corrupt) { log(`LEDGER save skipped: ${LEDGER_PATH} is corrupt; not overwriting it.`); return; }
  atomicWriteJSON(LEDGER_PATH, L, 2);
}
function ensureNoBuysOff(L) {
  if (L.noOrdersEnabled !== false) {
    L.noOrdersEnabled = false;
    saveLedger(L);
    log('NO buys hard OFF (noEnabled=false)');
  }
  if (!Array.isArray(L.refusals)) L.refusals = [];
  if (!Array.isArray(L.errors)) L.errors = [];
  backfillRefusalsFromLog(L);
}
function readHalt() {
  try {
    const j = JSON.parse(fs.readFileSync(HALT_PATH, 'utf8'));
    if (j && j.halted) return j;
  } catch {}
  return null;
}
function isBuyHalted() { return !!readHalt(); }
async function triggerHalt(reason) {
  const prev = readHalt();
  if (prev && prev.halted) {
    log(`HALT already on: ${prev.reason}`);
    return prev;
  }
  const rec = { halted: true, t: Date.now(), day: dayKey(), reason: String(reason || 'unspecified') };
  fs.writeFileSync(HALT_PATH, JSON.stringify(rec, null, 2));
  log(`TEST PHASE HALT: buying stopped. ${rec.reason}`);
  const topic = ntfyTopic();
  if (topic) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        body: `TEST PHASE ALARM: autobet buying is STOPPED.\n${rec.reason}\nThe board is still running; exits and recaps continue. I will not resume buys until you say so.`,
        headers: { Title: 'STOPPED - Gary buying paused', Tags: 'rotating_light', Priority: '5' },
      });
    } catch (e) { log(`HALT ntfy failed: ${e.message}`); }
  }
  return rec;
}
function countSupervisorRestarts(windowMs) {
  let lines = [];
  try { lines = fs.readFileSync(RESTART_LOG, 'utf8').split('\n').filter(Boolean); } catch { return 0; }
  const since = Date.now() - windowMs;
  let n = 0;
  for (const line of lines) {
    const m = line.match(/^(\S+)\s/);
    if (!m) continue;
    const t = Date.parse(m[1]);
    if (Number.isFinite(t) && t >= since) n += 1;
  }
  return n;
}
function recordRefusal(L, rec) {
  L.refusals = L.refusals || [];
  L.refusals.push({ t: Date.now(), day: dayKey(), ...rec });
  saveLedger(L);
}
function recordError(L, msg, extra) {
  L.errors = L.errors || [];
  L.errors.push({ t: Date.now(), day: dayKey(), msg: String(msg || ''), ...extra });
  saveLedger(L);
}
function backfillRefusalsFromLog(L) {
  L.refusals = L.refusals || [];
  let text = '';
  try { text = fs.readFileSync(LOG, 'utf8'); } catch { return; }
  const today = dayKey();
  const re = /^(.*CST) (PREVIEW refused|PLACE refused|EXIT PREVIEW refused|EXIT PLACE refused|CAP hit during place:) (.+)$/;
  let added = 0;
  for (const line of text.split('\n')) {
    const m = line.match(re);
    if (!m) continue;
    const when = Date.parse(m[1].replace(' CST', ' GMT-0600'));
    if (Number.isFinite(when) && dayKey(when) !== today) continue;
    const stage = m[2].startsWith('CAP') ? 'preview' : m[2].toLowerCase().includes('exit preview') ? 'exit-preview' : m[2].toLowerCase().includes('exit place') ? 'exit-place' : m[2].startsWith('PLACE') ? 'place' : 'preview';
    const reason = m[3];
    const key = `${stage}|${reason}`;
    if (L.refusals.some(r => (r.day === today) && `${r.stage}|${r.reason}` === key)) continue;
    L.refusals.push({ t: Number.isFinite(when) ? when : Date.now(), day: today, stage, reason, source: 'log-backfill' });
    added += 1;
  }
  if (added) saveLedger(L);
}
// Autobet buy floor: read autobet.minScore from config (not limits.minScore / liveMinScore).
// No default fill-in: missing or non-numeric means no buys (Solomon 3c).
function readAutobetMinScore() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(CODE, 'config.json'), 'utf8'));
    const v = c && c.autobet ? c.autobet.minScore : undefined;
    if (v == null || v === '' || !Number.isFinite(+v)) {
      return { ok: false, min: null, reason: 'autobet.minScore missing or not a number' };
    }
    return { ok: true, min: +v };
  } catch {
    return { ok: false, min: null, reason: 'autobet.minScore missing or not a number' };
  }
}
// [auditfix2 B6] Autobet-only switches (config.autobet.liveEnabled / config.autobet.buysEnabled), independent of
// top-level liveEnabled (Amos's manual live bets). FAIL CLOSED: only an explicit true allows buys. An unreadable or
// unparseable config.json, a missing autobet block, or a missing/non-boolean key all mean "no buys" (the server's
// orderGate enforces the same rule for X-Edge-Bot: gary, so a stale build here still cannot buy).
// Live exits (free-roll / trail / cuts), cancels and NBA exit management are not gated here.
function readAutobetSwitch(key) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(CODE, 'config.json'), 'utf8'));
    return !!(c && c.autobet && c.autobet[key] === true);
  } catch {
    return false;
  }
}
function readAutobetLiveEnabled() { return readAutobetSwitch('liveEnabled'); }
function readAutobetBuysEnabled() { return readAutobetSwitch('buysEnabled'); }

// Buy score gate (pre-game and live, NFL and NBA). Exported for tests.
function scoreGate(score, minScore) {
  if (minScore == null || minScore === '' || !Number.isFinite(+minScore)) {
    return { allow: false, reason: 'autobet.minScore missing or not a number' };
  }
  const min = +minScore;
  if (score == null || !Number.isFinite(+score) || +score < min) {
    return { allow: false, reason: `SKIP score ${score} below min ${min}` };
  }
  return { allow: true };
}
// Autobet is Polymarket-only. Kalshi (and any other non-Polymarket) plays on Top plays must never be bought.
function allowAutobetMarket(play) {
  const m = play && play.market != null ? String(play.market).trim().toLowerCase() : '';
  if (!m || m === 'polymarket') return { allow: true };
  return { allow: false, reason: `SKIP market ${play.market} (Polymarket only)` };
}
function rulesCheck(play, rec, limits) {
  const reasons = [];
  const price = +rec.price;
  const cost = +rec.cost;
  const score = rec.score != null ? +rec.score : (play && play.score);
  const live = rec.kind === 'live';
  const minP = limits && limits.minPrice != null ? +limits.minPrice : BAND.min;
  const maxP = limits && limits.maxPrice != null ? +limits.maxPrice : BAND.max;
  const maxOrder = limits && limits.maxOrderUsd != null ? +limits.maxOrderUsd : MAX_ORDER_USD;
  const abMin = readAutobetMinScore();
  const liveOn = !!(limits && limits.liveEnabled) && readAutobetLiveEnabled(); // [auditfix B4] null-safe
  if (live && !liveOn) reasons.push('live betting is off');
  if (!readAutobetBuysEnabled()) reasons.push('autobet.buysEnabled is false');
  if ((rec.side === 'no' || rec.intent === 'ORDER_INTENT_BUY_SHORT') && !NO_BUYS_ON) {
    reasons.push('NO buy while noBuysEnabled is off');
  }
  if (rec.intent === 'ORDER_INTENT_SELL_SHORT' || rec.intent === 'ORDER_INTENT_SELL_LONG') reasons.push('buy record carries a sell intent');
  // [auditfix B5] every Gary buy must sit inside the band: no sportsbook-agree exception.
  if (!(price >= minP - 1e-9 && price <= maxP + 1e-9)) {
    reasons.push(`price ${price} outside ${minP}-${maxP} band`);
  }
  const requireBooks = !(limits && limits.requireBookAgree === false) && !live; // v2: pre-game only
  if (requireBooks && !(play && play.bookAgree === true)) {
    reasons.push('no sportsbook confirmation (requireBookAgree)');
  }
  if (cost - maxOrder > 1e-9) reasons.push(`cost $${cost} exceeds maxOrder $${maxOrder}`);
  if (!abMin.ok) reasons.push(abMin.reason);
  else if (score != null && Number.isFinite(score) && score < abMin.min) reasons.push(`score ${score} below min ${abMin.min}`);
  return reasons;
}

function ntfyTopic() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(CODE, 'config.json'), 'utf8'));
    const t = String(c.ntfyTopic || '').trim();
    return t || null;
  } catch {
    return null;
  }
}

async function api(pathname, { method = 'GET', body } = {}) {
  const headers = method === 'POST' ? { ...HEADERS, 'X-Edge-Bot': 'gary' } : HEADERS;
  const r = await fetch(BASE + pathname, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!r.ok) {
    const err = (j && j.error) || text.slice(0, 240);
    const e = new Error(`${method} ${pathname} ${r.status}: ${err}`);
    e.status = r.status;
    e.body = j;
    throw e;
  }
  return j;
}

// Master pause: each pass GET the Mac /api/pause over the Tailscale userspace
// HTTP proxy (127.0.0.1:1056). Direct fetch does not reach the tailnet from
// this box (no TUN). A 3s timeout so a Mac outage never hangs a pass.
// If paused=true: skip new buys only. Exits, cancels, and logging still run.
// If the Mac does not answer (timeout, error, non-200, invalid JSON): log and continue.
const MASTER_PAUSE_URL = 'http://fears-mac-mini.tail365470.ts.net/api/pause';
const TS_HTTP_PROXY = { host: '127.0.0.1', port: 1056 };
const MASTER_PAUSE_TIMEOUT_MS = 3000;

// Userspace HTTP proxy 502s on *.ts.net when the OS resolver maps it to 198.18.0.1.
// A trailing-dot FQDN lets tailscaled MagicDNS reach the peer.
function pauseProxyUrl(url) {
  const s = String(url || MASTER_PAUSE_URL);
  return s.replace(/^(https?:\/\/(?:[^/?#]+\.)+ts\.net)(?!\.)(\/|$)/i, '$1.$2');
}

function tsHttpGet(url, timeoutMs) {
  const ms = timeoutMs == null ? MASTER_PAUSE_TIMEOUT_MS : timeoutMs;
  return new Promise((resolve, reject) => {
    const target = pauseProxyUrl(url);
    let hostHdr = 'fears-mac-mini.tail365470.ts.net';
    try { hostHdr = new URL(String(url || MASTER_PAUSE_URL)).host.replace(/\.$/, ''); } catch {}
    const req = http.request({
      host: TS_HTTP_PROXY.host,
      port: TS_HTTP_PROXY.port,
      method: 'GET',
      path: target,
      timeout: ms,
      headers: { Host: hostHdr, Accept: 'application/json', Connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout after ' + ms + 'ms')));
    req.on('error', reject);
    req.end();
  });
}

function shouldSkipBuysForMasterPause(pause) {
  return !!(pause && pause.paused === true);
}

async function checkMasterPause({ fetchFn, url, timeoutMs, logFn } = {}) {
  const out = logFn || log;
  const target = url || MASTER_PAUSE_URL;
  const ms = timeoutMs == null ? MASTER_PAUSE_TIMEOUT_MS : timeoutMs;
  const get = fetchFn || ((u, t) => tsHttpGet(u, t));
  try {
    const res = await get(target, ms);
    const status = res && res.status;
    const text = res && res.text != null ? String(res.text) : '';
    if (status !== 200) {
      const err = 'HTTP ' + status;
      out('[pause] Mac /api/pause unreachable (' + err + '); continuing normally');
      return { paused: false, error: err };
    }
    let j;
    try { j = JSON.parse(text); } catch {
      const err = 'invalid JSON';
      out('[pause] Mac /api/pause unreachable (' + err + '); continuing normally');
      return { paused: false, error: err };
    }
    if (j && j.paused === true) return { paused: true };
    return { paused: false };
  } catch (e) {
    const err = (e && e.message) || String(e);
    out('[pause] Mac /api/pause unreachable (' + err + '); continuing normally');
    return { paused: false, error: err };
  }
}

// [auditfix B3] Any corrupt buy-state file blocks new buys: autobet ledger, the board spend ledger (limits.ledgerError),
// or gary-orders.json (an untaggable new order would be treated as Amos's).
function corruptStateReason(L, limits) {
  if (L && L.corrupt) return `autobet ledger corrupt (${L.corruptReason})`;
  if (limits && limits.ledgerError) return `board spend ledger unreadable (${limits.ledgerError})`;
  try { const g = OWNER.loadGaryOrders(); if (g && g.corrupt) return `gary-orders.json corrupt (${g.corruptReason || 'parse failed'})`; } catch (e) { return `gary-orders.json unreadable (${e.message})`; }
  return null;
}

function skipWhy(why) {
  const arr = Array.isArray(why) ? why : (why ? [String(why)] : []);
  const re = /books disagree|injury\s*:|questionable|doubtful|\bout\b|injured reserve|\bir\b|not the projected starter|starting qb unclear/i;
  return arr.some((w) => re.test(String(w)));
}

function money(n) {
  return Math.round((+n + Number.EPSILON) * 100) / 100;
}

function entryPrice(play) {
  return money(play.limit != null ? play.limit : play.cost);
}

// ---- fast fill: strong buys take the ask ----
// /api/top bid/ask are YES (wire) quotes. YES ask = ask; NO ask = 1 - YES bid (same as model.js cost for the side).
function sideAsk(play) {
  if (!play) return null;
  if (play.side === 'yes' && play.ask != null && Number.isFinite(+play.ask)) return money(+play.ask);
  if (play.side === 'no' && play.bid != null && Number.isFinite(+play.bid)) return money(1 - +play.bid);
  return null; // [guard] no live quote for this side -> no price (was: fell back to the model's cost)
}
function isStrong(play) { return !!play && play.score != null && Number.isFinite(+play.score) && +play.score >= STRONG_TAKE_SCORE; }
// Strong (score >= 85, i.e. every eligible Gary buy): ask ladder. The ask itself must be inside minPrice..maxPrice
// (no book-agree exception). Try ask+2c, ask+1c, ask (each capped at maxPrice; never below the ask). At each price:
// qty = floor($1 / price) (fits the $1 cap like before; also <= limits.maxOrderUsd) and EV after fee at that price
// (fee 0.095*p*(1-p), worst-case fill = the limit) must be > 0. First passing step wins; none -> skip (no bid+1c fallback).
// Not strong: bid+1c (entryPrice) exactly as before.
function decideEntry(play, limits) {
  if (!isStrong(play)) {
    // [auditfix B5] bid+1c (score below STRONG_TAKE_SCORE, reachable while autobet.minScore < 85): same band and
    // EV-after-fee-at-the-limit checks as the ask ladder. No sportsbook-agree band exception.
    const price = entryPrice(play);
    const limB = limits || {};
    const minB = limB.minPrice != null ? +limB.minPrice : BAND.min;
    const maxB = limB.maxPrice != null ? +limB.maxPrice : BAND.max;
    if (!(price >= 0.01 && price <= 0.99)) return { mode: 'bid+1', skip: true, price, step: null, reason: `bad bid+1 price ${price}` };
    if (!(price >= minB - 1e-9 && price <= maxB + 1e-9)) return { mode: 'bid+1', skip: true, price, step: null, reason: `bid+1 price ${price} outside ${minB}-${maxB}` };
    const pW = play && play.pWin != null ? +play.pWin : NaN;
    if (!Number.isFinite(pW)) return { mode: 'bid+1', skip: true, price, step: null, reason: 'no model pWin to check EV' };
    const feeB = feePerContract(price);
    const evB = (pW - price - feeB) / price;
    if (!(evB > 0)) return { mode: 'bid+1', skip: true, price, step: null, reason: `EV after fee ${evB.toFixed(3)} <= 0 at bid+1 ${price}` };
    return { mode: 'bid+1', price, step: null, ev: evB, fee: feeB };
  }
  const lim = limits || {};
  const ask = sideAsk(play);
  const minP = lim.minPrice != null ? +lim.minPrice : BAND.min;
  const maxP = lim.maxPrice != null ? +lim.maxPrice : BAND.max;
  const maxOrder = Math.min(MAX_ORDER_USD, lim.maxOrderUsd != null && Number.isFinite(+lim.maxOrderUsd) ? +lim.maxOrderUsd : MAX_ORDER_USD);
  if (ask == null || !(ask >= 0.01 && ask <= 0.99)) return { mode: 'ask', skip: true, price: ask, ask, reason: `no usable ${play.side} ask (${ask})` };
  if (!(ask >= minP - 1e-9 && ask <= maxP + 1e-9)) return { mode: 'ask', skip: true, price: ask, ask, reason: `ask ${ask} outside ${minP}-${maxP}` };
  const pWin = play.pWin != null ? +play.pWin : NaN;
  if (!Number.isFinite(pWin)) return { mode: 'ask', skip: true, price: ask, ask, reason: 'no model pWin to check EV' };
  const tried = [];
  const seen = new Set();
  for (const up of ASK_LADDER) {
    const price = money(Math.min(ask + up, maxP));
    if (price < ask || seen.has(price)) continue;
    seen.add(price);
    const qty = Math.floor(MAX_ORDER_USD / price + 1e-9);
    const cost = money(price * qty);
    if (qty < 1 || cost - maxOrder > 1e-9) { tried.push(`${price}: cost $${cost.toFixed(2)} > $${maxOrder}`); continue; }
    const fee = feePerContract(price);
    const ev = (pWin - price - fee) / price;
    if (!(ev > 0)) { tried.push(`${price}: EV ${ev.toFixed(3)}`); continue; }
    const step = Math.round((price - ask) * 100);
    return { mode: step > 0 ? `ask+${step}` : 'ask', price, qty, cost, ev, fee, ask, step };
  }
  return { mode: 'ask', skip: true, price: ask, ask, reason: `EV after fee <= 0 (or over the cost cap) at every price ask..ask+2c (${tried.join('; ')})` };
}

// ---- first-flag / fill timing (AFTER measurement) ----
function playKey(p, day) { return `${day || dayKey()}|${p.slug}|${p.side}`; }
let FLAGS = null;
function loadFlags() {
  if (FLAGS) return FLAGS;
  try { FLAGS = JSON.parse(fs.readFileSync(FLAGS_PATH, 'utf8')) || {}; } catch { FLAGS = {}; }
  return FLAGS;
}
function saveFlags() {
  try {
    const keep = new Set([0, 1, 2].map((d) => dayKey(Date.now() - d * 86400e3)));
    for (const k of Object.keys(FLAGS)) if (!keep.has(k.split('|')[0])) delete FLAGS[k];
    fs.writeFileSync(FLAGS_PATH, JSON.stringify(FLAGS, null, 1));
  } catch (e) { log(`FLAG save failed: ${e.message}`); }
}
function markFlag(p, src, entry) {
  const F = loadFlags(); const k = playKey(p);
  if (F[k]) return false;
  F[k] = { t: Date.now(), src, score: p.score, ask: sideAsk(p), limit: p.limit != null ? p.limit : null, mode: entry ? entry.mode : null, player: p.player, stat: p.stat, line: p.line, game: p.game };
  saveFlags();
  log(`FLAG first-eligible ${String(p.side).toUpperCase()} ${p.player} ${p.stat} ${p.line}+ ${p.game} score=${p.score} ask=${sideAsk(p)} limit=${p.limit} entry=${entry ? entry.mode : 'n/a'} src=${src}`);
  return true;
}
function firstFlagAt(p) { const f = loadFlags()[playKey(p)]; return f ? f.t : null; }
function secs(a, b) { return a && b ? Math.round((b - a) / 100) / 10 : null; }

function outsidePriceBand(price, play) { // eslint-disable-line no-unused-vars
  // [auditfix B5] Gary buys: strict band, no sportsbook-agree exception (server orderGate enforces the same for X-Edge-Bot: gary).
  return !(+price >= BAND.min - 1e-9 && +price <= BAND.max + 1e-9);
}

// Buy-queue tiebreak: EV after fee per $1 staked. Uses the candidate's model ev (pWin - cost - fee) / cost;
// if missing, computes the same from fair (pWin) and the side's own entry price with fee 0.095·p(1−p).
function playEv(play) {
  if (play && play.ev != null && Number.isFinite(+play.ev)) return +play.ev;
  const price = entryPrice(play || {});
  const fair = play && play.pWin != null ? +play.pWin : NaN;
  if (!(price > 0 && price < 1) || !Number.isFinite(fair)) return null;
  return (fair - price - feePerContract(price)) / price;
}
function queueOrder(a, b) {
  const byScore = b.score - a.score;
  if (byScore) return byScore;
  const ea = playEv(a), eb = playEv(b);
  if (ea == null && eb == null) return 0;
  if (ea == null) return 1;
  if (eb == null) return -1;
  return eb - ea;
}

// [guard 2026-11-25] Missing or stale input to a Gary buy -> skip (never fill with a default). Returns the missing field or null.
const PX_STALE_MS = 2 * 60 * 1000; // market quote must be from a poll in the last 2 min
function missingInput(p, g) {
  if (!p || !p.slug) return 'market';
  if (p.score == null || !Number.isFinite(+p.score)) return 'score';
  if (p.pWin == null || !Number.isFinite(+p.pWin)) return 'projection (pWin)';
  if (p.model == null || !Number.isFinite(+p.model)) return 'model';
  if (sideAsk(p) == null) return `market quote (${p.side})`;
  if (!g) return 'game';
  if (g.state !== 'pre' && g.state !== 'in') return 'game state';
  if (p.gstate && p.gstate !== g.state) return `consistent game state (${p.gstate} vs ${g.state})`;
  if (!Number.isFinite(new Date(g.date).getTime())) return 'game time';
  if (g.state === 'in' && !(+g.period >= 1)) return 'game clock';
  if (p.injFeed !== true) return 'injury status';
  if (g.state === 'in' && p.statsOk !== true) return 'live stats';
  const at = +p.pxAt;
  if (!(at > 0)) return 'price time';
  if (Date.now() - at > PX_STALE_MS) return `fresh price (${Math.round((Date.now() - at) / 1000)}s old)`;
  return null;
}

function missingBookAgree(play, live) {
  // Mirrors orderGate requireBookAgree (default on): no books / disagree means no buy. v2: PRE-GAME ONLY. Live plays
  // never carry book lines (books.forGame is pre-game only), so live buys rely on liveMinScore (90) + the strict band.
  if (live === undefined) live = playIsLive(play, null);
  if (live) return false;
  return REQUIRE_BOOK_AGREE && !(play && play.bookAgree === true);
}

function playIsLive(play, game) {
  if (play && play.live === true) return true;
  if (play && play.live === false) return false;
  const st = (game && game.state) || (play && (play.state || play.gstate));
  return st === 'in';
}

function chicagoParts(t) {
  const d = new Date(t || Date.now());
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const p of fmt.formatToParts(d)) if (p.type !== 'literal') map[p.type] = p.value;
  let hour = +map.hour;
  if (hour === 24) hour = 0;
  return {
    day: `${map.year}-${map.month}-${map.day}`,
    weekday: map.weekday,
    year: map.year,
    month: map.month,
    date: map.day,
    hour,
    minute: +map.minute,
    second: +map.second,
  };
}

function readLastRecapDay() {
  try {
    return fs.readFileSync(RECAP_SENT_PATH, 'utf8').trim().split(/\s+/)[0] || null;
  } catch {
    return null;
  }
}

function writeLastRecapDay(day) {
  fs.writeFileSync(RECAP_SENT_PATH, day + '\n');
}

function pct(x) {
  if (x == null || !Number.isFinite(+x)) return 'n/a';
  return `${Math.round(+x * 1000) / 10}%`;
}

function recW(g) {
  if (!g) return 'n/a';
  const n = g.n || 0;
  const roi = g.roi == null || !n ? 'n/a' : `${g.roi >= 0 ? '+' : ''}${(g.roi * 100).toFixed(1)}%`;
  return `${g.w || 0}-${g.l || 0} (${n} graded, ROI ${roi})`;
}

function fillAndResult(rec, pos, openOrd, pick) {
  let filled = 'unknown';
  if (openOrd) {
    const leaves = openOrd.leavesQuantity != null ? +openOrd.leavesQuantity : +openOrd.quantity;
    const q = openOrd.quantity != null ? +openOrd.quantity : rec.qty;
    const got = Number.isFinite(q) && Number.isFinite(leaves) ? Math.max(0, q - leaves) : 0;
    filled = got > 0 ? `partial ${got}/${rec.qty} (rest open)` : 'unfilled (open)';
  } else if (pos && +pos.qty > 0) {
    filled = +pos.qty < rec.qty ? `partly filled ${pos.qty}/${rec.qty}` : `filled ${pos.qty}`;
  } else if (rec.status === 'cancelled') {
    filled = 'unfilled (cancelled)';
  } else if (rec.status === 'filled' || rec.status === 'closed') {
    filled = rec.status;
  }

  let result = 'pending';
  if (pick && (pick.result === 'win' || pick.result === 'loss')) {
    result = pick.result === 'win' ? 'won' : 'lost';
  } else if (pos && (pos.expired || pos.state === 'post')) {
    const line = pos.line != null ? +pos.line : +rec.line;
    const cur = pos.cur != null ? +pos.cur : null;
    if (cur != null && Number.isFinite(line)) {
      const hit = cur >= line;
      const won = rec.side === 'yes' ? hit : !hit;
      result = won ? 'won' : 'lost';
    }
  }
  return { filled, result };
}

async function buildRecap() {
  const parts = chicagoParts();
  const today = parts.day;
  const L = loadLedger();
  const todaysAll = (L.orders || []).filter((o) => (o.day || dayKey(o.t)) === today);
  const todays = todaysAll.filter((o) => o.kind !== 'exit' && o.side !== 'SELL');
  let limits = {}, picksPayload = {}, openOrders = [];
  const flags = [];
  try { limits = await api('/api/limits'); } catch (e) { flags.push(`limits error: ${e.message}`); }
  try { picksPayload = await api('/api/picks'); } catch (e) { flags.push(`picks error: ${e.message}`); }
  try {
    const data = await api('/api/orders');
    openOrders = data.orders || [];
    if (data.error) flags.push(`open orders: ${data.error}`);
  } catch (e) { flags.push(`orders error: ${e.message}`); }

  const acct = picksPayload.account || {};
  const books = picksPayload.books || {};
  const positions = acct.positions || [];
  const posBySlug = new Map(positions.map((p) => [p.slug, p]));
  const openById = new Map(openOrders.map((o) => [o.id, o]));
  const openBySlug = new Map(openOrders.map((o) => [o.marketSlug || o.slug, o]));
  const pickBySlug = new Map();
  for (const p of picksPayload.picks || []) {
    if (p && p.slug && !pickBySlug.has(p.slug)) pickBySlug.set(p.slug, p);
  }

  const settledToday = positions.some((p) => p.expired || p.state === 'post')
    || todays.some((o) => {
      const pos = posBySlug.get(o.slug);
      const pk = pickBySlug.get(o.slug);
      return (pos && (pos.expired || pos.state === 'post')) || (pk && (pk.result === 'win' || pk.result === 'loss' || pk.final != null));
    })
    || (picksPayload.picks || []).some((p) => (p.result === 'win' || p.result === 'loss') && String(p.date || '').slice(0, 10) === today);

  const placedToday = todays.length > 0 || (+limits.ordersToday || 0) > 0 || (+limits.spentToday || 0) > 0;
  // Idle mode: recap only on days with an NFL game (kickoff on this Chicago day). Non-game days: skip, no ntfy.
  // Safety override: if Gary placed orders today, still send (cannot normally happen without a game today).
  let gamesToday = null;
  try { gamesToday = IDLE.gamesOnDay((await api('/api/games')).games || [], today); } catch (e) { flags.push(`games error: ${e.message}`); }
  const gameDay = gamesToday !== false || todays.length > 0; // unknown (games read failed) counts as a game day
  const shouldSend = gameDay && (placedToday || settledToday);
  const reason = !gameDay
    ? 'no NFL games today'
    : shouldSend
      ? (placedToday ? 'placed orders today' : 'positions settled today')
      : 'no orders placed and no settlements today';

  const lines = [];
  lines.push(`NFL Edge Board recap — ${parts.weekday} ${today} (America/Chicago)`);
  lines.push('');
  if (!todays.length) {
    lines.push('Today’s bets (Gary): none placed by the board.');
  } else {
    lines.push(`Today’s bets (Gary, ${todays.length}):`);
    for (const rec of todays) {
      const pos = posBySlug.get(rec.slug);
      const open = (rec.orderId && openById.get(rec.orderId)) || openBySlug.get(rec.slug);
      const { filled, result } = fillAndResult(rec, pos, open, pickBySlug.get(rec.slug));
      const label = STAT_LABEL[rec.stat] || rec.stat;
      const px = Math.round((+rec.price || 0) * 100);
      const kind = rec.kind === 'live' ? ' [live]' : '';
      lines.push(`• ${String(rec.side || '').toUpperCase()} ${rec.player} ${rec.line}+ ${label} (${rec.game}) @ ${px}¢ × ${rec.qty} = $${(+rec.cost || 0).toFixed(2)}${kind} — ${filled} — ${result}`);
    }
  }

  const spentToday = money(limits.spentToday || 0);
  const spentTotal = money(limits.spentTotal || 0);
  const totalBudget = money(limits.totalBudgetUsd || 50);
  const dailyCap = money(Number.isFinite(+limits.dailyCapUsd) ? +limits.dailyCapUsd : 0);
  const remainTotal = money(totalBudget - spentTotal);
  const remainDaily = money(dailyCap - spentToday);
  const bal = acct.balance != null ? money(acct.balance) : null;
  const bp = acct.buyingPower != null ? money(acct.buyingPower) : null;
  const sum = acct.summary || {};
  const ourFilled = todays.reduce((a, rec) => {
    const pos = posBySlug.get(rec.slug);
    return a + (pos && +pos.cost ? +pos.cost : 0);
  }, 0);
  const ourMark = todays.reduce((a, rec) => {
    const pos = posBySlug.get(rec.slug);
    return a + (pos && pos.value != null ? +pos.value : 0);
  }, 0);
  const realized = sum.realized != null ? money(sum.realized) : 0;
  lines.push('');
  lines.push(`Account balance ${bal != null ? '$' + bal.toFixed(2) : 'n/a'} · buying power ${bp != null ? '$' + bp.toFixed(2) : 'n/a'}.`);
  lines.push(`Money: filled stake $${money(ourFilled).toFixed(2)} in, open mark of those $${money(ourMark).toFixed(2)}, realized $${(+realized).toFixed(2)} out. Spent today $${spentToday.toFixed(2)} of $${dailyCap.toFixed(0)} (cap; canceled unfilled credited back, open orders still count in full). Remaining of $${totalBudget.toFixed(0)}: $${remainTotal.toFixed(2)} ($${remainDaily.toFixed(2)} left today).`);
  const gIdx = OWNER.garyIndex();
  const amosPos = positions.filter((p) => p.qty > 0 && !p.expired && !gIdx.slugs.has(p.slug) && OWNER.ownerOfPosition(p) !== 'Arb'); // Arb is neither Gary nor Amos
  const amosOrd = openOrders.filter((o) => !gIdx.ids.has(o.id) && !gIdx.slugs.has(o.marketSlug || o.slug));
  const manualNames = [];
  const seenManual = new Set();
  for (const p of amosPos) {
    const k = p.slug || p.label;
    if (seenManual.has(k)) continue;
    seenManual.add(k);
    manualNames.push(`${p.player || p.label} ${p.line != null ? p.line + '+' : ''} ${STAT_LABEL[p.stat] || p.stat || ''}`.trim());
  }
  for (const o of amosOrd) {
    const slug = o.marketSlug || o.slug;
    if (seenManual.has(slug)) continue;
    seenManual.add(slug);
    const title = (o.marketMetadata && (o.marketMetadata.title || o.marketMetadata.question)) || slug;
    manualNames.push(title);
  }
  lines.push(`Your manual picks: ${seenManual.size}` + (manualNames.length ? ` — ${manualNames.join('; ')}` : '.'));
  if (positions.length) {
    lines.push(`Account positions: ${positions.filter((p) => p.qty > 0 && !p.expired).length} open, cost $${money(sum.openCost || 0).toFixed(2)}, mark $${money(sum.openValue || 0).toFixed(2)}, unreal $${money((sum.openValue || 0) - (sum.openCost || 0)).toFixed(2)}.`);
  }

  function garyBucket(recs) {
    let w = 0, l = 0, staked = 0, pnl = 0;
    for (const rec of recs) {
      const pos = posBySlug.get(rec.slug);
      const pick = pickBySlug.get(rec.slug);
      const open = (rec.orderId && openById.get(rec.orderId)) || openBySlug.get(rec.slug);
      const { result } = fillAndResult(rec, pos, open, pick);
      if (result !== 'won' && result !== 'lost') continue;
      const qty = pos && +pos.qty > 0 ? +pos.qty : +rec.qty || 0;
      const stake = pos && +pos.cost ? +pos.cost : money((+rec.price || 0) * qty);
      let profit;
      if (pick && pick.profit != null && stake) profit = pick.profit * stake;
      else if (result === 'won') profit = qty * (1 - (+rec.price || 0)) - feePerContract(+rec.price || 0) * qty;
      else profit = -stake;
      if (result === 'won') w += 1; else l += 1;
      staked += stake;
      pnl += profit;
    }
    const n = w + l;
    const roi = staked > 0 ? pnl / staked : null;
    const roiTxt = roi == null ? 'n/a' : `${roi >= 0 ? '+' : ''}${(roi * 100).toFixed(1)}%`;
    const pnlTxt = `${pnl >= 0 ? '+' : ''}$${money(pnl).toFixed(2)}`;
    return `${w}-${l} (${n} graded), staked $${money(staked).toFixed(2)}, P&L ${pnlTxt}, ROI ${roiTxt}`;
  }
  lines.push('');
  lines.push(`Gary record today: pre-game ${garyBucket(todays.filter((o) => o.kind !== 'live'))}; live ${garyBucket(todays.filter((o) => o.kind === 'live'))}.`);
  const tc = picksPayload.todayClv;
  if (tc && tc.n) {
    lines.push(`Today's board picks that beat the closing line: ${tc.beat} of ${tc.n}.`);
  } else {
    lines.push("Today's board picks that beat the closing line: n/a (no closing prices recorded yet today).");
  }
  lines.push(`Board pick log (Amos excluded): pre-game ${recW(picksPayload.pre)}; live ${recW(picksPayload.live)}.`);
  const clv = picksPayload.clvAll;
  if (clv && clv.n) {
    lines.push(`Beat the closing line (all-time, with a close): ${pct(clv.beat)} (${Math.round((clv.beat || 0) * clv.n)}/${clv.n}). Live CLV is not scored.`);
  } else {
    lines.push('Beat the closing line (all-time): n/a (no closing prices recorded yet).');
  }
  const ward = todays.filter((o) => /cam ward/i.test(o.player || '') && o.side === 'no');
  for (const rec of ward) {
    const pos = posBySlug.get(rec.slug);
    const open = (rec.orderId && openById.get(rec.orderId)) || openBySlug.get(rec.slug);
    const { filled, result } = fillAndResult(rec, pos, open, pickBySlug.get(rec.slug));
    if (result === 'won' || result === 'lost') {
      const label = STAT_LABEL[rec.stat] || rec.stat;
      const px = Math.round((+rec.price || 0) * 100);
      lines.push(`Cam Ward NO ${rec.line}+ ${label} (${rec.game}) @ ${px}¢ × ${rec.qty}: ${result}${rec.kind === 'live' ? ' [live]' : ''} — ${filled}.`);
    }
  }

  const exitsToday = (L.orders || []).filter((o) => (o.day || dayKey(o.t)) === today && (o.kind === 'exit' || o.side === 'SELL'));
  lines.push('');
  if (!exitsToday.length) {
    lines.push('Exits taken today: none.');
  } else {
    lines.push(`Exits taken today (${exitsToday.length}):`);
    for (const rec of exitsToday) {
      const open = (rec.orderId && openById.get(rec.orderId)) || null;
      const { filled } = fillAndResult(rec, posBySlug.get(rec.slug), open, null);
      const px = Math.round((+rec.price || 0) * 100);
      lines.push(`• SELL ${rec.by || ''} ${rec.player} ${rec.line}+ ${STAT_LABEL[rec.stat] || rec.stat} @ ${px}¢ × ${rec.qty} — ${rec.rule || rec.kind || 'exit'} — ${filled} — ${rec.reason || rec.cancelReason || rec.status || ''}`.replace(/  +/g, ' ').trim());
    }
  }
  const refusalsToday = (L.refusals || []).filter((o) => (o.day || dayKey(o.t)) === today);
  if (!refusalsToday.length) {
    lines.push('Refused orders today: none recorded.');
  } else {
    lines.push(`Refused orders today (${refusalsToday.length}):`);
    for (const rec of refusalsToday) {
      const who = rec.side ? String(rec.side).toUpperCase() : '';
      const label = STAT_LABEL[rec.stat] || rec.stat || '';
      lines.push(`• ${who} ${rec.player || rec.slug || ''} ${rec.line != null ? rec.line + '+' : ''} ${label} — ${rec.stage || ''} — ${rec.reason || 'refused'}`.replace(/  +/g, ' ').trim());
    }
  }
  const errorsToday = (L.errors || []).filter((o) => (o.day || dayKey(o.t)) === today);
  if (!errorsToday.length) {
    lines.push('Errors today: none recorded.');
  } else {
    lines.push(`Errors today (${errorsToday.length}):`);
    for (const rec of errorsToday) lines.push(`• ${rec.msg || JSON.stringify(rec)}`);
  }
  const halt = readHalt();
  if (halt && halt.halted) lines.push(`BUYING HALTED: ${halt.reason}`);

  if (books.enabled && (String(books.remaining) === '0' || /quota|OUT_OF_USAGE|usage credit/i.test(String(books.error || '')))) {
    flags.unshift(`Odds API quota exhausted (${books.used || '?'} used, ${books.remaining || '0'} left).`);
  } else if (books.error) {
    flags.unshift(`Odds API error: ${String(books.error).slice(0, 160)}`);
  } else if (books.enabled && books.remaining != null) {
    // no flag
  } else if (books && books.enabled === false) {
    flags.push('Odds API key not enabled.');
  }
  if (!acct.connected) flags.push('Polymarket not connected' + (acct.error ? `: ${acct.error}` : '.'));
  const cr = books && books.credits;
  if (cr && cr.today) {
    lines.push('');
    lines.push(`Odds API credits today: ${cr.today.credits || 0} (${cr.today.calls || 0} calls)` + (books.remaining != null ? `, ${books.remaining} left` : '') + (cr.last7 != null ? `; last 7 days ${cr.last7}` : '') + '.');
  }
  if (flags.length) {
    lines.push('');
    lines.push('Flags: ' + flags.join(' '));
  }

  return { text: lines.join('\n'), shouldSend, reason, today };
}

async function sendRecapNtfy(text, { recordDay } = {}) {
  const topic = ntfyTopic();
  if (!topic) {
    log('RECAP: no ntfy topic; not sent');
    return false;
  }
  const r = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    body: text,
    headers: { Title: 'RECAP - NFL Edge Board', Tags: 'bar_chart', Priority: '3' },
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`ntfy ${r.status}: ${body.slice(0, 180)}`);
  }
  if (recordDay) writeLastRecapDay(recordDay);
  log(`RECAP sent (${text.length} chars)` + (recordDay ? ` recorded ${recordDay}` : ' (test, not recorded)'));
  return true;
}

let recapNoGamesLogged = null;
async function maybeSendRecap() {
  const parts = chicagoParts();
  const mins = parts.hour * 60 + parts.minute;
  if (mins < 23 * 60 + 45) return;
  if (readLastRecapDay() === parts.day) return;
  // Idle mode: on a day with no NFL game (and no Gary order), skip quietly without building the recap (no account reads).
  try {
    const games = (await api('/api/games')).games || [];
    const garyToday = (loadLedger().orders || []).some((o) => (o.day || dayKey(o.t)) === parts.day && o.kind !== 'exit' && o.side !== 'SELL');
    if (!IDLE.gamesOnDay(games, parts.day) && !garyToday) {
      if (recapNoGamesLogged !== parts.day) { log('RECAP skip: no NFL games today'); recapNoGamesLogged = parts.day; }
      return;
    }
  } catch (e) { log(`RECAP games check failed (${e.message}); building recap as usual`); }
  const rec = await buildRecap();
  if (!rec.shouldSend) {
    log(`RECAP skip: ${rec.reason}`);
    return;
  }
  try {
    await sendRecapNtfy(rec.text, { recordDay: rec.today });
  } catch (e) {
    log(`RECAP send failed: ${e.message}`);
  }
}

function gameMap(games) {
  const m = new Map();
  for (const g of games || []) m.set(String(g.id), g);
  return m;
}

function eligibleGame(g) {
  if (!g) return false;
  if (g.state === 'in') return true; // in-game orders allowed
  if (g.state === 'pre') {
    const ko = new Date(g.date).getTime();
    if (!Number.isFinite(ko)) return false;
    const dt = ko - Date.now();
    // Within 3h before kickoff, or scheduled kickoff has passed but ESPN has not yet flipped to 'in'.
    return dt <= PRE_WINDOW_MS;
  }
  return false;
}

// Never hold YES and NO on the same market: skip a side if the other side was bought today.
function orderedOtherSideToday(L, slug, side) {
  const today = dayKey();
  const other = side === 'no' ? 'yes' : 'no';
  return L.orders.some((o) => o.slug === slug && o.side === other && o.kind !== 'exit' && dayKey(o.t) === today && o.status !== 'skipped');
}
function alreadyOrderedToday(L, slug, side) {
  const today = dayKey();
  return L.orders.some((o) => o.slug === slug && o.side === side && dayKey(o.t) === today && o.status !== 'skipped');
}

function capHitMessage(msg) {
  return /daily cap|total budget/i.test(String(msg || ''));
}


// ---- plain-English alert helpers (wording only) ----
const STAT_NAMES = { passYds: 'passing yds', rushYds: 'rushing yds', recYds: 'receiving yds', rec: 'receptions', td: 'TD', passTD: 'passing TD', cmp: 'completions', att: 'pass attempts', car: 'carries', int: 'INT' };
function statName(s) { return STAT_NAMES[s] || String(s || '').replace(/^football_player_/, '').replace(/_/g, ' '); }
function propName(r) { return `${r.player} ${r.line}+ ${statName(r.stat)}`; }
function whose(by) { return /gary/i.test(String(by || '')) ? "Gary's bet" : "Amos's bet"; }
function usd(n) { const v = Math.abs(+n || 0).toFixed(2); return (+n < 0 ? '−$' : '$') + v; }
function exitPnl(price, entry, qty) {
  if (!(+entry > 0) || !(+price > 0) || !(+qty > 0)) return null;
  const out = (+price - feePerContract(+price)) * +qty;
  const paid = +entry * +qty;
  const profit = out - paid;
  return { paid, out, profit, pct: Math.round((profit / paid) * 100) };
}
function pnlText(x) { return x ? `${x.profit >= 0 ? '+' : '−'}${usd(Math.abs(x.profit))} (${x.pct >= 0 ? '+' : ''}${x.pct}%)` : 'profit n/a'; }
function plainReason(rule, reason) {
  const r = String(rule || '') + ' ' + String(reason || '');
  if (/free-roll/.test(r)) return 'free-roll: sold half (bid-fee ≥ 2× entry)';
  if (/\btrail\b/.test(r)) return 'trail: bid dropped 25% from peak, sold the rest';
  if (/take-profit-late|85/.test(r)) return 'locked in win late in game (85¢+)';
  if (/take-profit/.test(r)) return 'took profit (price beat fair value by 5¢+)';
  if (/out|inactive|injur|status|cut/i.test(r)) return 'player ruled out / hurt, cut the loss';
  return reason || rule || '';
}

async function notifyPlaced(p) {
  const topic = ntfyTopic();
  if (!topic) return;
  const body = `Bet ${p.side.toUpperCase()}: ${propName(p)}\nPaid ${usd(p.cost)} (${p.qty} × ${Math.round(p.price * 100)}¢)\nScore ${p.score} · ${p.game}`;
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      body,
      headers: { Title: 'BOUGHT - Gary auto bet', Tags: 'green_circle', Priority: '4' },
    });
    log(`NTFY sent for ${p.side.toUpperCase()} ${p.player} ${p.stat} ${p.line}+`);
  } catch (e) {
    log(`NTFY failed: ${e.message}`);
  }
}

// [auditfix B1] Read-only order status by id (server GET /api/order/:id -> Polymarket GET /v1/order/:id).
const ORDER_OPEN_STATES = new Set(['ORDER_STATE_NEW', 'ORDER_STATE_PARTIALLY_FILLED', 'ORDER_STATE_PENDING_NEW', 'ORDER_STATE_PENDING_REPLACE', 'ORDER_STATE_PENDING_CANCEL', 'ORDER_STATE_PENDING_RISK']);
const ORDER_CLOSED_STATES = new Set(['ORDER_STATE_CANCELED', 'ORDER_STATE_EXPIRED', 'ORDER_STATE_REJECTED', 'ORDER_STATE_FILLED']);
async function fetchOrderById(id) {
  if (!/^[\w-]+$/.test(String(id || ''))) throw new Error('bad order id');
  const j = await api(`/api/order/${encodeURIComponent(id)}`);
  const o = j && (j.order || j);
  if (!o || !o.state) throw new Error('no order state in response');
  return o;
}
function orderCumQty(o) {
  if (!o) return null;
  if (o.cumQuantity != null && Number.isFinite(+o.cumQuantity)) return +o.cumQuantity;
  if (o.quantity != null && o.leavesQuantity != null) return Math.max(0, +o.quantity - +o.leavesQuantity);
  return null;
}

async function cancelDue(L, gamesById) {
  let open = [];
  try {
    const data = await api('/api/orders');
    // [auditfix B1] A failed read is never "no open orders". Server now answers 502 on an upstream error;
    // older builds answered 200 {orders: [], error}. Either way: do nothing this pass.
    if (!data || data.error || !Array.isArray(data.orders)) {
      log(`CANCEL: open-orders read failed (${(data && data.error) || 'no orders array'}); not marking anything filled this pass.`);
      return;
    }
    open = data.orders;
  } catch (e) {
    log(`CANCEL: could not list open orders: ${e.message}; not marking anything filled this pass.`);
    return;
  }
  const openById = new Map(open.map((o) => [o.id, o]));
  const todayish = L.orders.filter((o) => o.orderId && (o.status === 'placed' || o.status === 'partial' || o.status === 'open'));

  for (const rec of todayish) {
    let liveOrder = openById.get(rec.orderId);
    if (!liveOrder) {
      // [auditfix B1/B13] Missing from the open list: confirm with the exchange (read-only GET order by id) before
      // marking anything. Never infer a fill from absence.
      let ex = null;
      try { ex = await fetchOrderById(rec.orderId); } catch (e) {
        log(`ORDER-CHECK ${rec.orderId} ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ not in open list and order lookup failed (${e.message}); leaving it ${rec.status} and re-checking next pass.`);
        continue;
      }
      const st = String((ex && ex.state) || '');
      if (ORDER_OPEN_STATES.has(st)) {
        liveOrder = ex; // still working on the exchange (open-list lag): manage it below like any open order
      } else if (ORDER_CLOSED_STATES.has(st)) {
        const cum = orderCumQty(ex);
        if (rec.kind !== 'exit' && !rec.closedSeenAt) {
          rec.closedSeenAt = Date.now();
          rec.exchangeState = st;
          rec.filledQty = cum != null ? cum : 0;
          if (st === 'ORDER_STATE_FILLED') rec.fillStatus = 'filled';
          else rec.fillStatus = rec.filledQty > 0 ? 'partial-cancelled' : 'unfilled-cancelled';
          log(`FILL-SEEN ${rec.orderId} ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ exchange state=${st} filled=${rec.filledQty}/${rec.qty} entry=${rec.entryMode || 'n/a'} flag->seen=${secs(rec.firstFlagAt, rec.closedSeenAt)}s place->seen=${secs(rec.t, rec.closedSeenAt)}s`);
        }
        if (rec.kind === 'exit') { rec.exchangeState = st; rec.filledQty = cum != null ? cum : rec.filledQty; }
        if (rec.status !== 'filled' && rec.status !== 'cancelled') rec.status = 'closed';
        continue;
      } else {
        log(`ORDER-CHECK ${rec.orderId} not in open list; exchange state "${st || 'unknown'}" is not terminal; leaving it ${rec.status}.`);
        continue;
      }
    }
    const leaves = liveOrder.leavesQuantity != null ? +liveOrder.leavesQuantity : +liveOrder.quantity;
    if (rec.kind !== 'exit' && !rec.partialSeenAt && liveOrder.quantity != null && leaves < +liveOrder.quantity) {
      rec.partialSeenAt = Date.now();
      rec.fillStatus = 'partial';
      log(`FILL-PARTIAL ${rec.orderId} ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ ${+liveOrder.quantity - leaves}/${liveOrder.quantity} filled flag->seen=${secs(rec.firstFlagAt, rec.partialSeenAt)}s`);
    }
    if (rec.kind !== 'exit' && liveOrder.quantity != null) rec.filledQty = Math.max(0, +liveOrder.quantity - leaves);
    if (!leaves || leaves <= 0) continue;

    // [auditfix B2] NO-side orders (BUY_SHORT buys, SELL_SHORT exits) get the same kickoff / 10-min live / 10-min exit
    // cancels as YES. todayish holds only Gary's own ledger records, so no other worker's order is ever touched here.

    const g = gamesById.get(String(rec.gid));
    const state = g ? g.state : rec.gameStateAtPlace;
    const ageMs = Date.now() - rec.t;
    let reason = null;
    if (rec.kind === 'exit' && ageMs >= EXIT_CANCEL_MS) {
      reason = `exit order unfilled after ${Math.round(ageMs / 60000)} min`;
    } else if (rec.kind === 'pre' && state && state !== 'pre') {
      reason = `kickoff (game ${rec.game || rec.gid} now ${state})`;
    } else if (rec.kind === 'live' && ageMs >= LIVE_CANCEL_MS) {
      reason = `live order unfilled after ${Math.round(ageMs / 60000)} min`;
    }
    if (!reason) continue;

    try {
      await api('/api/order/cancel', { method: 'POST', body: { id: rec.orderId, slug: rec.slug } });
      rec.status = 'cancelled';
      rec.cancelReason = reason;
      rec.cancelledAt = Date.now();
      if (rec.kind !== 'exit') rec.fillStatus = rec.filledQty > 0 ? 'partial-cancelled' : 'unfilled-cancelled';
      log(`CANCEL ${rec.orderId} ${rec.side.toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ leaves=${leaves} reason=${reason}`);
    } catch (e) {
      log(`CANCEL failed ${rec.orderId}: ${e.message}`);
    }
  }
  saveLedger(L);
}

// ---- [auditfix2 B7] lost place responses ----
let RECOVER_WAIT_MS = 2000; // exchange indexing delay (NOTES.md: GET order 404s ~1s after place); tests set 0
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function placeErrorAmbiguous(e) {
  if (!e) return true;
  if (!e.status) return true; // no HTTP answer at all (connection reset, timeout, server restarting)
  if (e.status >= 500) return true;
  return /Polymarket 5\d\d|fetch failed|time(d)? ?out|ETIMEDOUT|ECONN|EPIPE|socket|network|aborted|terminated|UND_ERR/i.test(String(e.message || ''));
}
function wirePriceOf(side, price) { const p = Math.round(+price * 100) / 100; return side === 'no' ? 1 - p : p; }
function knownOrderIds(L) {
  const ids = new Set();
  for (const o of (L && L.orders) || []) if (o && o.orderId) ids.add(String(o.orderId));
  try { for (const id of OWNER.garyIndex().ids) ids.add(id); } catch {}
  try { for (const id of OWNER.arbIndex().ids) ids.add(id); } catch {}
  return ids;
}
// Match one open order to a pending/unconfirmed record: slug, side/intent, price, qty, created at/after the record (+/-5 s) and within 60 s
// (or, for a later re-check, within the record's own age + 60 s). Orders already tracked by anyone are never matched.
function matchOpenOrder(open, rec, L, maxAgeMs) {
  const known = knownOrderIds(L);
  const wire = wirePriceOf(rec.side, rec.price);
  const wantIntent = rec.side === 'no' ? 'ORDER_INTENT_BUY_SHORT' : 'ORDER_INTENT_BUY_LONG';
  const hits = (open || []).filter((o) => {
    if (!o || !o.id || known.has(String(o.id))) return false;
    if ((o.marketSlug || o.slug) !== rec.slug) return false;
    if (o.intent && o.intent !== wantIntent) return false;
    const px = o.price != null ? +(o.price.value != null ? o.price.value : o.price) : NaN;
    if (!(Math.abs(px - wire) < 1e-6)) return false;
    if (!(Math.abs(+o.quantity - +rec.qty) < 1e-6)) return false;
    const ct = Date.parse(o.createTime || o.insertTime || '');
    if (!Number.isFinite(ct)) return false; // cannot prove it is ours without a creation time
    return ct >= rec.t - 5000 && ct <= rec.t + maxAgeMs;
  });
  return hits;
}
// One or two lookups of the exchange's open orders. Returns { order } | { multiple:true } | { error } | {} (read fine, no match).
async function findPlacedOrder(rec) {
  let last = {};
  for (let i = 0; i < 2; i++) {
    if (i > 0 && RECOVER_WAIT_MS > 0) await sleepMs(RECOVER_WAIT_MS);
    let data;
    try { data = await api('/api/orders'); } catch (e) { last = { error: e.message }; continue; }
    if (!data || data.error || !Array.isArray(data.orders)) { last = { error: (data && data.error) || 'open orders unavailable' }; continue; }
    const hits = matchOpenOrder(data.orders, rec, loadLedgerSafe(), 60000 + (Date.now() - rec.t));
    if (hits.length === 1) return { order: hits[0] };
    if (hits.length > 1) return { multiple: true };
    last = {};
  }
  return last;
}
function loadLedgerSafe() { try { return loadLedger(); } catch { return { orders: [] }; } }
function adoptGaryOrderId(rec) {
  if (!rec.orderId) return;
  try { if (!OWNER.tagGaryOrder(rec.slug, rec.t, rec.orderId)) OWNER.appendGaryOrder(rec); } catch (e) { log(`gary-orders tag failed: ${e.message}`); }
}
// Each pass (before cancelDue): re-check records whose place response was lost (status pending/unconfirmed, no order id).
// A match is adopted (tracked, tagged Gary, managed by cancelDue like any order). Never places or cancels anything itself.
async function resolvePendingPlaces(L) {
  const now = Date.now();
  const rows = (L.orders || []).filter((o) => o && !o.orderId && (o.status === 'pending' || o.status === 'unconfirmed') && o.kind !== 'exit' && now - (+o.t || 0) >= 3000);
  if (!rows.length) return;
  let data;
  try { data = await api('/api/orders'); } catch (e) { log(`PENDING-CHECK order lookup failed (${e.message}); ${rows.length} unconfirmed order record(s) kept, will retry.`); return; }
  if (!data || data.error || !Array.isArray(data.orders)) { log(`PENDING-CHECK open orders unavailable (${data && data.error}); ${rows.length} record(s) kept, will retry.`); return; }
  for (const rec of rows) {
    const hits = matchOpenOrder(data.orders, rec, L, 60000 + (now - rec.t));
    if (hits.length === 1) {
      const o = hits[0];
      rec.orderId = o.id; rec.status = 'placed'; rec.recovered = true; rec.placeState = o.state || null; rec.intent = o.intent || rec.intent;
      saveLedger(L); adoptGaryOrderId(rec);
      log(`PLACE-RECOVERED ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ id=${o.id}: found on the exchange on a later check; tracking it.`);
    } else if (hits.length > 1) {
      log(`PENDING-CHECK ${rec.slug}: ${hits.length} matching open orders; not guessing. Record kept as ${rec.status}.`);
    } else if (rec.status === 'pending' && now - rec.t > 20000) {
      rec.status = 'unconfirmed'; rec.unconfirmedAt = now; rec.unconfirmedReason = 'process stopped before the place call returned'; saveLedger(L);
      log(`PLACE-UNCONFIRMED ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+: left pending from an earlier run and not found as open; holding re-buy, spend stays reserved.`);
    } else if (rec.status === 'unconfirmed' && now - rec.t > 10 * 60 * 1000 && !rec.staleLogged) {
      rec.staleLogged = true; saveLedger(L);
      log(`PLACE-UNCONFIRMED-STALE ${String(rec.side).toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ price=${rec.price} qty=${rec.qty}: still not open after 10 min (it may have filled instantly or never placed). Check the account; re-buy stays blocked for the day.`);
    }
  }
}

async function placePlay(L, play, game) {
  if (play.side === 'no' && !NO_BUYS_ON) {
    log('SKIP NO play: noBuysEnabled is off');
    return { skipped: true, error: 'noBuysEnabled is off' };
  }
  const entry = decideEntry(play, LAST_LIMITS);
  if (entry.skip) {
    log(`SKIP ask-take ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+ score=${play.score}: ${entry.reason}`);
    return { skipped: true, error: entry.reason };
  }
  const price = entry.price;
  if (entry.mode === 'bid+1' && outsidePriceBand(price, play)) {
    log(`SKIP out of band ${play.player} @ ${price} (band ${BAND.min}-${BAND.max}, bookAgree=${play.bookAgree})`);
    return { skipped: true };
  }
  if (!(price >= 0.01 && price <= 0.99)) {
    log(`SKIP ${play.player} ${play.stat} ${play.line}+ bad price=${price}`);
    return { skipped: true };
  }
  const qty = entry.qty || Math.floor(MAX_ORDER_USD / price + 1e-9);
  if (qty < 1) {
    log(`SKIP ${play.player} ${play.stat} ${play.line}+ price=${price} qty<1`);
    return { skipped: true };
  }
  const cost = money(price * qty);
  const kind = playIsLive(play, game) ? 'live' : 'pre';

  // Populate detailCache so preview sees the real score (not 0). Also respect frozen.
  let detail = null;
  try {
    detail = await api(`/api/game/${play.gid}`);
  } catch (e) {
    log(`GAME fetch failed ${play.gid}: ${e.message}`);
    return { skipped: true, error: e.message };
  }
  const frozenPl = (detail && detail.players || []).find((p) => p.frozen && (
    p.name === play.player || (p.props || []).some((x) => x.slug === play.slug)
  ));
  if (play.frozen || frozenPl) {
    log(`SKIP ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+: frozen (injured)`);
    return { skipped: true, error: 'frozen' };
  }

  let preview;
  try {
    preview = await api('/api/order/preview', {
      method: 'POST',
      body: { slug: play.slug, side: play.side, price, qty },
    });
  } catch (e) {
    recordRefusal(L, { kind: playIsLive(play, game) ? 'live' : 'pre', slug: play.slug, side: play.side, player: play.player, stat: play.stat, line: play.line, game: play.game, price, qty, cost, score: play.score, reason: e.message, stage: 'preview' });
    if (capHitMessage(e.message)) return { capHit: true, error: e.message };
    log(`PREVIEW refused ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+: ${e.message}`);
    return { skipped: true, error: e.message };
  }
  const token = preview.token;
  if (!token) {
    log(`PREVIEW missing token for ${play.slug}`);
    return { skipped: true };
  }

  // [auditfix2 B7] Write the order to the ledger BEFORE the POST ("pending", no order id yet) and tag it as Gary's in
  // gary-orders.json, so a lost place response can never leave a live order untracked, unlabeled and re-buyable.
  // Fail closed: if either record cannot be written, nothing is sent.
  const pendingRec = {
    t: Date.now(),
    day: dayKey(),
    slug: play.slug,
    side: play.side,
    player: play.player,
    stat: play.stat,
    line: play.line,
    game: play.game,
    gid: play.gid,
    score: play.score,
    price,
    qty,
    cost,
    kind,
    gameStateAtPlace: game ? game.state : play.state,
    orderId: null,
    intent: play.side === 'no' ? 'ORDER_INTENT_BUY_SHORT' : 'ORDER_INTENT_BUY_LONG',
    status: 'pending',
    entryMode: entry.mode, // 'ask+2' | 'ask+1' | 'ask' (strong, ask ladder) or 'bid+1'
    ladderStep: entry.step, // cents over the ask (2/1/0), null for bid+1
    askAtPlace: sideAsk(play),
    evAtLimit: entry.ev != null ? Math.round(entry.ev * 1000) / 1000 : null,
    bidPlus1: play.limit != null ? play.limit : null,
    firstFlagAt: firstFlagAt(play),
    phase: kind, // 'pre' | 'live' (weekly report: live-90+ results separately)
    scoreBand: play.score == null ? null : (+play.score >= 90 ? '90+' : +play.score >= 85 ? '85-89' : '<85'),
    bookAgree: play.bookAgree === true ? true : play.bookAgree === false ? false : null,
    fillStatus: 'open', // open | partial | filled | partial-cancelled | unfilled-cancelled (from the open-orders list)
    filledQty: 0,
    placeState: null,
  };
  const rec = pendingRec;
  try {
    if (L.corrupt) throw new Error('autobet ledger is corrupt');
    L.orders.push(rec);
    atomicWriteJSON(LEDGER_PATH, L, 2);
    OWNER.appendGaryOrder(rec);
  } catch (e) {
    L.orders = L.orders.filter((o) => o !== rec);
    try { OWNER.dropPendingGaryOrder(rec.slug, rec.t); } catch {}
    try { if (!L.corrupt) atomicWriteJSON(LEDGER_PATH, L, 2); } catch {}
    log(`SKIP ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+: could not write the pending order record (${e.message}); nothing was sent.`);
    return { skipped: true, error: `pending record failed: ${e.message}` };
  }

  let placed;
  try {
    placed = await api('/api/order/place', { method: 'POST', body: { token } });
  } catch (e) {
    // [auditfix2 B7] The response may have been lost AFTER the exchange accepted the order. Look for it before giving up.
    const found = await findPlacedOrder(rec);
    if (found && found.order) {
      log(`PLACE-RECOVERED ${rec.side.toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ id=${found.order.id}: place call errored (${e.message}) but the exchange has the order; tracking it.`);
      placed = { id: found.order.id, state: found.order.state, params: { intent: found.order.intent || rec.intent }, recovered: true };
    } else {
      const ambiguous = placeErrorAmbiguous(e) || !!(found && found.multiple); // a definite refusal stays a refusal even if the lookup also failed
      if (ambiguous) {
        // Cannot prove it was NOT placed: keep the pending record (blocks a re-buy, spend stays reserved) and re-check on later passes.
        rec.status = 'unconfirmed';
        rec.unconfirmedAt = Date.now();
        rec.unconfirmedReason = String(e.message).slice(0, 200);
        saveLedger(L);
        log(`PLACE-UNCONFIRMED ${rec.side.toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ price=${price} qty=${qty}: ${e.message}; ${found && found.error ? 'order lookup failed (' + found.error + ')' : found && found.multiple ? 'several matching orders' : 'no matching open order yet'}. Holding re-buy, spend stays reserved, re-checking each pass.`);
        return { skipped: true, unconfirmed: true, error: e.message };
      }
      // Definite refusal (a gate/limit/exchange-4xx answer, and nothing on the exchange): drop the pending record.
      L.orders = L.orders.filter((o) => o !== rec);
      saveLedger(L);
      try { OWNER.dropPendingGaryOrder(rec.slug, rec.t); } catch (e2) { log(`gary-orders pending drop failed: ${e2.message}`); }
      recordRefusal(L, { kind: playIsLive(play, game) ? 'live' : 'pre', slug: play.slug, side: play.side, player: play.player, stat: play.stat, line: play.line, game: play.game, price, qty, cost, score: play.score, reason: e.message, stage: 'place' });
      if (capHitMessage(e.message)) return { capHit: true, error: e.message };
      log(`PLACE refused ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+: ${e.message}`);
      return { skipped: true, error: e.message };
    }
  }

  const params = placed.params || {};
  const orderId = placed.id || placed.orderId || (placed.order && placed.order.id) || null;
  rec.orderId = orderId;
  rec.intent = params.intent || rec.intent;
  rec.status = orderId ? 'placed' : 'unconfirmed'; // no order id in the answer: let resolvePendingPlaces find it on the exchange
  rec.placeState = placed.state || (placed.order && placed.order.state) || null;
  if (placed.recovered) rec.recovered = true;
  saveLedger(L);
  adoptGaryOrderId(rec);
  log(`PLACE ${rec.side.toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ ${rec.game} score=${rec.score} price=${price} qty=${qty} cost=${cost.toFixed(2)} kind=${kind} id=${orderId || 'n/a'} intent=${params.intent || 'n/a'} entry=${entry.mode} ask=${rec.askAtPlace} ev=${rec.evAtLimit} books=${rec.bookAgree} flag->place=${secs(rec.firstFlagAt, rec.t)}s`);

  await notifyPlaced(rec);
  rec.intent = rec.intent || params.intent;
  const violations = rulesCheck(play, rec, LAST_LIMITS); // [auditfix B4] was null -> TypeError on every buy
  if (violations.length) await triggerHalt(`Order ${orderId || rec.slug} outside the rules: ${violations.join('; ')}`);

  return { placed: rec };
}


function feePerContract(price) {
  const p = +price;
  if (!(p > 0 && p < 1)) return 0;
  return FEE_THETA * p * (1 - p);
}
function isLateGame(meta, game) {
  const period = (meta && meta.period) || (game && game.period) || 0;
  const detail = `${(meta && meta.detail) || ''} ${(game && game.detail) || ''}`;
  return period >= 4 || /4th|overtime|\bOT\b/i.test(detail);
}
function isInjured(player, status, frozen) {
  if (frozen) return true;
  const s = String(status || (player && player.status) || '');
  return /out|doubt|injured reserve|\bir\b|pup|suspend|injured/i.test(s);
}
function marketBlocked(flags) {
  if (!flags) return false;
  const st = String(flags.status || '');
  if (flags.closed || flags.hidden || flags.halted || flags.resolved || flags.resolving) return true;
  return st === 'MARKET_STATUS_CLOSED' || st === 'MARKET_STATUS_RESOLVING' || st === 'MARKET_STATUS_RESOLVED' || st === 'MARKET_STATUS_HALTED';
}
function exitChunk(avail) {
  const q = Math.floor((+avail + 1e-9) * 100) / 100;
  if (q <= 5) return q;
  return Math.min(5, Math.ceil(q * 0.25));
}
function sellLimitPrice(rule, bid, ask) {
  const b = money(bid);
  if (rule === 'injury') return Math.max(0.01, b); // at the bid; never below bid-2¢
  if (rule === 'take-profit' && ask != null && money(ask) - b >= 0.02) return money(Math.min(ask - 0.01, b + 0.01));
  return b;
}
function loadAskAlerts() {
  try {
    const j = JSON.parse(fs.readFileSync(ASK_ALERT_PATH, 'utf8'));
    if (j && typeof j === 'object') return j;
  } catch {}
  return {};
}
function saveAskAlerts(m) {
  fs.writeFileSync(ASK_ALERT_PATH, JSON.stringify(m, null, 2));
}

function clockSeconds(clock) {
  const m = String(clock || '').trim().match(/(\d+):(\d+)/);
  if (!m) return null;
  return (+m[1]) * 60 + (+m[2]);
}
function heldFair(book) {
  // Fair value = board blended P(held side): model.best.pWin, never raw model.
  if (book && book.fair != null && Number.isFinite(+book.fair)) return +book.fair;
  if (book && book.pWin != null && Number.isFinite(+book.pWin)) return +book.pWin;
  return null;
}
function benchedSignal(book) {
  const s = String((book && book.status) || '');
  if (/inactive|\bbench(?:ed)?\b|did not play|\bdnp\b/i.test(s)) {
    return { hit: true, reliable: true, reason: `cut: player benched/inactive (${s})` };
  }
  // Box score has no dedicated bench flag.
  return { hit: false, reliable: false };
}
function qbChangeSignal(book, pos) {
  const stat = (book && book.stat) || pos.stat || '';
  const posn = ((book && book.pos) || (book.player && book.player.pos) || pos.pos || '').toUpperCase();
  const passing = /^(passYds|passTD|cmp|att|int)$/.test(stat) || posn === 'QB';
  if (!passing) return { hit: false, reliable: true, applicable: false };
  const why = String((book && book.why) || (book.player && book.player.why) || '');
  if (/not the projected starter/i.test(why)) {
    return { hit: true, reliable: true, applicable: true, reason: 'cut: starting-QB change (not the projected starter)' };
  }
  return { hit: false, reliable: false, applicable: true };
}
function lineOutOfReach(book, pos) {
  const cur = book.cur != null && Number.isFinite(+book.cur) ? +book.cur : (pos.cur != null && Number.isFinite(+pos.cur) ? +pos.cur : null);
  const line = book.line != null && Number.isFinite(+book.line) ? +book.line : (pos.line != null && Number.isFinite(+pos.line) ? +pos.line : null);
  const stat = (book && book.stat) || pos.stat;
  if (cur == null || line == null) return { hit: false, reliable: false };
  if (cur >= line) return { hit: false, reliable: true, reason: 'line already reached' };
  const need = line - cur;
  const period = +(book.period || 0);
  const cs = clockSeconds(book.clock);
  if (book.state !== 'in' || period < 4 || cs == null || cs > 0) return { hit: false, reliable: false };
  const onePlayMax = { rec: 1, tgt: 1, cmp: 1, att: 1, car: 1, td: 1, passTD: 1, int: 1, rushTD: 1, recTD: 1, passYds: 99, rushYds: 99, recYds: 99 };
  const max = onePlayMax[stat];
  if (max == null) return { hit: false, reliable: false };
  if (need > max + 1e-9) {
    return { hit: true, reliable: true, reason: `cut: line out of reach (need ${need} more ${stat} at 0:00 Q${period}/OT; max one play ~${max})` };
  }
  return { hit: false, reliable: true, reason: 'one play could still cover the line' };
}
function statusCutPrice(bid, ask) {
  const floor = Math.max(0.01, +bid - 0.02);
  const price = sellLimitPrice('injury', bid, ask);
  return { floor, price, ok: price + 1e-9 >= floor };
}

let EXIT_STATE_PATH = path.join(ROOT, 'autobet-exit-state.json'); // freeRolled / peakBid, survives restarts
let EXIT_STATE = null;
function exitStateKey(pos) {
  const side = pos && pos.side === 'no' ? 'no' : 'yes';
  return `${pos && pos.slug ? pos.slug : ''}|${side}`;
}
function loadExitState() {
  if (EXIT_STATE) return EXIT_STATE;
  try { EXIT_STATE = JSON.parse(fs.readFileSync(EXIT_STATE_PATH, 'utf8')) || {}; } catch { EXIT_STATE = {}; }
  return EXIT_STATE;
}
function saveExitState() {
  try { fs.writeFileSync(EXIT_STATE_PATH, JSON.stringify(EXIT_STATE, null, 1)); }
  catch (e) { log(`EXIT STATE save failed: ${e.message}`); }
}
function getExitState(pos) {
  const S = loadExitState();
  return (pos && S[exitStateKey(pos)]) || null;
}
function setExitState(pos, patch) {
  if (!pos) return null;
  const S = loadExitState();
  const k = exitStateKey(pos);
  const prev = S[k] || {};
  S[k] = { ...prev, ...patch, updated: Date.now() };
  saveExitState();
  return S[k];
}
function applyExitState(pos) {
  const st = getExitState(pos);
  if (!st || !pos) return pos;
  if (st.freeRolled) pos.freeRolled = true;
  if (st.peakBid != null && Number.isFinite(+st.peakBid)) pos.peakBid = +st.peakBid;
  return pos;
}
// Persist peakBid every pass for already free-rolled positions. freeRolled is set only in reconcileFreeRoll after a fill.
function persistDecisionState(pos, decision) {
  if (!pos || !decision) return;
  if (!pos.freeRolled) return;
  if (decision.peakBid == null || !Number.isFinite(+decision.peakBid)) return;
  setExitState(pos, { freeRolled: true, peakBid: +decision.peakBid });
  pos.peakBid = +decision.peakBid;
}
function freeRollQty(qty) {
  const q = +qty;
  if (!(q > 0)) return 0;
  const half = Math.floor(q / 2);
  return half < 1 ? q : half;
}
function isPolymarketPosition(pos) {
  const m = String((pos && pos.market) || '').trim().toLowerCase();
  return !m || m === 'polymarket';
}
function isArbPosition(pos) {
  if (!pos) return false;
  if (pos.owner === 'Arb' || pos.by === 'Arb') return true;
  try { return OWNER.ownerOfPosition(pos) === 'Arb'; } catch { return false; }
}
// Qty actually sent to the order API. free-roll / trail always use decision.qty (never exitChunk).
function exitSendQty(decision, requestedQty, avail) {
  const rule = decision && decision.rule;
  const decQty = decision && decision.qty != null && Number.isFinite(+decision.qty) && +decision.qty > 0 ? +decision.qty : null;
  const req = requestedQty != null && Number.isFinite(+requestedQty) && +requestedQty > 0 ? +requestedQty : null;
  let want;
  if ((rule === 'free-roll' || rule === 'trail') && decQty != null) want = decQty;
  else if (req != null) want = req;
  else want = exitChunk(avail);
  if (avail != null && Number.isFinite(+avail)) return Math.min(want, +avail);
  return want;
}
function exitStatePosFromRec(rec) {
  const side = rec && rec.heldSide === 'no' ? 'no' : 'yes';
  return { slug: rec && rec.slug, side };
}
function freeRollPeakFromRec(rec) {
  if (rec && rec.peakBid != null && Number.isFinite(+rec.peakBid)) return +rec.peakBid;
  if (rec && rec.bid != null && Number.isFinite(+rec.bid)) return +rec.bid;
  if (rec && rec.price != null && Number.isFinite(+rec.price)) return +rec.price;
  return null;
}
function exitFillQty(rec, row) {
  if (row) {
    const q = row.fillQty != null ? +row.fillQty : (row.cumQuantity != null ? +row.cumQuantity : NaN);
    if (Number.isFinite(q)) return q;
  }
  if (rec) {
    const q = rec.fillQty != null ? +rec.fillQty : (rec.filledQty != null ? +rec.filledQty : NaN);
    if (Number.isFinite(q)) return q;
  }
  return 0;
}
// Set freeRolled + peakBid only after a free-roll sell actually fills (fillQty > 0).
// Cancelled unfilled leaves freeRolled false so decideExit can retry. Uses slug + heldSide from the ledger rec.
function reconcileFreeRoll(rec, row) {
  if (!rec || rec.rule !== 'free-roll') return { action: 'skipped', freeRolled: false, peakBid: null, fillQty: 0 };
  const fillQty = exitFillQty(rec, row);
  const status = String((row && row.status) || rec.status || '').toLowerCase();
  const unfilled = ['cancelled', 'canceled', 'expired'].includes(status) && !(fillQty > 0);
  if (fillQty > 0) {
    const peakBid = freeRollPeakFromRec(rec);
    const patch = { freeRolled: true };
    if (peakBid != null) patch.peakBid = peakBid;
    setExitState(exitStatePosFromRec(rec), patch);
    log(`FREE-ROLL FILL ${rec.by || ''} ${rec.player || ''} ${rec.stat || ''} ${rec.line != null ? rec.line + '+' : ''} fillQty=${fillQty} peakBid=${peakBid != null ? peakBid : 'n/a'} rule=free-roll`);
    return { action: 'filled', freeRolled: true, peakBid, fillQty };
  }
  if (unfilled) {
    log(`FREE-ROLL UNFILLED ${rec.by || ''} ${rec.player || ''} ${rec.stat || ''} ${rec.line != null ? rec.line + '+' : ''} status=${status} rule=free-roll; freeRolled stays false`);
    return { action: 'unfilled', freeRolled: false, peakBid: null, fillQty: 0 };
  }
  return { action: 'pending', freeRolled: false, peakBid: null, fillQty: 0 };
}

function decideExit(pos, book) {
  // book: { bid, ask, fair, status, frozen, flags, period, clock, detail, late, why, cur, line, stat, pos }
  if (!pos || pos.expired) return { decision: 'SKIP', reason: 'expired or missing position' };
  if (pos.side && pos.side !== 'yes' && pos.side !== 'no') return { decision: 'SKIP', reason: `unknown held side ${pos.side}` };
  if (isArbPosition(pos)) return { decision: 'SKIP', reason: 'Arb-owned: never exit' };
  // book.bid / book.ask / fair are all in held-side terms (NO: bid = 1 - YES ask). Same rules and fee math for YES and NO.
  if (marketBlocked(book.flags) || pos.closed || pos.halted || pos.resolved) return { decision: 'SKIP', reason: 'market closed, halted, or resolved' };
  if (book.state === 'post') return { decision: 'SKIP', reason: 'game is over' };
  const bid = book.bid;
  if (bid == null || !Number.isFinite(+bid) || +bid < 0.01) return { decision: 'SKIP', reason: 'no live bid; doing nothing' };

  const fair = heldFair(book);
  const entry = pos.avg != null ? +pos.avg : (pos.cost && pos.qty ? +pos.cost / +pos.qty : null);
  const fee = feePerContract(+bid);
  const proceeds = +bid - fee;
  const late = !!book.late;
  const injured = isInjured(book.player, book.status, book.frozen);
  const base = { proceeds, fee, entry, fair, modelProb: fair, bid: +bid };

  // Peak tracking for free-rolled Polymarket positions, updated every pass (including status cuts / holds).
  const pm = isPolymarketPosition(pos);
  let freeRolled = !!pos.freeRolled;
  let peakBid = (pos.peakBid != null && Number.isFinite(+pos.peakBid)) ? +pos.peakBid : null;
  if (pm && freeRolled) peakBid = peakBid == null ? +bid : Math.max(peakBid, +bid);
  const roll = (pm && (freeRolled || peakBid != null)) ? { freeRolled, peakBid } : {};

  // Status cuts only. No model-vs-market cuts. Priority: status cuts → trail → free-roll → take-profit.
  const cuts = [];
  const missing = [];
  if (injured) {
    cuts.push({ rule: 'injury', reason: `cut: player injured/out (${book.status || 'frozen'})` });
  }
  const bench = benchedSignal(book);
  if (bench.hit && bench.reliable) cuts.push({ rule: 'benched', reason: bench.reason });
  else if (!bench.reliable) missing.push('benched');
  const qb = qbChangeSignal(book, pos);
  if (qb.applicable !== false) {
    if (qb.hit && qb.reliable) cuts.push({ rule: 'qb-change', reason: qb.reason });
    else if (!qb.reliable) missing.push('starting-QB change');
  }
  const oor = lineOutOfReach(book, pos);
  if (oor.hit && oor.reliable) cuts.push({ rule: 'line-out-of-reach', reason: oor.reason });
  else if (!oor.reliable) missing.push('line-out-of-reach');

  if (cuts.length) {
    const { floor, price, ok } = statusCutPrice(bid, book.ask);
    const c = cuts[0];
    if (!ok) return { decision: 'HOLD', reason: `${c.reason} but limit ${price} would be below bid-2¢ floor ${floor.toFixed(2)}`, ...base, ...roll };
    return { decision: 'SELL', rule: c.rule, price, reason: `${c.reason}; limit at bid ${money(bid)} (floor bid-2¢=${floor.toFixed(2)})`, ...base, ...roll };
  }

  // t274u: free-roll and trailing protect, Polymarket only (never Arb). Same feePerContract as take-profit.
  if (pm && freeRolled && peakBid != null && entry != null && Number.isFinite(+entry)
      && +bid <= 0.75 * peakBid + 1e-9 && proceeds > +entry) {
    return {
      decision: 'SELL', rule: 'trail',
      price: sellLimitPrice('trail', bid, book.ask),
      qty: +pos.qty,
      reason: `trail: bid ${money(bid)} ≤ 75% of peak ${money(peakBid)} and bid-fee ${proceeds.toFixed(3)} > entry ${money(entry)}`,
      ...base, freeRolled: true, peakBid,
    };
  }
  // Compare bid-fee vs 2× entry in cents (money()) to match board price precision; fee is still feePerContract(bid).
  if (pm && !freeRolled && entry != null && Number.isFinite(+entry) && +entry > 0
      && money(proceeds) + 1e-9 >= money(2 * +entry)) {
    const qty = freeRollQty(pos.qty);
    return {
      decision: 'SELL', rule: 'free-roll',
      price: sellLimitPrice('take-profit', bid, book.ask),
      qty,
      reason: `free-roll: bid-fee ${proceeds.toFixed(3)} ≥ 2× entry ${money(entry)}; sell ${qty < +pos.qty ? 'half' : 'all'} qty=${qty}`,
      ...base, freeRolled: true, peakBid: +bid,
    };
  }

  // Take profit only if bid − fee ≥ fair + 5¢, or bid ≥ 85¢ late.
  if (late && +bid >= 0.85) {
    return { decision: 'SELL', rule: 'take-profit-late', price: sellLimitPrice('take-profit', bid, book.ask), reason: `take profit: bid ${money(bid)} ≥ 85¢ late in game (Q4/OT)`, ...base, ...roll };
  }
  if (fair != null && Number.isFinite(+fair) && proceeds + 1e-9 >= +fair + 0.05) {
    return { decision: 'SELL', rule: 'take-profit', price: sellLimitPrice('take-profit', bid, book.ask), reason: `take profit: bid-fee ${proceeds.toFixed(3)} ≥ fair ${(+fair).toFixed(3)}+5¢`, ...base, ...roll };
  }

  const miss = missing.length ? ` no status signal (${missing.join(', ')})` : '';
  const fairTxt = fair != null ? (+fair).toFixed(3) : 'n/a';
  return { decision: 'HOLD', reason: `no trigger (bid ${money(bid)}, fair ${fairTxt}, bid-fee ${proceeds.toFixed(3)}, need bid-fee ≥ fair+5¢ or 85¢ late; late=${late})${miss}`, ...base, ...roll };
}

async function notifyExit(kind, rec) {
  const topic = ntfyTopic();
  if (!topic) return;
  const x = exitPnl(rec.price, rec.entry, rec.qty);
  const cents = Math.round((rec.price || 0) * 100);
  const why = plainReason(rec.rule, rec.reason);
  let title, tags, body;
  if (kind === 'ask') {
    title = `SELL? - ${whose(rec.by)}, your call`; tags = 'question';
    body = `${propName(rec)}\nBid ${cents}¢${rec.entry ? `, paid ${Math.round(rec.entry * 100)}¢` : ''}\nSelling now = ${pnlText(x)} after fees\nWhy: ${why}`;
  } else if (kind === 'filled') {
    title = `SOLD ${pnlText(x)} - ${whose(rec.by)}`; tags = 'moneybag';
    body = `Sold: ${propName(rec)}\n${x ? `Bought ${usd(x.paid)} -> sold ${usd(x.out)} after fees` : `${rec.qty} × ${cents}¢`}\nWhy: ${why}`;
  } else {
    title = `SELL ORDER SENT - ${whose(rec.by)}`; tags = 'hourglass_flowing_sand';
    body = `Selling: ${propName(rec)} at ${cents}¢ × ${rec.qty}\nIf it fills: ${pnlText(x)} after fees\nWhy: ${why}`;
  }
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      body,
      headers: { Title: title, Tags: tags, Priority: '4' },
    });
    log(`NTFY ${kind} sent for ${rec.by || ''} ${rec.player} ${rec.stat} ${rec.line}+`);
  } catch (e) {
    log(`NTFY exit failed: ${e.message}`);
  }
}

const EXITS_JSON = path.join(CODE, 'data', 'exits.json');
const FILL_ALERT_STALE_MS = 20 * 60 * 1000; // don't retro-alert fills older than 20 min (covers a fresh deploy)

function loadExitLedger() {
  try {
    const j = JSON.parse(fs.readFileSync(EXITS_JSON, 'utf8'));
    if (Array.isArray(j)) return j;
  } catch {}
  return [];
}

// Avg cost: the exit record's entry, else a qty-weighted average of buy prices in the autobet ledger.
function exitEntry(rec, L) {
  if (+rec.entry > 0) return +rec.entry;
  let q = 0, c = 0;
  for (const o of (L && L.orders) || []) {
    if (o.slug !== rec.slug) continue;
    if (o.kind === 'exit' || o.side === 'SELL') continue;
    const qty = +o.qty || 0;
    const px = +o.price || 0;
    if (qty > 0 && px > 0) { q += qty; c += px * qty; }
  }
  return q > 0 ? c / q : null;
}

// Pure helper: decide whether to send a SOLD alert for one ledger exit + exits.json row.
// Returns { notify, skip, fillQty, fillPrice } or null if this is not a fill.
function exitFillNotice(rec, row, now, staleMs) {
  if (!rec || rec.notifiedFilled) return null;
  if (rec.kind !== 'exit' && rec.side !== 'SELL') return null;
  if (!row) return null;
  if (!['filled', 'cancelled', 'canceled', 'expired'].includes(String(row.status || '').toLowerCase()) && !row.settledAt) return null;
  let fillQty = row.fillQty != null ? +row.fillQty : (row.cumQuantity != null ? +row.cumQuantity : NaN);
  if (!Number.isFinite(fillQty) || fillQty <= 0) return null;
  const avg = row.fillPrice != null ? +row.fillPrice : (row.avgPx != null ? +row.avgPx : NaN);
  const limit = row.price != null ? +row.price : +rec.price;
  const fillPrice = (Number.isFinite(avg) && avg > 0) ? avg : limit;
  if (!(+fillPrice > 0)) return null;
  const settledAt = row.settledAt || rec.cancelledAt || null;
  const stale = staleMs == null ? FILL_ALERT_STALE_MS : staleMs;
  if (settledAt && (now - settledAt) > stale) return { notify: false, skip: 'stale', fillQty, fillPrice };
  return { notify: true, skip: null, fillQty, fillPrice };
}

// Fires notifyExit('filled') once per exit fill. Source of fill qty/price is data/exits.json,
// which account.reconcileExits already updates with cumQuantity and avgPx (else the limit price).
// Choice on partials: wait until the order is settled (filled or cancelled) and notify once
// for the filled qty only; no in-flight partial alerts, so a later full fill cannot double-send.
async function notifyFilledExits(L) {
  const E = loadExitLedger();
  const byId = new Map();
  for (const row of E) {
    if (row && row.orderId) byId.set(row.orderId, row);
  }
  const now = Date.now();
  let changed = false;
  for (const rec of L.orders || []) {
    if (!rec.orderId) continue;
    const row = byId.get(rec.orderId);
    if (rec.rule === 'free-roll') {
      const fr = reconcileFreeRoll(rec, row);
      if (fr.action === 'filled' || fr.action === 'unfilled') {
        rec.freeRollReconciled = fr.action;
        changed = true;
      }
    }
    const notice = exitFillNotice(rec, row, now, FILL_ALERT_STALE_MS);
    if (!notice) continue;
    rec.notifiedFilled = true;
    rec.fillQty = notice.fillQty;
    rec.fillPrice = notice.fillPrice;
    if (row.status === 'filled') rec.status = 'filled';
    changed = true;
    if (!notice.notify) {
      log(`EXIT FILL skip stale ${rec.by || ''} ${rec.player} ${rec.stat} ${rec.line}+ fillQty=${notice.fillQty}`);
      continue;
    }
    const entry = exitEntry(rec, L);
    log(`EXIT FILL ${rec.by || ''} SELL ${rec.player} ${rec.stat} ${rec.line}+ fillQty=${notice.fillQty} fillPrice=${notice.fillPrice} entry=${entry != null ? entry : 'n/a'}`);
    await notifyExit('filled', {
      price: notice.fillPrice,
      qty: notice.fillQty,
      by: rec.by,
      rule: rec.rule,
      reason: rec.reason,
      entry,
      player: rec.player,
      line: rec.line,
      stat: rec.stat,
      game: rec.game,
    });
  }
  if (changed) saveLedger(L);
}

async function lookupBook(pos, gamesById) {
  const gid = pos.gid;
  let detail = null;
  if (gid) {
    try { detail = await api(`/api/game/${gid}`); } catch (e) { log(`EXIT game fetch failed ${gid}: ${e.message}`); }
  }
  const meta = (detail && detail.meta) || {};
  const game = gamesById.get(String(gid)) || {};
  let prop = null, player = null;
  for (const pl of (detail && detail.players) || []) {
    const x = (pl.props || []).find((pp) => pp.slug === pos.slug);
    if (x) { prop = x; player = pl; break; }
  }
  const held = pos.side || 'yes';
  // prop.bid/ask are YES quotes. Held NO: NO bid = 1 - YES ask, NO ask = 1 - YES bid. pos.bid/ask (accountView) are already held-side.
  const bid = held === 'no'
    ? (prop && prop.ask != null ? money(1 - +prop.ask) : (pos.bid != null ? +pos.bid : null))
    : (prop && prop.bid != null ? +prop.bid : (pos.bid != null ? +pos.bid : null));
  const ask = held === 'no'
    ? (prop && prop.bid != null ? money(1 - +prop.bid) : (pos.ask != null ? +pos.ask : null))
    : (prop && prop.ask != null ? +prop.ask : (pos.ask != null ? +pos.ask : null));
  const best = prop && prop.best;
  let fair = null;
  if (best && best.pWin != null && Number.isFinite(+best.pWin)) {
    fair = best.side === held ? +best.pWin : 1 - +best.pWin;
  } else if (pos.fair != null && Number.isFinite(+pos.fair)) {
    fair = +pos.fair;
  } else if (prop && prop.model != null && Number.isFinite(+prop.model)) {
    fair = held === 'yes' ? +prop.model : 1 - +prop.model;
  } else if (pos.modelProb != null && Number.isFinite(+pos.modelProb)) {
    fair = +pos.modelProb; // accountView sets this to held-side blended pWin, never raw
  }
  const flags = {
    closed: !!(pos.closed || (prop && prop.closed)),
    hidden: !!(pos.hidden || (prop && prop.hidden)),
    halted: !!(pos.halted || (prop && prop.halted)),
    resolved: !!(pos.resolved || (prop && prop.resolved) || pos.expired),
    resolving: !!(pos.resolving || (prop && prop.resolving)),
    status: pos.status || (prop && prop.status) || '',
  };
  const cur = (player && pos.stat && player.stats && player.stats[pos.stat] != null)
    ? player.stats[pos.stat]
    : (pos.cur != null ? pos.cur : null);
  return {
    bid, ask, fair, modelProb: fair, pWin: fair,
    status: player && player.status,
    frozen: !!(player && player.frozen),
    flags,
    state: meta.state || pos.state || game.state,
    period: meta.period || game.period,
    clock: meta.clock || game.clock,
    detail: meta.detail || pos.detail || game.detail,
    late: isLateGame(meta, game),
    why: (player && player.why) || '',
    pos: (player && player.pos) || pos.pos,
    stat: (prop && prop.stat) || pos.stat,
    cur,
    line: (prop && prop.line != null) ? prop.line : pos.line,
    player,
    prop,
    gid: gid || meta.id,
    gameName: pos.game || meta.short || game.short,
  };
}

function isWorkingExit(o, heldSide) {
  // YES exits are SELL_LONG; NO exits are SELL_SHORT. BUY_SHORT reads back as ORDER_SIDE_SELL, so it is never a YES sell.
  const intent = String(o.intent || '');
  if (heldSide === 'no') return intent === 'ORDER_INTENT_SELL_SHORT' || (!intent && o.outcomeSide === 'OUTCOME_SIDE_NO' && o.action === 'ORDER_ACTION_SELL');
  if (intent === 'ORDER_INTENT_BUY_SHORT' || intent === 'ORDER_INTENT_SELL_SHORT' || o.outcomeSide === 'OUTCOME_SIDE_NO') return false;
  return intent === 'ORDER_INTENT_SELL_LONG' || o.action === 'ORDER_ACTION_SELL' || o.side === 'ORDER_SIDE_SELL';
}
// ---- partial-exit repost (Solomon-approved 2026-11-22) ----
// An exit that ended CANCELED/EXPIRED with 0 < fillQty < qty leaves a remainder.
// Status cuts and take-profit-late (85¢+ Q4/OT): repost the remainder at the current held-side bid (limit only).
// Regular take-profit (and any other rule): re-run decideExit on the remainder and repost only if it still triggers.
// At most MAX_REPOSTS_PER_SLUG reposts per slug (tracked on the exit records: repostOf / repostN).
// Reposts are normal exit orders, so they count toward maxExitsPerDay and pass the same gates.
const MAX_REPOSTS_PER_SLUG = 2;
const STATUS_CUT_RULES = new Set(['injury', 'benched', 'qb-change', 'line-out-of-reach']);
function isExitRec(o) { return !!o && (o.kind === 'exit' || o.side === 'SELL'); }
function repostCount(L, slug) {
  return ((L && L.orders) || []).filter((o) => isExitRec(o) && o.slug === slug && o.repostOf && o.status !== 'skipped').length;
}
// Latest autobet exit for this slug/side, if it ended partially filled and is not yet handled. rowsById: exits.json by orderId.
function pendingPartialExit(L, rowsById, pos) {
  const held = pos.side === 'no' ? 'no' : 'yes';
  const recs = ((L && L.orders) || []).filter((o) => isExitRec(o) && o.slug === pos.slug && (o.heldSide || 'yes') === held && o.orderId);
  if (!recs.length) return null;
  const rec = recs.reduce((a, b) => ((+b.t || 0) >= (+a.t || 0) ? b : a));
  if (rec.repostHandled) return null;
  if ((rec.day || dayKey(rec.t)) !== dayKey()) return null; // today's exits only
  const row = rowsById && rowsById.get(rec.orderId);
  const st = String((row && row.status) || rec.status || '').toLowerCase();
  if (!['cancelled', 'canceled', 'expired'].includes(st)) return null;
  const fillQty = row && row.fillQty != null ? +row.fillQty : (rec.fillQty != null ? +rec.fillQty : NaN);
  const qty = +rec.qty;
  if (!(fillQty > 0) || !(qty > 0) || fillQty >= qty - 0.005) return null;
  return { rec, fillQty, qty, rule: rec.rule || '', remainder: Math.floor((qty - fillQty + 1e-9) * 100) / 100 };
}
// Pure: what to do with a pending partial. decision = decideExit(pos, book) on the remainder this pass.
function decideRepost(pending, pos, book, decision, reposts) {
  const rule = pending.rule;
  const remainder = Math.floor((Math.min(pending.remainder, +pos.qty || 0) + 1e-9) * 100) / 100;
  if (reposts >= MAX_REPOSTS_PER_SLUG) return { action: 'none', markHandled: true, reason: `repost cap ${reposts}/${MAX_REPOSTS_PER_SLUG} reached for this slug` };
  if (!(remainder >= 0.01)) return { action: 'none', markHandled: true, reason: `remainder ${remainder} too small` };
  const atBid = STATUS_CUT_RULES.has(rule) || rule === 'take-profit-late';
  if (atBid) {
    // Wait (do not mark handled) while there is no bid or the market is closed/halted/over.
    if (!decision || decision.decision === 'SKIP') return { action: 'none', markHandled: false, reason: `waiting: ${decision ? decision.reason : 'no decision'}` };
    const bid = money(book.bid);
    if (!(bid >= 0.01 && bid <= 0.99)) return { action: 'none', markHandled: false, reason: `waiting: bad bid ${book.bid}` };
    return {
      action: 'repost', qty: remainder, kind: 'at-bid',
      decision: { ...decision, decision: 'SELL', rule, price: bid, reason: `repost remainder ${remainder} of partial ${rule} exit at bid ${bid} (repost ${reposts + 1}/${MAX_REPOSTS_PER_SLUG})` },
    };
  }
  if (decision && decision.decision === 'SELL') {
    return { action: 'repost', qty: remainder, kind: 'recheck', decision: { ...decision, reason: `${decision.reason}; repost remainder ${remainder} of partial ${rule || 'exit'} (repost ${reposts + 1}/${MAX_REPOSTS_PER_SLUG})` } };
  }
  return { action: 'none', markHandled: true, reason: `partial ${rule || 'exit'} remainder no longer triggers (${decision ? decision.decision : 'n/a'}); normal exit rules apply from here` };
}

async function placeExit(L, pos, decision, qty, limits, repost) {
  // Re-read qtyAvailable from a fresh snapshot immediately before selling.
  const heldSide = pos.side === 'no' ? 'no' : 'yes';
  let avail = null;
  try {
    // Force a refresh of positions via /api/picks?refresh=1, then also trust the server gate's snapshot(force).
    const fresh = await api('/api/picks?refresh=1');
    if (fresh.account && fresh.account.error) {
      log(`EXIT abort ${pos.player}: fresh account read failed (${fresh.account.error}); will retry next pass`);
      return { skipped: true };
    }
    const fp = ((fresh.account && fresh.account.positions) || []).find((p) => p.slug === pos.slug);
    if (!fp || fp.expired || !(fp.qty > 0)) {
      log(`EXIT abort ${pos.player}: position gone on fresh read`);
      return { skipped: true };
    }
    if (fp.side !== heldSide) {
      log(`EXIT abort ${pos.player}: side is ${fp.side} on fresh read (expected ${heldSide})`);
      return { skipped: true };
    }
    // Subtract working sells from open orders
    let working = 0;
    try {
      const oo = await api('/api/orders');
      for (const o of oo.orders || []) {
        if (o.marketSlug !== pos.slug) continue;
        if (isWorkingExit(o, heldSide)) {
          const leaves = o.leavesQuantity != null ? +o.leavesQuantity : +o.quantity;
          if (leaves > 0) working += leaves;
        }
      }
    } catch {}
    avail = Math.max(0, Math.floor((fp.qty - working + 1e-9) * 100) / 100);
  } catch (e) {
    log(`EXIT abort ${pos.player}: fresh qty read failed: ${e.message}`);
    return { skipped: true };
  }
  const qtyUse = exitSendQty(decision, qty, avail);
  if (!(qtyUse >= 0.01)) {
    log(`EXIT abort ${pos.player}: qtyAvailable ${avail} too small`);
    return { skipped: true };
  }
  const price = money(decision.price);
  if (!(price >= 0.01 && price <= 0.99)) {
    log(`EXIT abort ${pos.player}: bad price ${price}`);
    return { skipped: true };
  }
  if ((limits.exitsToday || 0) >= (limits.maxExitsPerDay || 20)) {
    log(`EXIT abort: daily exit cap ${limits.exitsToday}/${limits.maxExitsPerDay}`);
    return { capHit: true };
  }

  let preview;
  try {
    preview = await api('/api/order/preview', {
      method: 'POST',
      body: { slug: pos.slug, side: heldSide, action: 'sell', exit: true, price, qty: qtyUse }, // price = held-side (NO) price; account.js converts for the wire
    });
  } catch (e) {
    recordRefusal(L, { kind: 'exit', slug: pos.slug, side: 'SELL', player: pos.player, stat: pos.stat, line: pos.line, game: pos.game, price, qty: qtyUse, by: pos.by, reason: e.message, stage: 'exit-preview' });
    log(`EXIT PREVIEW refused ${pos.by} ${pos.player} ${pos.stat} ${pos.line}+: ${e.message}`);
    return { skipped: true, error: e.message };
  }
  const token = preview.token;
  if (!token) {
    log(`EXIT PREVIEW missing token for ${pos.slug}`);
    return { skipped: true };
  }
  let placed;
  try {
    placed = await api('/api/order/place', { method: 'POST', body: { token } });
  } catch (e) {
    recordRefusal(L, { kind: 'exit', slug: pos.slug, side: 'SELL', player: pos.player, stat: pos.stat, line: pos.line, game: pos.game, price, qty: qtyUse, by: pos.by, reason: e.message, stage: 'exit-place' });
    log(`EXIT PLACE refused ${pos.by} ${pos.player} ${pos.stat} ${pos.line}+: ${e.message}`);
    return { skipped: true, error: e.message };
  }
  const params = placed.params || {};
  const orderId = placed.id || placed.orderId || (placed.order && placed.order.id) || null;
  const rec = {
    t: Date.now(),
    day: dayKey(),
    slug: pos.slug,
    side: 'SELL',
    heldSide,
    player: pos.player,
    stat: pos.stat,
    line: pos.line,
    game: pos.game,
    gid: pos.gid,
    price,
    qty: qtyUse,
    cost: 0, // not a buy
    proceeds: money(price * qtyUse),
    kind: 'exit',
    rule: decision.rule,
    reason: decision.reason,
    by: pos.by || 'Amos',
    gameStateAtPlace: pos.state,
    orderId,
    intent: params.intent || (heldSide === 'no' ? 'ORDER_INTENT_SELL_SHORT' : 'ORDER_INTENT_SELL_LONG'),
    status: 'placed',
    entry: decision.entry != null ? +decision.entry : null,
    bid: decision.bid != null ? +decision.bid : null,
    peakBid: decision.peakBid != null ? +decision.peakBid : (decision.bid != null ? +decision.bid : null),
  };
  if (repost && repost.of) { rec.repostOf = repost.of; rec.repostN = repost.n; rec.repostKind = repost.kind; }
  L.orders.push(rec);
  saveLedger(L);
  log(`EXIT PLACE ${rec.by} SELL ${heldSide.toUpperCase()} ${rec.player} ${rec.stat} ${rec.line}+ ${rec.game} price=${price} qty=${qtyUse} proceeds=${rec.proceeds.toFixed(2)} rule=${rec.rule} id=${orderId || 'n/a'} intent=${rec.intent}`);
  await notifyExit('placed', { ...rec, entry: decision.entry });
  return { placed: rec };
}


const EXIT_WARMUP_MAX_CALLS = 16; // bounded: only live/pre games, and only when a position has no gid

function gameIsOpen(g) {
  const state = g && g.state;
  return state === 'in' || state === 'pre';
}

// Attach gid/player/stat/etc from a /api/game detail if this position's slug is in it.
function applyGameDetail(pos, detail) {
  if (!pos || !pos.slug || !detail) return false;
  const meta = detail.meta || {};
  for (const pl of detail.players || []) {
    const x = (pl.props || []).find((pp) => pp.slug === pos.slug);
    if (!x) continue;
    if (!pos.gid) pos.gid = meta.id;
    if (!pos.player) pos.player = pl.name;
    if (!pos.stat) pos.stat = x.stat;
    if (pos.line == null && x.line != null) pos.line = x.line;
    if (!pos.game) pos.game = meta.short || ((meta.away && meta.away.abbr && meta.home && meta.home.abbr) ? `${meta.away.abbr} @ ${meta.home.abbr}` : '');
    if (!pos.state) pos.state = meta.state;
    if (!pos.detail) pos.detail = meta.detail;
    if (pos.cur == null && pl.stats && x.stat && pl.stats[x.stat] != null) pos.cur = pl.stats[x.stat];
    if (pos.bid == null && x.bid != null) pos.bid = +x.bid;
    if (pos.ask == null && x.ask != null) pos.ask = +x.ask;
    return true;
  }
  return false;
}

// After a restart, accountView may return open positions with no gid/player/stat because
// tracked + detailCache have not warmed. Fetch live and pre-game details (same path as
// lookupBook: /api/game/:id → gameDetailCached) and re-resolve those slugs before exits
// evaluate, so a late-game take-profit or status cut can fire on this pass. Finished
// (post) games are left unresolved. Errors are caught and logged; no trigger/limit changes.
async function warmupUnindexedPositions(positions, gamesById) {
  const need = (positions || []).filter((p) => p && p.slug && !p.gid);
  if (!need.length) return { resolved: 0, calls: 0, needed: 0 };
  const openGames = [];
  for (const g of (gamesById && gamesById.values && gamesById.values()) || []) {
    if (gameIsOpen(g) && g.id != null) openGames.push(g);
  }
  // Live games first: take-profit-late and status cuts only matter there.
  openGames.sort((a, b) => Number(b.state === 'in') - Number(a.state === 'in'));
  const unresolved = new Set(need.map((p) => p.slug));
  let calls = 0;
  let resolved = 0;
  for (const g of openGames) {
    if (!unresolved.size) break;
    if (calls >= EXIT_WARMUP_MAX_CALLS) {
      log(`EXIT warmup: max ${EXIT_WARMUP_MAX_CALLS} game fetches reached; ${unresolved.size} position(s) still unindexed`);
      break;
    }
    calls += 1;
    let detail = null;
    try {
      detail = await api(`/api/game/${g.id}`);
    } catch (e) {
      log(`EXIT warmup fetch failed ${g.id}: ${e.message}`);
      continue;
    }
    for (const pos of need) {
      if (!unresolved.has(pos.slug)) continue;
      if (applyGameDetail(pos, detail)) {
        unresolved.delete(pos.slug);
        resolved += 1;
      }
    }
  }
  log(`EXIT warmup: resolved ${resolved}/${need.length} unindexed position(s) after ${calls} game fetch(es)`);
  return { resolved, calls, needed: need.length };
}

async function evaluateExits(L, gamesById, limits, { dry } = {}) {
  const tag = dry ? 'EXIT-DRY' : 'EXIT';
  if (!limits || !limits.exitsEnabled) {
    log(`${tag}: exitsEnabled is off; skipping`);
    return;
  }
  let picks;
  try {
    picks = await api('/api/picks?refresh=1');
  } catch (e) {
    log(`${tag} abort: picks ${e.message}`);
    return;
  }
  const positions = ((picks.account && picks.account.positions) || []).filter((p) => p.qty > 0 && !p.expired);
  let exitGames = gamesById;
  try {
    const nbaGames = ((await api('/api/games?sport=nba')).games) || [];
    if (nbaGames.length) {
      exitGames = new Map(gamesById);
      for (const [k, v] of gameMap(nbaGames)) exitGames.set(k, v);
    }
  } catch (e) { log(`EXIT NBA slate fetch failed: ${e.message}`); }
  try { await warmupUnindexedPositions(positions, exitGames); } catch (e) { log(`EXIT warmup failed: ${e.message}`); }
  log(`${tag} evaluating ${positions.length} open position(s); amosMode=${limits.exitsAmosMode} exitsToday=${limits.exitsToday || 0}/${limits.maxExitsPerDay || 20}`);

  // Working exit already open for a slug? Don't stack another.
  let open = [];
  try { open = (await api('/api/orders')).orders || []; } catch {}
  const workingSell = new Set();
  for (const o of open) {
    if (isWorkingExit(o, 'yes') || isWorkingExit(o, 'no')) {
      const leaves = o.leavesQuantity != null ? +o.leavesQuantity : +o.quantity;
      if (leaves > 0) workingSell.add(o.marketSlug);
    }
  }

  const alerts = loadAskAlerts();
  const exitRowsById = new Map();
  for (const row of loadExitLedger()) if (row && row.orderId) exitRowsById.set(row.orderId, row);
  let exitsPlaced = 0;
  const proposed = [];
  for (const pos of positions) {
    if (OWNER.ownerOfPosition(pos) === 'Arb') continue; // Arb locks are held to settlement: never exit, re-post or count them
    applyExitState(pos);
    const book = await lookupBook(pos, exitGames);
    let decision = decideExit(pos, book);
    const by = pos.by || OWNER.ownerOfPosition(pos) || 'Amos';
    pos.by = by;
    if (pos.freeRolled && decision && decision.peakBid != null) persistDecisionState(pos, decision);
    let qty = exitSendQty(decision, null, pos.qty);
    let repost = null;
    const pending = pendingPartialExit(L, exitRowsById, pos);
    if (pending) {
      const reposts = repostCount(L, pos.slug);
      const rp = decideRepost(pending, pos, book, decision, reposts);
      log(`${tag} PARTIAL ${pos.player} ${pos.stat} ${pos.line}+ prior exit ${pending.rec.orderId} ${pending.rule} filled ${pending.fillQty}/${pending.qty} → ${rp.action === 'repost' ? `REPOST ${rp.kind} qty=${rp.qty} @ ${rp.decision.price}` : `no repost (${rp.reason})`}`);
      if (rp.action === 'repost') {
        decision = rp.decision;
        qty = rp.qty;
        repost = { of: pending.rec.orderId, n: reposts + 1, kind: rp.kind, pending };
      } else if (rp.markHandled && !dry) {
        pending.rec.repostHandled = rp.reason;
        saveLedger(L);
      }
    }
    const fairTxt = book.fair != null ? (+book.fair).toFixed(3) : 'n/a';
    log(`${tag} ${by} ${pos.side && pos.side.toUpperCase()} ${pos.player} ${pos.stat} ${pos.line}+ ${pos.game || ''} qty=${pos.qty} entry=${pos.avg != null ? money(pos.avg) : 'n/a'} bid=${book.bid != null ? money(book.bid) : 'n/a'} fair=${fairTxt} cur=${book.cur != null ? book.cur : pos.cur} → ${decision.decision}${decision.rule ? ' ' + decision.rule : ''} (${decision.reason})`);

    if (dry) {
      if (decision.decision === 'SELL') {
        proposed.push({ pos, decision, qty, by });
      }
      continue;
    }
    if (decision.decision !== 'SELL') continue;
    if (workingSell.has(pos.slug)) {
      log(`EXIT skip ${pos.player}: already has a working sell`);
      continue;
    }
    if ((limits.exitsToday || 0) + exitsPlaced >= (limits.maxExitsPerDay || 20)) {
      log('EXIT daily cap reached; stopping');
      break;
    }

    if (by === 'Amos' && limits.exitsAmosMode === 'ask') {
      const last = alerts[pos.slug] || 0;
      if (Date.now() - last < ASK_COOLDOWN_MS) {
        log(`EXIT ASK skipped (cooldown) ${pos.player}`);
        continue;
      }
      alerts[pos.slug] = Date.now();
      saveAskAlerts(alerts);
      await notifyExit('ask', { ...pos, side: 'SELL', price: decision.price, qty, reason: decision.reason, rule: decision.rule, entry: decision.entry, by });
      log(`EXIT ASK (no sell) Amos ${pos.player} ${pos.stat} ${pos.line}+ @ ${decision.price} × ${qty}: ${decision.reason}`);
      continue;
    }

    const result = await placeExit(L, pos, decision, qty, { ...limits, exitsToday: (limits.exitsToday || 0) + exitsPlaced }, repost);
    if (result && result.placed) {
      // freeRolled / peakBid are set in reconcileFreeRoll only after the sell fills
      if (repost) { repost.pending.rec.repostHandled = `reposted as ${result.placed.orderId || 'n/a'}`; saveLedger(L); }
      exitsPlaced += 1;
      workingSell.add(pos.slug);
    }
  }

  if (dry) {
    const lines = [`No sells made. Would sell ${proposed.length} of ${positions.length} open positions next pass:`];
    for (const x of proposed) {
      lines.push(`• ${propName(x.pos)} (${whose(x.by)}): ${pnlText(exitPnl(x.decision.price, x.decision.entry, x.qty))}, ${plainReason(x.decision.rule, x.decision.reason)}`);
    }
    const body = lines.join('\n');
    log(`${tag} proposed ${proposed.length}; notifying (no sells)`);
    const topic = ntfyTopic();
    if (topic) {
      try {
        await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
          method: 'POST',
          body,
          headers: { Title: proposed.length ? 'DRY RUN - no sells made' : 'DRY RUN - nothing to sell', Tags: 'pause_button', Priority: '3' },
        });
      } catch (e) { log(`NTFY exit-dry failed: ${e.message}`); }
    }
  }
}

async function garyBeatClose(L, picksPayload) {
  const pickBySlug = new Map();
  for (const pk of picksPayload.picks || []) if (pk && pk.slug && !pickBySlug.has(pk.slug)) pickBySlug.set(pk.slug, pk);
  const rows = [];
  for (const rec of L.orders || []) {
    if (rec.kind === 'exit' || rec.side === 'SELL' || rec.side === 'no') continue;
    if (rec.status === 'skipped' || rec.status === 'cancelled') continue;
    const pk = pickBySlug.get(rec.slug);
    const close = pk && pk.close != null ? +pk.close : null;
    const entryMid = pk && pk.entryMid != null ? +pk.entryMid : (rec.price != null ? +rec.price : null);
    if (close == null || entryMid == null || !Number.isFinite(close) || !Number.isFinite(entryMid)) continue;
    rows.push({ beat: close > entryMid, rec, close, entryMid });
  }
  return { n: rows.length, beat: rows.filter(r => r.beat).length };
}

async function runSafetyAlarms(L, limits) {
  const restarts = countSupervisorRestarts(10 * 60 * 1000);
  if (restarts > 3) {
    await triggerHalt(`Crash loop: supervisor restarts ${restarts} times in 10 min`);
  }
  try {
    const picksPayload = await api('/api/picks');
    const { n, beat } = await garyBeatClose(L, picksPayload);
    if (n >= 25 && n && (beat / n) < 0.40) {
      await triggerHalt(`Beat-the-close ${beat} of ${n} graded Gary picks (${((beat / n) * 100).toFixed(1)}%) is under 40%`);
    }
  } catch (e) {
    log(`safety CLV check failed: ${e.message}`);
  }
}

let exitsDryDone = false;

async function pass() {
  log('PASS start');
  let limits, gamesPayload, topPayload;
  try {
    limits = await api('/api/limits');
  } catch (e) {
    log(`PASS abort: limits ${e.message}`);
    return;
  }
  LAST_LIMITS = limits;
  if (limits.minPrice != null && limits.maxPrice != null) BAND = { min: +limits.minPrice, max: +limits.maxPrice };
  else log('WARN /api/limits has no minPrice/maxPrice; using fallback band 0.20-0.80');
  REQUIRE_BOOK_AGREE = limits.requireBookAgree !== false;
  NO_BUYS_ON = limits.noBuysEnabled === true;
  const liveOn = !!limits.liveEnabled && readAutobetLiveEnabled();
  const liveMin = Number.isFinite(+limits.liveMinScore) ? +limits.liveMinScore : LIVE_MIN_DEFAULT;
  const preMin = Number.isFinite(+limits.minScore) ? +limits.minScore : MIN_SCORE;
  const abFloor = readAutobetMinScore();
  log(`LIMITS total ${limits.spentTotal}/${limits.totalBudgetUsd} daily ${limits.spentToday}/${limits.dailyCapUsd} maxOrder=${limits.maxOrderUsd} minScore=${preMin} liveEnabled=${!!limits.liveEnabled} autobetLive=${readAutobetLiveEnabled()} autobetBuys=${readAutobetBuysEnabled()} liveMinScore=${liveMin} autobetMin=${abFloor.ok ? abFloor.min : 'MISSING'} requireBookAgree=${REQUIRE_BOOK_AGREE} noBuysEnabled=${NO_BUYS_ON} ordersToday=${limits.ordersToday}`);

  try {
    gamesPayload = await api('/api/games');
  } catch (e) {
    log(`PASS abort: games ${e.message}`);
    return;
  }
  const games = gamesPayload.games || [];
  LAST_GAMES = games;
  const gamesById = gameMap(games);
  const L = loadLedger();
  ensureNoBuysOff(L);

  if (DRY_ONCE) log('DRY-ONCE: no cancels, no exits placed, no buys placed');
  else { try { await resolvePendingPlaces(L); } catch (e) { log(`PENDING-CHECK error: ${e.message}`); } await cancelDue(L, gamesById); }

  if (!DRY_ONCE) {
    try { await notifyFilledExits(L); }
    catch (e) { log(`EXIT FILL notify failed: ${e.message}`); }
  }

  // Exits run even when the buy cap is hit. First process start: dry-evaluate every position, then live.
  try {
    const dry = DRY_ONCE || !exitsDryDone;
    await evaluateExits(L, gamesById, limits, { dry });
    if (dry && !DRY_ONCE) {
      exitsDryDone = true;
      log('EXIT-DRY complete; live sells wait for the next pass');
    }
  } catch (e) {
    log(`EXIT ERROR: ${e.message}`);
    recordError(L, `EXIT ERROR: ${e.message}`);
  }

  await runSafetyAlarms(L, limits);

  // Master pause (Mac /api/pause): after cancels and exits, before any new buys.
  // Unreachable Mac → continue normally (logged inside checkMasterPause).
  const masterPause = await checkMasterPause();
  if (shouldSkipBuysForMasterPause(masterPause)) {
    log('[skip] master pause active on Mac (/api/pause returned paused=true): no new buy orders this pass; cancels and exits still ran.');
    log('PASS end');
    return;
  }

  if (!readAutobetBuysEnabled()) {
    log('[skip] autobet.buysEnabled is false: no new buy orders this pass; cancels and exits still ran.');
    log('PASS end');
    return;
  }

  // [auditfix B3] Fail closed on corrupt state files: never treat an unreadable ledger as "nothing spent / nothing bought".
  const corruptWhy = corruptStateReason(L, limits);
  if (corruptWhy) {
    log(`[skip] ${corruptWhy}: no new buy orders this pass; cancels and exits still ran.`);
    log('PASS end');
    return;
  }

  // [guard] a missing limit or score threshold means no buys this pass (no default fill-in).
  const limMissing = ['dailyCapUsd', 'spentToday', 'totalBudgetUsd', 'spentTotal', 'maxOrderUsd', 'minPrice', 'maxPrice'].filter((k) => limits[k] == null || !Number.isFinite(+limits[k]));
  if (!(+limits.minScore > 0)) limMissing.push('minScore');
  if (!(+limits.liveMinScore > 0)) limMissing.push('liveMinScore');
  if (limMissing.length) {
    log(`[skip] missing limits ${limMissing.join(',')}: no new buy orders this pass; cancels and exits still ran.`);
    log('PASS end');
    return;
  }
  const abMin = readAutobetMinScore();
  if (!abMin.ok) {
    log(`[skip] ${abMin.reason}: no new buy orders this pass; cancels and exits still ran.`);
    log('PASS end');
    return;
  }
  const remainingDaily = money((+limits.dailyCapUsd || 0) - (+limits.spentToday || 0));
  const remainingTotal = money((+limits.totalBudgetUsd || 0) - (+limits.spentTotal || 0));
  if (isBuyHalted()) {
    const h = readHalt();
    log(`HALTED: no new buy orders (${h && h.reason}). Cancels and exits still ran.`);
    log('PASS end');
    return;
  }
  // [watchdog] daily loss stop: board's watchdog writes nfl-live/data/stop-gary.json when Gary's settled losses today reach $10.
  try { const st = JSON.parse(fs.readFileSync(path.join(__dirname, 'nfl-live', 'data', 'stop-gary.json'), 'utf8')); if (st.day === dayKey()) { log(`STOPPED: ${st.reason}. No new buys today; exits still run.`); log('PASS end'); return; } } catch {}
  if (remainingDaily < 0.01 || remainingTotal < 0.01) {
    log(`CAP reached (remaining daily=$${remainingDaily.toFixed(2)} total=$${remainingTotal.toFixed(2)}). No new buy orders this pass; cancels and exits still ran.`);
    log('PASS end');
    return;
  }

  try {
    topPayload = await api('/api/top');
  } catch (e) {
    log(`PASS abort: top ${e.message}`);
    return;
  }
  const top = topPayload.top || [];
  const eligibleIds = new Set(games.filter(eligibleGame).map((g) => String(g.id)));
  const eligibleList = games.filter(eligibleGame).map((g) => `${g.short}:${g.state}`).join(', ') || '(none)';
  log(`ELIGIBLE games (${eligibleIds.size}): ${eligibleList}; top plays=${top.length}`);

  const { queue, yes: nYes, no: nNo } = buyQueue(top, gamesById, L, limits);
  log(`CANDIDATES yes=${nYes} no=${nNo} (noBuysEnabled=${NO_BUYS_ON})` + (lightChecks ? ` light checks since last pass=${lightChecks} (triggers ${lightTriggers})` : ''));
  lightChecks = 0; lightTriggers = 0;
  for (const p of queue) {
    const d = decideEntry(p, limits);
    markFlag(p, 'pass', d);
    log(`  consider ${p.side.toUpperCase()} ${p.player} ${p.stat} ${p.line}+ ${p.game} score=${p.score} cost=${p.cost} limit=${p.limit} why=${(p.why || []).join('|')} entry=${d.mode}@${d.price}`);
  }

  let capHit = false;
  if (!readAutobetBuysEnabled()) {
    log('[skip] autobet.buysEnabled is false: no new buy orders this pass; cancels and exits still ran.');
  }
  for (const play of queue) {
    if (!readAutobetBuysEnabled()) break;
    if (capHit) break;
    if (alreadyOrderedToday(L, play.slug, play.side)) continue;
    // Re-check live game state; skip if it left eligibility (e.g. became post).
    const g = gamesById.get(String(play.gid));
    // Refresh this game's state from the in-memory map; if kickoff happened mid-pass, still eligible if live.
    if (g && g.state === 'post') {
      log(`SKIP ${play.player} game already final`);
      continue;
    }
    if (g && !eligibleGame(g) && g.state !== 'in') {
      log(`SKIP ${play.player} game no longer eligible (${g.short} ${g.state})`);
      continue;
    }
    if (play.frozen) {
      log(`SKIP ${play.player} frozen`);
      continue;
    }
    const mkt = allowAutobetMarket(play);
    if (!mkt.allow) { log(mkt.reason); continue; }
    const liveNow = playIsLive(play, g) || (g && g.state === 'in');
    if (liveNow && !liveOn) {
      log(`SKIP ${play.player} live betting is off`);
      continue;
    }
    if (!scoreGate(play.score, abMin.min).allow) {
      log(`SKIP score ${play.score} below min ${abMin.min}`);
      continue;
    }
    if (play.side === 'no' && !NO_BUYS_ON) {
      log('SKIP NO play: noBuysEnabled is off');
      continue;
    }
    if (orderedOtherSideToday(L, play.slug, play.side)) continue;
    if (missingBookAgree(play, liveNow)) {
      log(`SKIP no sportsbook confirmation ${play.player} @ ${entryPrice(play)} (requireBookAgree pre-game, bookAgree=${play.bookAgree})`);
      continue;
    }
    const miss = missingInput(play, g);
    if (miss) { log(`[skip] missing ${miss} ${play.slug}`); continue; }
    if (DRY_ONCE) { log(`DRY would place ${play.side.toUpperCase()} ${play.player} ${play.stat} ${play.line}+ @ ${decideEntry(play, limits).price} (${decideEntry(play, limits).mode}) score=${play.score} extreme=${play.extreme} bookAgree=${play.bookAgree}`); continue; }
    const result = await placePlay(L, play, g || { state: play.state, id: play.gid });
    if (result && result.capHit) {
      capHit = true;
      log(`CAP hit during place: ${result.error}. Stopping new orders for this pass.`);
      break;
    }
    if (result && result.unconfirmed) { log('PLACE unconfirmed: stopping new orders for this pass until it is resolved.'); break; }
    // Refresh limits after a successful place so we don't overshoot.
    if (result && result.placed) {
      try {
        const lim = await api('/api/limits');
        const rd = money((+lim.dailyCapUsd || 0) - (+lim.spentToday || 0));
        const rt = money((+lim.totalBudgetUsd || 0) - (+lim.spentTotal || 0));
        log(`LIMITS now daily ${lim.spentToday}/${lim.dailyCapUsd} total ${lim.spentTotal}/${lim.totalBudgetUsd}`);
        if (rd < 0.01 || rt < 0.01) {
          log('CAP reached after place. Stopping new orders.');
          break;
        }
      } catch (e) {
        log(`limits refresh failed: ${e.message}`);
      }
    }
  }
  log('PASS end');
}

// Buy candidates, same gates as before (score/live/held/side/eligible game/injury/once a day/one side/band/books),
// except strong plays are checked at the ask (decideEntry) instead of bid+1c. quiet: no SKIP lines (light check).
function buyQueue(top, gamesById, L, limits, { quiet, masterPaused } = {}) {
  const skip = quiet ? () => {} : log;
  if (masterPaused) {
    return { queue: [], yes: 0, no: 0 };
  }
  if (corruptStateReason(L, limits)) return { queue: [], yes: 0, no: 0 }; // [auditfix B3]
  if (!readAutobetBuysEnabled()) {
    return { queue: [], yes: 0, no: 0 };
  }
  const liveOn = !!limits.liveEnabled && readAutobetLiveEnabled();
  const abMin = readAutobetMinScore();
  const eligibleIds = new Set([...gamesById.values()].filter(eligibleGame).map((g) => String(g.id)));
  const cands = (top || [])
    .filter((p) => {
      const g = gamesById.get(String(p.gid));
      const live = playIsLive(p, g);
      if (live && !liveOn) { skip(`SKIP ${p.player} live betting is off`); return false; }
      if (p.frozen) return false;
      const mkt = allowAutobetMarket(p);
      if (!mkt.allow) { skip(mkt.reason); return false; }
      if (!abMin.ok) return false;
      if (!scoreGate(p.score, abMin.min).allow) {
        if (p.score != null && Number.isFinite(+p.score)) skip(`SKIP score ${p.score} below min ${abMin.min}`);
        return false;
      }
      return true;
    })
    .filter((p) => p.held == null)
    .filter((p) => p.side === 'yes' || (p.side === 'no' && NO_BUYS_ON))
    .filter((p) => eligibleIds.has(String(p.gid)))
    .filter((p) => { const m = missingInput(p, gamesById.get(String(p.gid))); if (m) { skip(`[skip] missing ${m} ${p.slug}`); return false; } return true; })
    .filter((p) => !skipWhy(p.why))
    .filter((p) => !alreadyOrderedToday(L, p.slug, p.side))
    .filter((p) => !orderedOtherSideToday(L, p.slug, p.side));

  const inBand = [];
  for (const p of cands) {
    if (isStrong(p)) {
      const d = decideEntry(p, limits);
      if (d.skip) {
        skip(`SKIP ask-take ${p.side.toUpperCase()} ${p.player} ${p.stat} ${p.line}+ score=${p.score}: ${d.reason}`);
        continue;
      }
    } else {
      const d = decideEntry(p, limits); // [auditfix B5] band (no book exception) + EV after fee at bid+1
      if (d.skip) {
        skip(`SKIP bid+1 ${p.side.toUpperCase()} ${p.player} ${p.stat} ${p.line}+ score=${p.score}: ${d.reason}`);
        continue;
      }
    }
    if (missingBookAgree(p, playIsLive(p, gamesById.get(String(p.gid))))) {
      skip(`SKIP no sportsbook confirmation ${p.player} @ ${entryPrice(p)} (requireBookAgree pre-game, bookAgree=${p.bookAgree})`);
      continue;
    }
    inBand.push(p);
  }
  const yes = inBand.filter((p) => p.side === 'yes');
  const no = NO_BUYS_ON ? inBand.filter((p) => p.side === 'no') : [];
  return { queue: [...yes, ...no].sort(queueOrder), yes: yes.length, no: no.length };
}

// ---- light loop: GET /api/top every 20s between full passes while a game is live or within 3h ----
// Uses the limits/games from the last full pass and the local ledger. No /api/orders, /api/picks, /api/limits,
// no Polymarket account reads, no Odds API calls of its own (books are cached server-side per oddsRefreshMin).
let LAST_LIMITS = null, LAST_GAMES = null, lightChecks = 0, lightTriggers = 0;
function lightLoopActive() {
  if (DRY_ONCE || !LAST_LIMITS || !Array.isArray(LAST_GAMES)) return false;
  if (!readAutobetBuysEnabled()) return false;
  if (!LAST_GAMES.some(eligibleGame)) return false; // nothing live or within 3h of kickoff
  if (isBuyHalted()) return false;
  const rd = money((+LAST_LIMITS.dailyCapUsd || 0) - (+LAST_LIMITS.spentToday || 0));
  const rt = money((+LAST_LIMITS.totalBudgetUsd || 0) - (+LAST_LIMITS.spentTotal || 0));
  return rd >= 0.01 && rt >= 0.01;
}
async function lightCheck() {
  lightChecks++;
  let top;
  try { top = (await api('/api/top')).top || []; } catch (e) { log(`LIGHT /api/top failed: ${e.message}`); return { trigger: false, error: e.message }; }
  const { queue } = buyQueue(top, gameMap(LAST_GAMES), loadLedger(), LAST_LIMITS, { quiet: true });
  const F = loadFlags();
  const fresh = queue.filter((p) => !F[playKey(p)]);
  if (!fresh.length) return { trigger: false, eligible: queue.length };
  for (const p of fresh) markFlag(p, 'light', decideEntry(p, LAST_LIMITS));
  lightTriggers++;
  log(`LIGHT new eligible play(s): ${fresh.map((p) => `${p.side.toUpperCase()} ${p.player} ${p.stat} ${p.line}+ score=${p.score}`).join('; ')} -> full pass now`);
  return { trigger: true, fresh };
}
async function waitForNextPass() {
  const due = Date.now() + INTERVAL_MS;
  if (!lightLoopActive()) {
    log(`Sleeping ${INTERVAL_MS / 1000}s until next pass`);
    await sleep(INTERVAL_MS);
    return 'interval';
  }
  log(`Sleeping ${INTERVAL_MS / 1000}s until next pass (light /api/top check every ${LIGHT_MS / 1000}s)`);
  for (;;) {
    const left = due - Date.now();
    if (left <= 0) return 'interval';
    await sleep(Math.min(LIGHT_MS, left));
    if (due - Date.now() < Math.min(2000, LIGHT_MS / 2)) return 'interval'; // full pass is due anyway
    if (!lightLoopActive()) continue;
    const r = await lightCheck();
    if (r.trigger) return 'light';
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForServer(maxMs) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      await api('/api/limits');
      return true;
    } catch {
      await sleep(2000);
    }
  }
  return false;
}

async function main() {
  log('autobet loop starting (every 1 min while a game is live or within 3h of kickoff, idle otherwise; MNF/TNF included)');
  if (!(await waitForServer(120000))) {
    log('FATAL: board at 127.0.0.1:8787 not reachable');
    process.exit(1);
  }
  // Seed the existing $1 test order so we don't duplicate it and so unfilled remainder cancels at kickoff.
  const L = loadLedger();
  ensureNoBuysOff(L);
  const testSlug = 'astatc-nfl-pit-phi-2026-11-22-pcmp-aarrod-gte22';
  if (!L.orders.some((o) => o.orderId === 'DWMXRYEG14F1' || o.slug === testSlug)) {
    L.orders.push({
      t: Date.parse('2026-11-22T17:54:20.602Z'),
      day: '2026-11-22',
      slug: testSlug,
      side: 'yes',
      player: 'Aaron Rodgers',
      stat: 'cmp',
      line: 22,
      game: 'PIT @ PHI',
      gid: '401873076',
      score: null,
      price: 0.16,
      qty: 6,
      cost: 0.96,
      kind: 'pre',
      gameStateAtPlace: 'pre',
      orderId: 'DWMXRYEG14F1',
      intent: 'ORDER_INTENT_BUY_LONG',
      status: 'placed',
      note: 'manual $1 test order, seeded so autobet does not duplicate and cancels unfilled at kickoff',
    });
    saveLedger(L);
    log('Seeded ledger with test order DWMXRYEG14F1');
  }

  if (DRY_ONCE) {
    try { await pass(); } catch (e) { log(`DRY PASS ERROR: ${e.message}`); try { recordError(loadLedger(), `DRY PASS ERROR: ${e.message}`); } catch {} process.exit(1); }
    log('DRY-ONCE complete; exiting');
    process.exit(0);
  }
  let firstPass = true; // after every (re)start the first pass always runs (exits dry-evaluate), idle or not
  let wasIdle = false, lastIdleUntil = null;
  for (;;) {
    let plan = null;
    if (!firstPass) {
      try { plan = await idlePlan(); } catch (e) { log(`IDLE check failed (${e.message}); running a normal pass`); plan = null; }
    }
    if (plan && plan.mode === 'idle') {
      const until = plan.next ? IDLE.fmtCT(plan.next.at) : 'schedule update';
      if (!wasIdle || until !== lastIdleUntil) {
        log(`IDLE until ${until}` + (plan.next ? ` (next kickoff ${plan.next.game.short || plan.next.game.id} ${IDLE.fmtCT(plan.next.kickoff)})` : '') + `; ${plan.reason}; re-checking /api/games every ${Math.round(IDLE.IDLE_RECHECK_MS / 60000)} min`);
      }
      wasIdle = true; lastIdleUntil = until;
      try { await maybeSendRecap(); } catch (e) { log(`RECAP ERROR: ${e.message}`); try { recordError(loadLedger(), `RECAP ERROR: ${e.message}`); } catch {} }
      await sleep(plan.sleepMs);
      continue;
    }
    if (wasIdle) log(`RESUME 1-min loop (${plan ? plan.reason : 'idle check unavailable'})`);
    wasIdle = false; lastIdleUntil = null; firstPass = false;
    try {
      await pass();
    } catch (e) {
      log(`PASS ERROR: ${e.message}`);
      try { recordError(loadLedger(), `PASS ERROR: ${e.message}`); } catch {}
    }
    try {
      await maybeSendRecap();
    } catch (e) {
      log(`RECAP ERROR: ${e.message}`);
      try { recordError(loadLedger(), `RECAP ERROR: ${e.message}`); } catch {}
    }
    // Going idle right after this pass (e.g. the post-restart pass on an off day)? Skip the 1-min sleep.
    let peek = null;
    try { peek = await idlePlan(); } catch { peek = null; }
    if (peek && peek.mode === 'idle') continue;
    await waitForNextPass();
  }
}

// ---- idle mode (no NFL game live or within 3h of kickoff; NBA wakes only for live+open position, exits only) ----
let lastActiveAt = 0;
// Gary orders that autobet may still have to cancel (10-min live/exit rule) or alert on: keep the loop active for them.
function pendingGaryOrders(L, now = Date.now()) {
  return (L.orders || []).filter((o) => o && ((o.orderId && ['placed', 'partial', 'open'].includes(o.status)
    && (o.kind === 'live' || o.kind === 'exit')) || (!o.orderId && (o.status === 'pending' || o.status === 'unconfirmed'))) && now - (+o.t || 0) < 6 * 60 * 60 * 1000).length;
}
function msUntilRecapCheck(now = Date.now()) {
  if (readLastRecapDay() === chicagoParts(now).day) return null;
  const p = chicagoParts(now);
  const ms = ((23 * 60 + 45) - (p.hour * 60 + p.minute)) * 60000 - p.second * 1000 + 30000; // wake ~23:45:30 CT
  return ms > 0 ? ms : null;
}
async function idlePlan() {
  const now = Date.now();
  const games = (await api('/api/games')).games || [];
  let nbaGames = [], positions = [], positionsKnown = false;
  try { nbaGames = (await api('/api/games?sport=nba')).games || []; } catch { nbaGames = []; }
  try {
    const picks = await api('/api/picks');
    positions = (picks.account && picks.account.positions) || [];
    positionsKnown = true;
  } catch { positionsKnown = false; } // unread positions + a live NBA game: fail-open for exits
  const nba = IDLE.nbaExitWake(nbaGames, positions, now, { positionsKnown });
  if (IDLE.slateState(games, now).active || nba.active) lastActiveAt = now;
  let pendingOrders = 0;
  try { pendingOrders = pendingGaryOrders(loadLedger(), now); } catch { pendingOrders = 1; } // unreadable ledger: stay active
  return IDLE.autobetPlan(games, now, { lastActiveAt, pendingOrders, recapWakeMs: msUntilRecapCheck(now), nbaWake: nba.active, nbaWakeReason: nba.reason, nbaNextKickoff: nba.nextHeldKickoff });
}

process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
process.on('SIGINT', () => { log('SIGINT'); process.exit(0); });
process.on('uncaughtException', (e) => { log(`uncaughtException ${e.message}`); process.exit(1); });
process.on('unhandledRejection', (e) => { log(`unhandledRejection ${e && e.message ? e.message : e}`); process.exit(1); });

async function recapCli() {
  if (!(await waitForServer(120000))) {
    console.error('board at 127.0.0.1:8787 not reachable');
    process.exit(1);
  }
  const rec = await buildRecap();
  console.log(rec.text);
  log(`RECAP generated shouldSend=${rec.shouldSend} reason=${rec.reason}`);
  if (process.argv.includes('--recap-send')) {
    await sendRecapNtfy(rec.text, { recordDay: null });
  }
}

if (require.main !== module) {
  // Test hook only (offline unit tests require a sandboxed copy); prod never takes this branch.
  module.exports = { resolvePendingPlaces, findPlacedOrder, matchOpenOrder, placeErrorAmbiguous, scoreGate, readAutobetMinScore, readAutobetLiveEnabled, readAutobetBuysEnabled, allowAutobetMarket, decideEntry, sideAsk, isStrong, buyQueue, placePlay, cancelDue, lightLoopActive, lightCheck, waitForNextPass, markFlag, playKey, loadFlags, decideExit, feePerContract, freeRollQty, isArbPosition, isPolymarketPosition, applyExitState, persistDecisionState, exitSendQty, exitChunk, reconcileFreeRoll, getExitState, setExitState, checkMasterPause, shouldSkipBuysForMasterPause, pauseProxyUrl, tsHttpGet, rulesCheck, outsidePriceBand, loadLedger, saveLedger, atomicWriteJSON, corruptStateReason, fetchOrderById, pass,
    _set(o) { if ('recoverWaitMs' in o) RECOVER_WAIT_MS = o.recoverWaitMs; if ('limits' in o) LAST_LIMITS = o.limits; if ('games' in o) LAST_GAMES = o.games; if ('noBuys' in o) NO_BUYS_ON = o.noBuys; if ('requireBooks' in o) REQUIRE_BOOK_AGREE = o.requireBooks; if (o.band) BAND = o.band; if ('exitStatePath' in o) { EXIT_STATE_PATH = o.exitStatePath; EXIT_STATE = null; } if ('exitState' in o) EXIT_STATE = o.exitState; } };
} else if (process.argv.includes('--recap-print') || process.argv.includes('--recap-send')) {
  recapCli().catch((e) => { console.error(e.message); process.exit(1); });
} else {
  main();
}
