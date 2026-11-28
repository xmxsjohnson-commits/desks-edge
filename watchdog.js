'use strict';
// watchdog.js: runs inside the Mac board every 5 min. Watches money and links, never trades.
//  - Loss stops (settled losses today, Chicago day): Gary $10 (alert + tells Gary's box to stop if it supports it), Arb $5 (halts the arb bot), You $20 (warning only)
//  - Arb: marks locks settled when their market has a result (frees "max open")
//  - Links: Gary sync / prod Results link down 15+ min -> LINK DOWN
//  - Gary watch: prod autobet hasn't checked in during a game window -> GARY QUIET (needs prod /api/autobet-status)
//  - Nightly recap 11:50 PM CT for You / Gary / Arb (code, so it still arrives if Gary's Grok credits run out)
// Two machines run this. The LOGGER (prod, viewerMode off) owns money: loss stops, arb settlement, recap.
// The VIEWER (Amos's Mac, viewerMode on) only watches what prod can't see about itself: the links to prod and Gary's heartbeat.
// So every alert fires once, from one machine.
// Same alert style as everything else (notify-style.js). Each alert fires at most once per day per reason.
const fs = require('fs');
const path = require('path');
const STY = require('./notify-style');
const FILE = path.join(__dirname, 'data', 'watchdog.json');
const LIMITS = { gary: 10, arb: 5, amos: 20 }; // dollars of settled loss per day (Amos approved "use yours" 2026-11-25)
const chiDay = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const chiHM = (t = Date.now()) => new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour12: false, hour: '2-digit', minute: '2-digit' });
function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return { sent: {}, since: {} }; } }
function save(s) { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(s)); } catch {} }
const $ = v => (v < 0 ? '−$' : '+$') + Math.abs(v).toFixed(2);

