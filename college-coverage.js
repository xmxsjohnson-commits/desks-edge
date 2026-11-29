'use strict';
// college-coverage.js: read-only coverage check. Usage: node college-coverage.js ncaaf.json ncaab.json   (saved Odds API h2h responses; makes NO odds calls)
// For each game: does it have a no-vig consensus (pWin), is it still pre-game, and does Polymarket US have a matching open moneyline (a venue price)?
// Only Polymarket public GETs (search + event), about 4/s. Writes nothing.
const fs = require('fs'), C = require('./college');
(async () => {
  const [fF, fB] = process.argv.slice(2), sets = [[C.SPORTS.ncaaf, fF], [C.SPORTS.ncaab, fB]], pm = C.makeDeps('').pm, now = Date.now();
  const day = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }), today = day(now), tomorrow = day(now + 24 * 3600e3), out = {};
  for (const [sp, f] of sets) for (const ev of JSON.parse(fs.readFileSync(f, 'utf8'))) {
    const d = day(ev.commence_time); if (d !== today && d !== tomorrow) continue;
    const a = (out[sp.name + ' ' + d] ||= { listed: 0, pregame: 0, pWin: 0, pWinPregame: 0, venuePregame: 0, pickableSides: 0, v2picks: 0 });
    a.listed++; const pre = Date.parse(ev.commence_time) > now, cons = C.consensus(ev); if (pre) a.pregame++; if (cons) { a.pWin++; if (pre) a.pWinPregame++; }
    if (pre && cons) { const v = await C.findVenue(ev, sp, pm, now); if (v) { a.venuePregame++; const s = C.sidesFor(ev, cons, { ...v, sport: sp.name, league: sp.name }); a.pickableSides += s.length; if (C.dedupe(s).some(p => p.v2pick)) a.v2picks++; } }
  }
  console.log(JSON.stringify({ asOf: new Date(now).toISOString(), today, tomorrow, coverage: out }, null, 1));
})();
