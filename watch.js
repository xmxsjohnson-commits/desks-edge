// Where a game is played + how Amos can watch it from Madison, Alabama (Huntsville TV market, Central time).
// Built from the ESPN scoreboard event (venue, broadcasts, geoBroadcasts). Shared by server.js (NFL) and nba.js.
const HSV = { CBS: 'WHNT 19', FOX: 'WZDX 54', NBC: 'WAFF 48', ABC: 'WAAY 31' }; // Huntsville over-the-air affiliates
const STREAM_OF = { 'Prime Video': 'Prime Video', Peacock: 'Peacock', Netflix: 'Netflix', 'ESPN+': 'ESPN+', 'NBA League Pass': 'League Pass', 'NFL+': 'NFL+', YouTube: 'YouTube' };
const uniq = a => [...new Set(a.filter(Boolean))];
const norm = n => { const u = String(n || '').trim().toUpperCase(); return HSV[u] ? u : String(n || '').trim(); }; // ESPN writes 'Fox'
function names(comp) {
  const nat = [], local = [], stream = [];
  for (const g of comp.geoBroadcasts || []) {
    const n = norm(g.media?.shortName || g.media?.name); if (!n) continue;
    const mkt = String(g.market?.type || '').toLowerCase(), typ = String(g.type?.shortName || '').toLowerCase();
    if (typ === 'radio') continue;
    if (typ === 'streaming' || STREAM_OF[n]) stream.push(n);
    else if (mkt === 'national') nat.push(n); else local.push({ side: mkt, name: n });
  }
  for (const b of comp.broadcasts || []) for (const n0 of b.names || []) { const n = norm(n0);
    if (STREAM_OF[n]) stream.push(n); else if (String(b.market || '').toLowerCase() === 'national') nat.push(n); else if (!local.some(x => x.name === n)) local.push({ side: b.market || '', name: n });
  }
  return { nat: uniq(nat), stream: uniq(stream), local };
}
const ota = n => HSV[n] ? `${n} (${HSV[n]})` : n;
function info(comp, sport, dateISO) {
  comp = comp || {};
  const abbrs = (comp.competitors || []).map(c => String(c.team?.abbreviation || '').toUpperCase());
  const v = comp.venue || {}, a = v.address || {};
  const where = { venue: v.fullName || null, city: [a.city, a.state || a.country].filter(Boolean).join(', ') || null, indoor: v.indoor ?? null };
  const { nat, stream, local } = names(comp);
  let al, how = [];
  if (sport === 'nfl') {
    const d = dateISO ? new Date(dateISO) : null;
    const ct = d ? new Date(d.toLocaleString('en-US', { timeZone: 'America/Chicago' })) : null;
    const sundayDay = ct && ct.getDay() === 0 && ct.getHours() < 17; // Sunday 12:00 / 3:05 / 3:25 windows = regional CBS/FOX
    const net = [...nat, ...local.map(x => x.name)].filter(n => !STREAM_OF[n]);
    if (sundayDay && net.some(n => n === 'CBS' || n === 'FOX')) {
      const n = net.find(x => x === 'CBS' || x === 'FOX');
      how = [ota(n)]; al = `Regional ${n} game: on ${HSV[n]} only if Huntsville gets this one. If not, NFL Sunday Ticket (YouTube TV).`;
    } else if (net.length || stream.length) {
      how = [...net.map(ota), ...stream]; al = `In Alabama: ${how.join(' / ')}.`;
    }
  } else if (sport === 'nba') {
    if (nat.length || stream.some(s => s !== 'NBA League Pass')) {
      how = [...nat.map(ota), ...stream.filter(s => s !== 'NBA League Pass')]; al = `National: ${how.join(' / ')} (blacked out on League Pass).`;
    } else if (local.length) {
      how = local.map(x => x.name);
      const near = abbrs.filter(x => ['ATL', 'MEM', 'NO', 'NOP'].includes(x));
      al = `Local TV only (${how.join(', ')}). In Alabama: NBA League Pass` + (near.length ? `, but ${near.join('/')} games can be blacked out in Alabama: use ${how.join(' or ')} instead.` : '.');
    }
  }
  if (!al) al = 'TV not listed yet (ESPN posts it closer to game time).';
  return { ...where, tv: how, local: local.map(x => x.name), al };
}
module.exports = { info };