const state = { t: 0, checks: [] };
async function once(H) {
  const W = load(), day = chiDay(), checks = [];
  const fire = async (key, opts) => { const k = day + '|' + key; if (W.sent[k]) return; W.sent[k] = Date.now(); await STY.send(opts).catch(() => {}); };
  const downFor = (key, ok) => { if (ok) { delete W.since[key]; return 0; } W.since[key] = W.since[key] || Date.now(); return Date.now() - W.since[key]; };

  // ---- today's settled P&L per owner (Polymarket account, tagged by owner) ----
  const viewer = (() => { try { return !!JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')).viewerMode; } catch { return false; } })();
  if (!viewer) { // ===== money checks: logger (prod) only =====
  let acct = null; try { acct = await H.account(); } catch {}
  const tm = x => typeof x.time === 'number' ? x.time : Date.parse(x.time);
  // [auditfix2 B9] P&L comes from the FULL snapshot (up to 500 activities, H.pnlTrades), not the 150-row slice the UI gets
  // (a busy day, e.g. Thanksgiving's 128 trades, dropped its earliest settled losses). If the account can't be read the answer is
  // "unknown", never $0: during a game window that stops Gary's new buys (transient stop flag, cleared when the account reads again).
  let full = null; try { full = H.pnlTrades ? await H.pnlTrades() : null; } catch (e) { full = { ok: false, error: e.message }; }
  const src = full && full.ok ? full.trades : (full ? [] : (acct?.trades || []));
  const readable = full ? !!full.ok : !!(acct && acct.connected !== false && !acct.error);
  const pnl = by => (src || []).filter(x => x.pnl != null && x.time && chiDay(tm(x)) === day && (x.by || 'Amos') === by).reduce((a, x) => a + x.pnl, 0);
  const truncated = !!(full && full.ok && full.trades.length >= 500 && full.trades.length && chiDay(tm(full.trades[full.trades.length - 1])) === day); // oldest returned activity is still today
  const g = pnl('Gary'), a = pnl('Amos');
  const LIVE = require('./arb-live');
  try { await LIVE.settleLocks(); } catch {}
  const arb = (() => { try { return LIVE.todayNumbers(day); } catch { return null; } })();

  checks.push({ name: 'Gary loss stop', ok: g > -LIMITS.gary, detail: `${$(g)} today (stop at −$${LIMITS.gary})` });
  // [auditfix2 B9] unreadable account during a game window => no new Gary buys (autobet reads data/stop-gary.json, day === today).
  const STOP_FILE = path.join(__dirname, 'data', 'stop-gary.json');
  const gameOn = (() => { try { return !!H.gameWindow(); } catch { return false; } })();
  if (!readable) {
    checks.push({ name: 'Gary account read', ok: !gameOn, detail: `account unreadable${full && full.error ? ' (' + String(full.error).slice(0, 80) + ')' : ''}${gameOn ? ': game window, Gary buys stopped' : ' (no game on)'}` });
    if (gameOn) {
      try { fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
        let cur = null; try { cur = JSON.parse(fs.readFileSync(STOP_FILE, 'utf8')); } catch {}
        if (!(cur && cur.day === day && !cur.unreadable)) fs.writeFileSync(STOP_FILE, JSON.stringify({ day, t: Date.now(), unreadable: true, reason: 'Gary account unreadable during a game window (daily loss stop cannot be checked)' })); } catch {}
      await fire('gary-acct-unreadable', { who: 'gary', verb: 'STOPPED', what: "can't read Gary's account", priority: 4, tab: 'results',
        line1: "The account read failed during a game, so the $10 loss stop can't be checked. No new Gary buys until it reads again.", line2: String(full && full.error || acct && acct.error || '').slice(0, 120) });
    }
  } else {
    // readable again: clear ONLY a transient unreadable stop (never a real loss stop)
    try { const cur = JSON.parse(fs.readFileSync(STOP_FILE, 'utf8')); if (cur && cur.unreadable === true && g > -LIMITS.gary) fs.unlinkSync(STOP_FILE); } catch {}
    if (truncated) checks.push({ name: 'Gary P&L window', ok: false, detail: '500 activities all reach back into today: loss total may be under-counted' });
  }
  if (readable && g <= -LIMITS.gary) { try { fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true }); fs.writeFileSync(path.join(__dirname, 'data', 'stop-gary.json'), JSON.stringify({ day, t: Date.now(), reason: `Daily loss stop: Gary ${$(g)} today (limit $${LIMITS.gary})` })); } catch {} } // autobet reads this and makes no new buys today
  if (readable && g <= -LIMITS.gary) await fire('stop-gary', { who: 'gary', verb: 'STOPPED', what: `Gary down ${$(g)} today`, priority: 5, tab: 'results',
    line1: `Gary's settled losses hit the $${LIMITS.gary} daily stop. Tell Gary: no new buys today.`, line2: 'Stop flag written: autobet makes no new buys today (if it reads data/stop-gary.json).' });
  checks.push({ name: 'Arb loss stop', ok: !arb || arb.loss > -LIMITS.arb, detail: arb ? `${$(arb.net)} net today · losses ${$(arb.loss)} (stop at −$${LIMITS.arb})` : 'no data' });
  if (arb && arb.loss <= -LIMITS.arb && !LIVE.halted()) { LIVE.halt(`Daily loss stop: arb losses ${$(arb.loss)} today (limit $${LIMITS.arb}).`, null);
    await fire('stop-arb', { who: 'arb', verb: 'ARB STOPPED', what: `down ${$(arb.loss)} today`, priority: 5, tab: 'arb',
      line1: 'Sell-backs cost more than the $5 daily stop. The arb bot is halted until you clear it.', line2: `${arb.unwound} sell-backs, ${arb.locks} locks today.` }); }
  checks.push({ name: 'Your loss warning', ok: a > -LIMITS.amos, detail: `${$(a)} today (warn at −$${LIMITS.amos})` });
  if (a <= -LIMITS.amos) await fire('warn-amos', { who: 'amos', verb: 'HEADS UP', what: `you're down ${$(a)} today`, priority: 4, tab: 'results',
    line1: `Your settled losses passed $${LIMITS.amos} today. Nothing is blocked, this is just a warning.` });

  // ---- nightly recap 11:50 PM CT (once) ----
  if (chiHM() >= '23:50') { const L = arb || { locks: 0, net: 0, missed: 0 };
    await fire('recap', { who: 'amos', verb: 'RECAP', what: `today ${$(a + g + L.net)}`, priority: 3, tab: 'results',
      line1: `You ${$(a)} · Gary ${$(g)} · Arb ${$(L.net)} (${L.locks} locks, ${L.missed} missed)`,
      line2: `Open bets: ${(acct?.positions || []).filter(p => p.qty > 0).length}`, why: checks.filter(c => !c.ok).map(c => '⚠ ' + c.name).join(' · ') }); }
  } // end money checks
  if (viewer) { // ===== link checks: viewer (Mac) only =====
  // ---- links ----
  const sync = H.garySync() || {}, syncDown = downFor('sync', sync.ok !== false);
  checks.push({ name: 'Gary → Mac sync', ok: syncDown < 15 * 60e3, detail: sync.ok === false ? `failing: ${sync.error}` : sync.t ? `ok ${chiHM(sync.t)}` : 'not run yet' });
  if (syncDown >= 15 * 60e3) await fire('link-sync', { who: 'gary', verb: 'LINK DOWN', what: "Gary's bets aren't syncing", priority: 4, tab: 'settings',
    line1: "The Mac can't read Gary's orders, so his bets may show as yours.", line2: String(sync.error || '').slice(0, 120) });
  const pk = H.picksProxy() || {}, pkDown = downFor('picks', pk.ok !== false);
  checks.push({ name: 'Prod Results link', ok: pkDown < 15 * 60e3, detail: pk.ok === false ? `failing: ${pk.error}` : pk.t ? `ok ${chiHM(pk.t)}` : 'not used yet' });
  if (pkDown >= 15 * 60e3) await fire('link-picks', { who: 'gary', verb: 'LINK DOWN', what: "Results can't reach Gary's board", priority: 4, tab: 'settings',
    line1: 'Your Results tab is showing old graded picks until it reconnects.', line2: String(pk.error || '').slice(0, 120) });

  // ---- Gary watch (prod autobet heartbeat; only during a game window) ----
  const hb = await H.garyStatus().catch(e => ({ error: e.message }));
  const active = H.gameWindow();
  if (hb && hb.lastPassAt) { const age = Date.now() - hb.lastPassAt, quiet = active && age > 10 * 60e3;
    checks.push({ name: 'Gary autobet', ok: !quiet, detail: `last check-in ${chiHM(hb.lastPassAt)}${hb.mode ? ' · ' + hb.mode : ''}` });
    if (quiet) await fire('gary-quiet', { who: 'gary', verb: 'GARY QUIET', what: `no check-in for ${Math.round(age / 60e3)} min`, priority: 4, tab: 'results',
      line1: "Games are on but Gary's autobet hasn't run. Restart it on his box.", line2: hb.mode ? `Last mode: ${hb.mode}` : '' }); }
  else checks.push({ name: 'Gary autobet', ok: true, detail: hb?.error ? `not reachable (${String(hb.error).slice(0, 60)})` : 'heartbeat not installed on prod yet' });

  } // end link checks

  for (const k of Object.keys(W.sent)) if (!k.startsWith(day) && Date.now() - W.sent[k] > 3 * 864e5) delete W.sent[k];
  save(W); Object.assign(state, { t: Date.now(), checks, limits: LIMITS });
  return state;
}
function start(H) { const tick = () => once(H).catch(e => console.warn('[watchdog]', e.message)); setTimeout(tick, 60e3); setInterval(tick, 5 * 60e3); }
module.exports = { start, once, state, LIMITS };
