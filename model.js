// model.js — season context from nflverse (free, open NFL data) + projections vs Polymarket.
// Downloads once, caches to ./data/nflverse, refreshes every 6h. Zero dependencies.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SEASON = +process.env.NFL_SEASON || 2026;
const DIR = path.join(__dirname, 'data', 'nflverse');
const BASE = 'https://github.com/nflverse/nflverse-data/releases/download';
const FILES = {
  pbp: `pbp/play_by_play_${SEASON}.csv.gz`,
  snaps: `snap_counts/snap_counts_${SEASON}.csv.gz`,
  pfrPass: `pfr_advstats/advstats_week_pass_${SEASON}.csv.gz`,
  pfrRush: `pfr_advstats/advstats_week_rush_${SEASON}.csv.gz`,
  pfrDef: `pfr_advstats/advstats_week_def_${SEASON}.csv.gz`,
  inj: `injuries/injuries_${SEASON}.csv.gz`,
  roster: `weekly_rosters/roster_weekly_${SEASON}.csv.gz`,
  ngsRush: `nextgen_stats/ngs_rushing.csv.gz`,
  ngsPass: `nextgen_stats/ngs_passing.csv.gz`,
  ngsRec: `nextgen_stats/ngs_receiving.csv.gz`,
  ep: `https://github.com/ffverse/ffopportunity/releases/download/latest-data/ep_weekly_${SEASON}.csv`,
  sched: `schedules/games.csv`,
};
fs.mkdirSync(DIR, { recursive: true });

// ---------- csv ----------
function parseCSV(text, keep) {
  const rows = []; let i = 0, n = text.length, header = null, idx = null;
  while (i < n) {
    const row = []; let field = '', q = false;
    for (; i < n; i++) {
      const c = text.charCodeAt(i);
      if (q) { if (c === 34) { if (text.charCodeAt(i + 1) === 34) { field += '"'; i++; } else q = false; } else field += text[i]; }
      else if (c === 34) q = true;
      else if (c === 44) { row.push(field); field = ''; }
      else if (c === 10 || c === 13) { if (c === 13 && text.charCodeAt(i + 1) === 10) i++; i++; break; }
      else field += text[i];
    }
    row.push(field);
    if (!header) { header = row; idx = (keep || header).map(k => [k, header.indexOf(k)]).filter(x => x[1] >= 0); continue; }
    if (row.length < 2) continue;
    const o = {}; for (const [k, j] of idx) o[k] = row[j]; rows.push(o);
  }
  return rows;
}
const N = v => { if (v === '' || v == null || v === 'NA') return null; const x = +v; return Number.isFinite(x) ? x : null; };
const n0 = v => N(v) ?? 0;

async function fetchFile(key) {
  const url = FILES[key].startsWith('http') ? FILES[key] : `${BASE}/${FILES[key]}`;
  const f = path.join(DIR, path.basename(FILES[key]));
  const fresh = fs.existsSync(f) && Date.now() - fs.statSync(f).mtimeMs < 6 * 3600e3;
  if (!fresh) {
    try {
      const r = await fetch(url, { redirect: 'follow' });
      if (!r.ok) throw new Error(r.status);
      fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
    } catch (e) { if (!fs.existsSync(f)) throw new Error(`nflverse ${key}: ${e.message}`); console.warn('[model] using cached', key, e.message); }
  }
  const buf = fs.readFileSync(f); return f.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

const PBP_COLS = ['game_id', 'season_type', 'week', 'posteam', 'defteam', 'home_team', 'away_team', 'play_type', 'pass', 'rush', 'qb_dropback', 'sack', 'qb_scramble', 'qb_kneel', 'qb_spike',
  'two_point_attempt', 'yardline_100', 'down', 'qtr', 'half_seconds_remaining', 'game_seconds_remaining', 'wp', 'epa', 'pass_oe', 'cpoe', 'air_yards', 'complete_pass', 'yards_gained',
  'passing_yards', 'rushing_yards', 'receiving_yards', 'pass_touchdown', 'rush_touchdown', 'interception', 'fumble_lost', 'passer_player_id', 'rusher_player_id', 'receiver_player_id',
  'pass_location', 'drive', 'fixed_drive_result', 'field_goal_attempt', 'field_goal_result', 'kick_distance', 'posteam_score_post', 'roof', 'temp', 'wind', 'return_yards', 'punt_attempt', 'kickoff_attempt', 'penalty'];

// ---------- build ----------
let MODEL = null, building = null;
async function load() {
  if (MODEL && Date.now() - MODEL.at < 6 * 3600e3) return MODEL;
  if (building) return building;
  building = (async () => {
    const t0 = Date.now();
    const raw = {};
    for (const k of Object.keys(FILES)) raw[k] = await fetchFile(k).catch(e => (console.warn('[model]', e.message), ''));
    const m = build(raw);
    m.at = Date.now(); m.buildMs = Date.now() - t0;
    console.log(`  Season model ready: ${m.games} games through week ${m.week}, ${Object.keys(m.players).length} players (${m.buildMs} ms)`);
    MODEL = m; building = null; return m;
  })().catch(e => { building = null; throw e; });
  return building;
}

function build(raw) {
  const pbp = parseCSV(raw.pbp, PBP_COLS).filter(r => r.season_type === 'REG');
  const roster = parseCSV(raw.roster);
  const pos = {}, espn = {}, nameIdx = {}, pfr = {};
  for (const r of roster) { // last week wins
    pos[r.gsis_id] = r.position; if (r.espn_id) espn[r.espn_id] = r.gsis_id; if (r.pfr_id) pfr[r.pfr_id] = r.gsis_id;
    nameIdx[r.team + '|' + norm(r.full_name)] = r.gsis_id; nameIdx['*|' + norm(r.full_name)] = r.gsis_id;
    (pos._name ||= {})[r.gsis_id] = r.full_name; (pos._team ||= {})[r.gsis_id] = r.team;
  }
  const T = {}; // team aggregates
  const team = t => T[t] ||= { games: new Set(), plays: 0, db: 0, pass: 0, rush: 0, sacks: 0, poeSum: 0, poeN: 0, nPass: 0, nPlays: 0, secSum: 0, secN: 0,
    rzPlays: 0, glPlays: 0, rzDrives: new Set(), rzTD: new Set(), drives: new Set(), fgDrives: new Set(), toDrives: new Set(), fga: 0, fgm: 0, fgLong: 0, fgm40: 0, fga40: 0,
    tgt: 0, airYds: 0, rzTgt: 0, car: 0, glCar: 0, in5Car: 0, rzCar: 0, pts: {}, roof: {}, kr: 0, pr: 0, retYds: 0, pressured: 0,
    d: { games: new Set(), explPass: 0, explRush: 0, plays: 0, db: 0, sacks: 0, passEpa: 0, passN: 0, passYds: 0, rushYds: 0, rushN: 0, stuffs: 0, rushEpa: 0, pts: {}, to: 0, drives: new Set(), pressures: 0,
      vs: { QB: { yds: 0, td: 0, ryds: 0 }, RB: { yds: 0, td: 0, ryds: 0, rec: 0 }, WR: { yds: 0, td: 0, rec: 0, tgt: 0 }, TE: { yds: 0, td: 0, rec: 0, tgt: 0 } } } };
  const P = {}; // players
  const pl = id => P[id] ||= { id, games: {}, tgt: 0, rec: 0, recYds: 0, recTD: 0, air: 0, rzTgt: 0, midTgt: 0, car: 0, rushYds: 0, rushTD: 0, rzCar: 0, glCar: 0, in5Car: 0, stuffs: 0,
    db: 0, att: 0, cmp: 0, passYds: 0, passTD: 0, int: 0, sacks: 0, cpoeSum: 0, cpoeN: 0, airAtt: 0, scr: 0, qbRzRush: 0, teamTgtInGames: 0, teamAirInGames: 0, teamRzTgtInGames: 0, teamCarInGames: 0, teamGlCarInGames: 0, teamDbInGames: 0 };
  const g = (p, gid) => p.games[gid] ||= { wk: +String(gid).split('_')[1] || 0, passYds: 0, passTD: 0, rushYds: 0, rushTD: 0, recYds: 0, rec: 0, recTD: 0, car: 0, tgt: 0, att: 0, cmp: 0, int: 0 };
  // per-game team totals for share denominators
  const TG = {}; const tg = (t, gid) => (TG[t + '|' + gid] ||= { tgt: 0, air: 0, rzTgt: 0, car: 0, glCar: 0, db: 0 });
  let lastKey = null, lastSec = null;
  let maxWeek = 0;
  for (const r of pbp) {
    const off = r.posteam, def = r.defteam, gid = r.game_id; if (!off || !def) continue;
    maxWeek = Math.max(maxWeek, n0(r.week));
    const A = team(off), D = team(def).d; A.games.add(gid); D.games.add(gid);
    A.roof[r.roof] = (A.roof[r.roof] || 0) + 0; // tallied below on home games
    const ps = N(r.posteam_score_post); if (ps != null) A.pts[gid] = Math.max(A.pts[gid] || 0, ps), D.pts[gid] = Math.max(D.pts[gid] || 0, ps);
    const driveKey = gid + '|' + off + '|' + r.drive;
    if (r.drive) { A.drives.add(driveKey); D.drives.add(driveKey); }
    if (r.fixed_drive_result === 'Field goal') A.fgDrives.add(driveKey);
    if (/Turnover|Interception|Fumble/i.test(r.fixed_drive_result || '')) A.toDrives.add(driveKey);
    if (r.play_type === 'field_goal') { A.fga++; const d = n0(r.kick_distance); if (d >= 40) A.fga40++; if (r.field_goal_result === 'made') { A.fgm++; if (d >= 40) A.fgm40++; A.fgLong = Math.max(A.fgLong, d); } }
    if (r.play_type === 'kickoff' && N(r.return_yards) != null) { const rt = team(def); rt.kr++; rt.retYds += n0(r.return_yards); }
    if (r.play_type === 'punt' && N(r.return_yards) > 0) { const rt = team(def); rt.pr++; rt.retYds += n0(r.return_yards); }
    const isPass = r.pass === '1', isRush = r.rush === '1';
    if (!(isPass || isRush) || r.two_point_attempt === '1' || r.qb_kneel === '1' || r.qb_spike === '1') { continue; }
    const yl = n0(r.yardline_100), rz = yl <= 20, gl = yl <= 10, in5 = yl <= 5;
    A.plays++; D.plays++;
    if (rz) { A.rzPlays++; A.rzDrives.add(driveKey); if (r.fixed_drive_result === 'Touchdown') A.rzTD.add(driveKey); }
    if (gl) A.glPlays++;
    const wp = N(r.wp), neutral = wp != null && wp >= 0.2 && wp <= 0.8 && n0(r.half_seconds_remaining) > 120 && n0(r.qtr) <= 4;
    // pace: seconds between consecutive offensive plays on the same drive, neutral script only
    const sec = N(r.game_seconds_remaining);
    if (lastKey === driveKey && neutral && sec != null && lastSec != null && lastSec - sec > 0 && lastSec - sec < 60) { A.secSum += lastSec - sec; A.secN++; }
    lastKey = driveKey; lastSec = sec;
    if (N(r.pass_oe) != null) { A.poeSum += N(r.pass_oe); A.poeN++; }
    if (neutral && n0(r.down) <= 2) { A.nPlays++; if (r.qb_dropback === '1') A.nPass++; }
    const T1 = tg(off, gid);
    if (r.qb_dropback === '1') {
      A.db++; D.db++; T1.db++;
      if (r.sack === '1') { A.sacks++; D.sacks++; }
      D.passEpa += n0(r.epa); D.passN++;
    }
    if (r.interception === '1' || r.fumble_lost === '1') D.to++;
    if (isPass && n0(r.yards_gained) >= 20) D.explPass++; if (isRush && n0(r.yards_gained) >= 15) D.explRush++;
    // passing
    const qb = r.passer_player_id;
    if (qb && r.qb_dropback === '1') {
      const p = pl(qb), G = g(p, gid); p.db++;
      if (r.sack === '1') p.sacks++;
      if (isPass && r.sack !== '1' && r.qb_scramble !== '1') {
        p.att++; G.att++; if (r.complete_pass === '1') { p.cmp++; G.cmp++; }
        p.passYds += n0(r.passing_yards); G.passYds += n0(r.passing_yards);
        if (r.pass_touchdown === '1') { p.passTD++; G.passTD++; }
        if (r.interception === '1') { p.int++; G.int++; }
        if (N(r.cpoe) != null) { p.cpoeSum += N(r.cpoe); p.cpoeN++; }
        if (N(r.air_yards) != null) p.airAtt += N(r.air_yards);
        D.passYds += n0(r.passing_yards); D.vs.QB.yds += n0(r.passing_yards); if (r.pass_touchdown === '1') D.vs.QB.td++;
      }
    }
    // targets
    const rc = r.receiver_player_id;
    if (rc && isPass && r.sack !== '1') {
      const p = pl(rc), G = g(p, gid), air = n0(r.air_yards);
      p.tgt++; G.tgt++; p.air += air; T1.tgt++; T1.air += air; A.tgt++; A.airYds += air;
      if (rz) { p.rzTgt++; T1.rzTgt++; A.rzTgt++; }
      if (r.pass_location === 'middle') p.midTgt++;
      if (r.complete_pass === '1') { p.rec++; G.rec++; p.recYds += n0(r.receiving_yards); G.recYds += n0(r.receiving_yards); }
      if (r.pass_touchdown === '1') { p.recTD++; G.recTD++; }
      const ps2 = pos[rc]; const V = D.vs[ps2 === 'FB' ? 'RB' : ps2];
      if (V && ps2 !== 'QB') { V.yds += n0(r.receiving_yards); V.rec = (V.rec || 0) + (r.complete_pass === '1' ? 1 : 0); V.tgt = (V.tgt || 0) + 1; if (r.pass_touchdown === '1') V.td++; }
    }
    // rushing
    const ru = r.rusher_player_id;
    if (ru && (isRush || r.qb_scramble === '1')) {
      const p = pl(ru), G = g(p, gid), y = n0(r.rushing_yards);
      p.car++; G.car++; p.rushYds += y; G.rushYds += y; A.car++; T1.car++;
      if (n0(r.yards_gained) <= 0) p.stuffs++;
      if (rz) p.rzCar++; if (gl) { p.glCar++; A.glCar++; T1.glCar++; } if (in5) { p.in5Car++; A.in5Car++; }
      if (r.rush_touchdown === '1') { p.rushTD++; G.rushTD++; }
      if (r.qb_scramble === '1' || pos[ru] === 'QB') { p.scr += r.qb_scramble === '1' ? 1 : 0; if (rz) p.qbRzRush++; }
      D.rushYds += y; D.rushN++; D.rushEpa += n0(r.epa); if (n0(r.yards_gained) <= 0) D.stuffs++;
      const ps2 = pos[ru]; if (ps2 === 'QB') D.vs.QB.ryds += y; else if (ps2 === 'RB' || ps2 === 'FB') { D.vs.RB.ryds += y; if (r.rush_touchdown === '1') D.vs.RB.td++; }
      if (ps2 === 'QB' && r.rush_touchdown === '1') D.vs.QB.td++;
    }
  }
  // roof (home games) + weather sample
  for (const r of pbp) { if (r.posteam === r.home_team && r.roof) { const A = team(r.home_team); A.roof[r.roof] = (A.roof[r.roof] || 0) + 1; } }
  // team share denominators per player (only games the player appeared in)
  for (const p of Object.values(P)) for (const gid of Object.keys(p.games)) {
    const t = pos._team?.[p.id]; const k = Object.keys(TG).find(x => x.endsWith('|' + gid) && t && x.startsWith(t + '|')) || null;
    const tt = k ? TG[k] : null; if (!tt) continue;
    p.teamTgtInGames += tt.tgt; p.teamAirInGames += tt.air; p.teamRzTgtInGames += tt.rzTgt; p.teamCarInGames += tt.car; p.teamGlCarInGames += tt.glCar; p.teamDbInGames += tt.db;
  }
  // PFR pressure / YBC, snaps, NGS
  const pfrPass = parseCSV(raw.pfrPass), pfrRush = parseCSV(raw.pfrRush), pfrDef = parseCSV(raw.pfrDef);
  for (const r of pfrPass) { const id = pfr[r.pfr_player_id]; if (id && P[id]) { P[id].pressured = (P[id].pressured || 0) + n0(r.times_pressured); P[id].pfrSacked = (P[id].pfrSacked || 0) + n0(r.times_sacked); } if (T[r.team]) T[r.team].pressured += n0(r.times_pressured); }
  for (const r of pfrRush) { const id = pfr[r.pfr_player_id]; if (id && P[id]) { P[id].ybc = (P[id].ybc || 0) + n0(r.rushing_yards_before_contact); P[id].ybcN = (P[id].ybcN || 0) + n0(r.carries); P[id].btk = (P[id].btk || 0) + n0(r.rushing_broken_tackles); } }
  for (const r of pfrDef) { if (T[r.team]) T[r.team].d.pressures += n0(r.def_pressures); }
  const snaps = parseCSV(raw.snaps);
  for (const r of snaps) { const id = pfr[r.pfr_player_id]; if (!id || !P[id] && !(N(r.offense_snaps) > 0)) continue; const p = pl(id); if (N(r.offense_snaps) > 0) { p.snapN = (p.snapN || 0) + 1; p.snapPct = (p.snapPct || 0) + n0(r.offense_pct); p.snapG = p.snapG || {}; p.snapG[r.week] = n0(r.offense_pct); } }
  const ngs = (txt, f) => { for (const r of parseCSV(txt)) if (+r.season === SEASON && r.season_type === 'REG' && r.week === '0') f(r); };
  ngs(raw.ngsRush, r => { const p = P[r.player_gsis_id]; if (p) { p.ryoe = N(r.rush_yards_over_expected_per_att); p.box8 = N(r.percent_attempts_gte_eight_defenders); } });
  ngs(raw.ngsPass, r => { const p = P[r.player_gsis_id]; if (p) { p.ttt = N(r.avg_time_to_throw); p.aggr = N(r.aggressiveness); p.ngsCpoe = N(r.completion_percentage_above_expectation); } });
  ngs(raw.ngsRec, r => { const p = P[r.player_gsis_id]; if (p) { p.sep = N(r.avg_separation); p.yacoe = N(r.avg_yac_above_expectation); } });
  // expected production (ffopportunity): actual vs expected yards/TDs -> regression signal
  const XP = {};
  for (const r of parseCSV(raw.ep)) { const id = r.player_id; if (!id) continue; const x = XP[id] ||= { recY: 0, recYx: 0, rushY: 0, rushYx: 0, passY: 0, passYx: 0, recTD: 0, recTDx: 0, rushTD: 0, rushTDx: 0, passTD: 0, passTDx: 0, rec: 0, recx: 0 };
    x.recY += n0(r.rec_yards_gained); x.recYx += n0(r.rec_yards_gained_exp); x.rushY += n0(r.rush_yards_gained); x.rushYx += n0(r.rush_yards_gained_exp); x.passY += n0(r.pass_yards_gained); x.passYx += n0(r.pass_yards_gained_exp);
    x.recTD += n0(r.rec_touchdown); x.recTDx += n0(r.rec_touchdown_exp); x.rushTD += n0(r.rush_touchdown); x.rushTDx += n0(r.rush_touchdown_exp); x.passTD += n0(r.pass_touchdown); x.passTDx += n0(r.pass_touchdown_exp); x.rec += n0(r.receptions); x.recx += n0(r.receptions_exp); }
  // schedule: rest days, division game, projected starting QBs (keyed by ESPN event id)
  const sched = {};
  for (const r of parseCSV(raw.sched)) if (+r.season === SEASON && r.espn) sched[r.espn] = { away: r.away_team, home: r.home_team, awayRest: N(r.away_rest), homeRest: N(r.home_rest), div: r.div_game === '1', awayQb: r.away_qb_id, homeQb: r.home_qb_id, awayQbName: r.away_qb_name, homeQbName: r.home_qb_name };
  // injuries: latest week per team
  const inj = parseCSV(raw.inj); const injWeek = Math.max(0, ...inj.map(r => n0(r.week)));
  const injuries = {}; for (const r of inj) if (n0(r.week) === injWeek && r.report_status) (injuries[r.team] ||= []).push({ name: r.full_name, pos: r.position, status: r.report_status, injury: r.report_primary_injury });

  // ---------- finalize team table ----------
  const teams = {};
  for (const [t, A] of Object.entries(T)) {
    const G = A.games.size || 1, D = A.d, DG = D.games.size || 1;
    const ptsFor = Object.values(A.pts).reduce((a, b) => a + b, 0) / G;
    const roofHome = Object.entries(A.roof).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    teams[t] = {
      team: t, games: G,
      playsPg: A.plays / G, secPerPlay: A.secN ? A.secSum / A.secN : null, proe: A.poeN ? A.poeSum / A.poeN : null,
      neutralPass: A.nPlays ? A.nPass / A.nPlays * 100 : null, dbPg: A.db / G, rushPg: A.car / G, tgtPg: A.tgt / G,
      rzTripsPg: A.rzDrives.size / G, rzTdPct: A.rzDrives.size ? A.rzTD.size / A.rzDrives.size * 100 : null, rzPlayPct: A.rzPlays / A.plays * 100, glPlaysPg: A.glPlays / G,
      sackRate: A.db ? A.sacks / A.db * 100 : null, pressRate: A.db ? A.pressured / A.db * 100 : null, ptsPg: ptsFor,
      fgaPg: A.fga / G, fgPct: A.fga ? A.fgm / A.fga * 100 : null, fgLong: A.fgLong, fg40: A.fga40 ? `${A.fgm40}/${A.fga40}` : '0/0', fgDrivePct: A.drives.size ? A.fgDrives.size / A.drives.size * 100 : null,
      toPerDrive: A.drives.size ? A.toDrives.size / A.drives.size * 100 : null, returnsPg: (A.kr + A.pr) / G, retYdsPg: A.retYds / G, roof: roofHome,
      def: {
        playsPg: D.plays / DG, ptsPg: Object.values(D.pts).reduce((a, b) => a + b, 0) / DG,
        epaDb: D.passN ? D.passEpa / D.passN : null, ydsDb: D.db ? D.passYds / D.db : null, sackRate: D.db ? D.sacks / D.db * 100 : null, pressRate: D.db ? D.pressures / D.db * 100 : null,
        explPassPg: D.explPass / DG, explRushPg: D.explRush / DG, ypc: D.rushN ? D.rushYds / D.rushN : null, stuff: D.rushN ? D.stuffs / D.rushN * 100 : null, rushEpa: D.rushN ? D.rushEpa / D.rushN : null, toPg: D.to / DG,
        vs: Object.fromEntries(Object.entries(D.vs).map(([k, v]) => [k, { ydsPg: (v.yds + (v.ryds || 0)) / DG, recYdsPg: v.yds / DG, tdPg: v.td / DG, recPg: (v.rec || 0) / DG, tgtPg: (v.tgt || 0) / DG, rushYdsPg: (v.ryds || 0) / DG }])),
      },
      injuries: injuries[t] || [],
    };
  }
  // ranks: 1 = most / highest. For defence "vs" ranks, 1 = most allowed (softest matchup).
  const rank = (get, desc = true) => { const arr = Object.values(teams).map(t => [t.team, get(t)]).filter(x => x[1] != null).sort((a, b) => desc ? b[1] - a[1] : a[1] - b[1]); const out = {}; arr.forEach(([t], i) => out[t] = i + 1); return out; };
  const RK = {
    playsPg: rank(t => t.playsPg), secPerPlay: rank(t => t.secPerPlay, false), proe: rank(t => t.proe), neutralPass: rank(t => t.neutralPass), rzTripsPg: rank(t => t.rzTripsPg), rzTdPct: rank(t => t.rzTdPct),
    sackRate: rank(t => t.sackRate, false), pressRate: rank(t => t.pressRate, false), ptsPg: rank(t => t.ptsPg),
    dExplPass: rank(t => t.def.explPassPg), dExplRush: rank(t => t.def.explRushPg), dEpaDb: rank(t => t.def.epaDb), dYpc: rank(t => t.def.ypc), dStuff: rank(t => t.def.stuff, false), dSack: rank(t => t.def.sackRate), dPress: rank(t => t.def.pressRate), dPts: rank(t => t.def.ptsPg), dTo: rank(t => t.def.toPg),
    vsQB: rank(t => t.def.vs.QB.ydsPg), vsRB: rank(t => t.def.vs.RB.ydsPg), vsWR: rank(t => t.def.vs.WR.ydsPg), vsTE: rank(t => t.def.vs.TE.ydsPg),
    vsQBtd: rank(t => t.def.vs.QB.tdPg), vsRBtd: rank(t => t.def.vs.RB.tdPg), vsWRtd: rank(t => t.def.vs.WR.tdPg), vsTEtd: rank(t => t.def.vs.TE.tdPg),
  };
  for (const t of Object.values(teams)) t.rank = Object.fromEntries(Object.entries(RK).map(([k, v]) => [k, v[t.team] ?? null]));
  const lg = {}; const avg = f => { const v = Object.values(teams).map(f).filter(x => x != null); return v.reduce((a, b) => a + b, 0) / v.length; };
  Object.assign(lg, { explPass: avg(t => t.def.explPassPg), explRush: avg(t => t.def.explRushPg), ydsDb: avg(t => t.def.ydsDb), ypc: avg(t => t.def.ypc), playsPg: avg(t => t.playsPg), ptsPg: avg(t => t.ptsPg), neutralPass: avg(t => t.neutralPass),
    vs: Object.fromEntries(['QB', 'RB', 'WR', 'TE'].map(k => [k, { recYdsPg: avg(t => t.def.vs[k].recYdsPg), rushYdsPg: avg(t => t.def.vs[k].rushYdsPg), tdPg: avg(t => t.def.vs[k].tdPg), recPg: avg(t => t.def.vs[k].recPg) }])) });

  // ---------- finalize players ----------
  const players = {};
  for (const p of Object.values(P)) {
    const gp = Object.keys(p.games).length; if (!gp) continue;
    const logs = Object.values(p.games);
    const sd = k => { const v = logs.map(x => x[k]); const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, v.length - 1)); };
    players[p.id] = {
      id: p.id, name: pos._name?.[p.id], team: pos._team?.[p.id], pos: pos[p.id] || '', gp,
      snapPct: p.snapN ? p.snapPct / p.snapN * 100 : null,
      // receiving
      tgtPg: p.tgt / gp, recPg: p.rec / gp, recYdsPg: p.recYds / gp, recTD: p.recTD, tgtShare: p.teamTgtInGames ? p.tgt / p.teamTgtInGames * 100 : null,
      airShare: p.teamAirInGames ? p.air / p.teamAirInGames * 100 : null, adot: p.tgt ? p.air / p.tgt : null, rzTgtShare: p.teamRzTgtInGames ? p.rzTgt / p.teamRzTgtInGames * 100 : null, rzTgt: p.rzTgt,
      tpd: p.teamDbInGames ? p.tgt / p.teamDbInGames : null, ypd: p.teamDbInGames ? p.recYds / p.teamDbInGames : null, ypt: p.tgt ? p.recYds / p.tgt : null, catchPct: p.tgt ? p.rec / p.tgt * 100 : null,
      midPct: p.tgt ? p.midTgt / p.tgt * 100 : null, sep: p.sep ?? null, yacoe: p.yacoe ?? null,
      // rushing
      carPg: p.car / gp, rushYdsPg: p.rushYds / gp, rushTD: p.rushTD, ypc: p.car ? p.rushYds / p.car : null, carShare: p.teamCarInGames ? p.car / p.teamCarInGames * 100 : null,
      glShare: p.teamGlCarInGames ? p.glCar / p.teamGlCarInGames * 100 : null, in5Car: p.in5Car, rzCar: p.rzCar, stuffPct: p.car ? p.stuffs / p.car * 100 : null,
      ybc: p.ybcN ? p.ybc / p.ybcN : null, ryoe: p.ryoe ?? null, box8: p.box8 ?? null,
      // passing
      dbPg: p.db / gp, attPg: p.att / gp, cmpPg: p.cmp / gp, passYdsPg: p.passYds / gp, passTD: p.passTD, int: p.int, ypdb: p.db ? p.passYds / p.db : null, aypa: p.att ? p.airAtt / p.att : null,
      cpoe: p.cpoeN ? p.cpoeSum / p.cpoeN : null, pressPct: p.db && p.pressured ? p.pressured / p.db * 100 : null, p2s: p.pressured ? (p.pfrSacked ?? p.sacks) / p.pressured * 100 : null,
      tdRate: p.att ? p.passTD / p.att : null, intRate: p.att ? p.int / p.att : null, scrPg: p.scr / gp, qbRzRush: p.qbRzRush, ttt: p.ttt ?? null,
      td: p.recTD + p.rushTD, tdPg: (p.recTD + p.rushTD) / gp,
      sd: { passYds: sd('passYds'), rushYds: sd('rushYds'), recYds: sd('recYds'), rec: sd('rec'), att: sd('att'), cmp: sd('cmp'), car: sd('car') },
      last: logs.slice(-5).map(x => ({ passYds: x.passYds, rushYds: x.rushYds, recYds: x.recYds, rec: x.rec, car: x.car, tgt: x.tgt })),
      lastWk: Math.max(0, ...logs.map(x => x.wk)),
      logs: logs.slice(-10).map(x => ({ passYds: x.passYds, rushYds: x.rushYds, recYds: x.recYds, rec: x.rec, car: x.car, tgt: x.tgt, att: x.att, cmp: x.cmp, passTD: x.passTD, td: x.recTD + x.rushTD, int: x.int })),
      l4: (() => { const L = logs.slice(-4), n = L.length || 1, a = k => L.reduce((s, x) => s + x[k], 0) / n; return { passYds: a('passYds'), att: a('att'), cmp: a('cmp'), rushYds: a('rushYds'), car: a('car'), rec: a('rec'), recYds: a('recYds'), tgt: a('tgt') }; })(),
    };
  }
  for (const [id, x] of Object.entries(XP)) if (players[id]) players[id].xp = x;
  return { sched, season: SEASON, week: maxWeek, games: new Set(pbp.map(r => r.game_id)).size, teams, players, lg, espn, nameIdx, injWeek };
}
function norm(s) { return String(s || '').toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '').replace(/[^a-z]/g, ''); }

// ---------- market context: implied totals & spread from Polymarket ladders ----------
function at50(points) { // [{line, p}] p decreasing in line -> line where p = .5
  const pts = points.filter(x => x.p != null).sort((a, b) => a.line - b.line); if (!pts.length) return null;
  for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i]; if ((a.p - 0.5) * (b.p - 0.5) <= 0 && a.p !== b.p) return a.line + (a.p - 0.5) / (a.p - b.p) * (b.line - a.line); }
  return pts.reduce((best, x) => Math.abs(x.p - 0.5) < Math.abs(best.p - 0.5) ? x : best).line;
}
function marketContext(markets, home, away) {
  const tot = markets.filter(m => m.type === 'football_team_full_game_total' && m.line != null && m.mid != null).map(m => ({ line: Math.abs(m.line), p: m.mid }));
  const total = at50(tot);
  // spreads: title like "BUF -3.5" (mid already = P(named team covers))
  const sp = {}; for (const m of markets.filter(m => m.kind === 'spreads' && m.type === 'football_team_full_game_spread' && m.mid != null)) {
    const mm = String(m.title).match(/^([A-Z]{2,3})\s*-\s*([\d.]+)/); if (!mm) continue; (sp[mm[1]] ||= []).push({ line: +mm[2], p: m.mid });
  }
  let fav = null, spread = null;
  for (const [t, arr] of Object.entries(sp)) { const s = at50(arr); const maxp = Math.max(...arr.map(x => x.p)); if (s != null && maxp > 0.5 && (spread == null || s > spread)) { fav = t; spread = s; } }
  // team totals if listed ("BUF over 27.5 points")
  const teamTot = {};
  for (const m of markets.filter(m => m.type === 'football_team_points_full_game_total' && m.line != null && m.mid != null)) {
    const t = (String(m.title).match(/^([A-Z]{2,3})\b/) || [])[1] || (m.teamA || '').toUpperCase(); if (t) (teamTot[t] ||= []).push({ line: Math.abs(m.line), p: m.mid });
  }
  const implied = {};
  for (const tm of [home, away]) {
    const own = teamTot[tm] ? at50(teamTot[tm]) : null;
    if (own != null) implied[tm] = own;
    else if (total != null) { const s = spread ?? 0; implied[tm] = fav && sameAbbr(fav, tm) ? total / 2 + s / 2 : fav ? total / 2 - s / 2 : total / 2; }
  }
  return { total, fav, spread, implied };
}
const ALIAS = { WSH: 'WAS', WAS: 'WAS', LAR: 'LA', LA: 'LA', JAX: 'JAX', JAC: 'JAX' };
const nflv = a => ALIAS[String(a || '').toUpperCase()] || String(a || '').toUpperCase();
const sameAbbr = (a, b) => nflv(a) === nflv(b);

// ---------- projections ----------
const shrink = (x, w = 0.5) => x == null || !Number.isFinite(x) ? 1 : 1 + (x - 1) * w;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
function normCdf(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
function poisGE(lambda, k) { let cdf = 0, term = Math.exp(-lambda); for (let i = 0; i < k; i++) { cdf += term; term *= lambda / (i + 1); } return 1 - cdf; }
function pGE(stat, mean, sd, line) {
  if (mean == null) return null;
  if (stat === 'td' || stat === 'passTD' || stat === 'int' || (stat === 'rec' && mean < 9)) return poisGE(Math.max(0.01, mean), Math.ceil(line - 1e-9));
  const counts = ['rec', 'cmp', 'att', 'car', 'tgt'].includes(stat);
  const prior = counts ? 0.22 * mean + 1.5 : 0.38 * mean + 4;   // typical game-to-game spread
  const s = sd ? 0.5 * sd + 0.5 * prior : prior;                // blend player's own volatility with the prior
  return 1 - normCdf((line - 0.5 - mean) / Math.max(s, counts ? 1.5 : 6));
}

function project(p, off, def, lg, mkt, teamAbbr, opt = {}) {
  if (!p || !off || !def) return null;
  const fav = mkt?.fav && sameAbbr(mkt.fav, teamAbbr), spread = mkt?.spread || 0, margin = fav ? spread : -spread; // + = favoured by
  const implied = mkt?.implied?.[teamAbbr] ?? mkt?.implied?.[Object.keys(mkt?.implied || {}).find(k => sameAbbr(k, teamAbbr))];
  // 1) volume
  const plays = (off.playsPg + def.def.playsPg) / 2;
  const baseRate = off.dbPg / (off.dbPg + off.rushPg);
  const passRate = clamp(baseRate - 0.004 * clamp(margin, -14, 14), 0.38, 0.75);
  const dbs = plays * passRate, rushes = plays * (1 - passRate);
  const ptsAdj = implied ? clamp(implied / (off.ptsPg || lg.ptsPg), 0.6, 1.5) : 1;
  const steps = []; const out = {};
  const vs = def.def.vs, L = lg.vs;
  const posKey = p.pos === 'FB' ? 'RB' : p.pos;
  // matchup factors, shrunk halfway to average
  const cov = opt.dInj?.cov || 1, front = opt.dInj?.front || 1;
  const mPass = shrink(def.def.ydsDb / lg.ydsDb) * cov, mRun = shrink(def.def.ypc / lg.ypc) * front;
  const mPos = (L[posKey] ? shrink(vs[posKey].recYdsPg / L[posKey].recYdsPg) : 1) * cov;
  // efficiency regression toward expected (ffopportunity)
  const X = p.xp, reg = (a, x) => a > 30 && x > 0 ? clamp((0.5 * a + 0.5 * x) / a, 0.8, 1.25) : 1;
  const rRec = X ? reg(X.recY, X.recYx) : 1, rRush = X ? reg(X.rushY, X.rushYx) : 1, rPass = X ? reg(X.passY, X.passYx) : 1;
  const tdAct = X ? X.recTD + X.rushTD : null, tdExp = X ? X.recTDx + X.rushTDx : null;
  const rTd = X && tdAct + tdExp > 0.5 ? clamp((0.4 * tdAct + 0.6 * tdExp) / Math.max(tdAct, 0.5), 0.5, 1.6) : 1;
  const rPassTd = X && X.passTD > 0 ? clamp((0.4 * X.passTD + 0.6 * X.passTDx) / X.passTD, 0.6, 1.5) : 1;
  const explP = lg.explPass ? shrink(def.def.explPassPg / lg.explPass) : 1, explR = lg.explRush ? shrink(def.def.explRushPg / lg.explRush) : 1;
  const mTd = L[posKey] ? shrink(vs[posKey].tdPg / (L[posKey].tdPg || 1)) : 1;
  if (p.pos === 'QB') {
    const db = dbs * (p.dbPg && off.dbPg ? clamp(p.dbPg / off.dbPg, 0.5, 1.05) : 1);
    out.passYds = db * (p.ypdb ?? 6.3) * rPass * mPass;
    out.att = db * (p.dbPg ? p.attPg / p.dbPg : 0.9);
    out.cmp = out.att * (p.attPg ? p.cmpPg / p.attPg : 0.64);
    out.passTD = out.att * (p.tdRate ?? 0.045) * rPassTd * shrink(mTd) * ptsAdj;
    out.int = out.att * (p.intRate ?? 0.022);
    out.rushYds = p.rushYdsPg * mRun; out.car = p.carPg;
    out.td = (p.rushTD / p.gp) * ptsAdj;
    steps.push(['Dropbacks', db.toFixed(1), `${plays.toFixed(0)} plays × ${(passRate * 100).toFixed(0)}% pass`], ['Yards / dropback', (p.ypdb ?? 0).toFixed(2), 'season'], ['Matchup', `×${mPass.toFixed(2)}`, `opp ${def.def.ydsDb?.toFixed(2)} yds/db allowed`], ['Script', fav ? `fav by ${spread.toFixed(1)}` : spread ? `dog by ${spread.toFixed(1)}` : 'even', `pass rate ${margin > 0 ? '−' : '+'}${Math.abs(0.4 * clamp(margin, -14, 14)).toFixed(1)} pts`]);
  } else {
    const tShare = (p.tgtShare ?? 0) / 100 * (opt.vac?.tgt || 1), cShare = (p.carShare ?? 0) / 100 * (posKey === 'RB' ? opt.vac?.car || 1 : 1);
    const tgts = dbs * 0.9 * tShare; // ~10% of dropbacks are sacks/scrambles/throwaways
    out.rec = tgts * ((p.catchPct ?? 65) / 100);
    out.recYds = tgts * (p.ypt ?? 7.5) * rRec * mPos;
    out.car = rushes * cShare;
    out.rushYds = out.car * (p.ypc ?? 4.2) * rRush * mRun;
    out.tgt = tgts;
    const tdBase = p.gp ? (p.recTD + p.rushTD) / p.gp : 0;
    const usageTd = ((p.rzTgtShare ?? 0) / 100) * (off.rzTripsPg || 3) * 0.32 + ((p.glShare ?? 0) / 100) * (off.glPlaysPg || 2) * 0.22;
    out.td = (0.5 * tdBase * rTd + 0.5 * usageTd) * ptsAdj * mTd;
    if (tShare) steps.push(['Targets', tgts.toFixed(1), `${dbs.toFixed(0)} dropbacks × ${(tShare * 100).toFixed(0)}% share`]);
    if (cShare) steps.push(['Carries', out.car.toFixed(1), `${rushes.toFixed(0)} team rushes × ${(cShare * 100).toFixed(0)}% share`]);
    if (tShare) steps.push(['Yards / target', (p.ypt ?? 0).toFixed(1), 'season'], ['Matchup vs ' + posKey, `×${mPos.toFixed(2)}`, `opp allows ${vs[posKey]?.recYdsPg?.toFixed(0)} rec yds/g to ${posKey}s`]);
    if (cShare) steps.push(['Yards / carry', (p.ypc ?? 0).toFixed(1), 'season'], ['Run D', `×${mRun.toFixed(2)}`, `opp ${def.def.ypc?.toFixed(2)} ypc allowed`]);
    steps.push(['Script', fav ? `fav by ${spread.toFixed(1)}` : spread ? `dog by ${spread.toFixed(1)}` : 'even', implied ? `implied ${implied.toFixed(1)} pts` : 'no market total yet']);
  }
  out.passYds ??= 0; out.rushYds ??= 0; out.recYds ??= 0;
  // regress the matchup projection 50/50 toward the player's own season average
  const season = { passYds: p.passYdsPg, att: p.attPg, cmp: p.cmpPg, passTD: p.passTD / p.gp, int: p.int / p.gp, rushYds: p.rushYdsPg, car: p.carPg, rec: p.recPg, recYds: p.recYdsPg, tgt: p.tgtPg, td: p.tdPg };
  // recent form: last 4 games count 40% of the "season" baseline
  for (const k of Object.keys(season)) if (p.l4?.[k] != null && p.gp >= 4 && Number.isFinite(season[k])) season[k] = 0.6 * season[k] + 0.4 * p.l4[k];
  for (const k of Object.keys(out)) if (season[k] != null && Number.isFinite(season[k])) out[k] = 0.5 * out[k] + 0.5 * season[k];
  steps.push(['Blend', '50/50', 'matchup projection with season + last-4 form']);
  if (p.pos !== 'QB' && opt.vac?.note && (opt.vac.tgt > 1.01 || (p.pos === 'RB' && opt.vac.car > 1.01))) steps.push(['Vacated', `×${(p.pos === 'RB' ? Math.max(opt.vac.tgt, opt.vac.car) : opt.vac.tgt).toFixed(2)}`, opt.vac.note]);
  if (cov > 1 || front > 1) steps.push(['Opp D injuries', `×${Math.max(cov, front).toFixed(2)}`, opt.dInj.note]);
  if (X && Math.abs(rTd - 1) > 0.08 && p.pos !== 'QB') steps.push(['TD regression', `×${rTd.toFixed(2)}`, `${tdAct} TDs vs ${tdExp.toFixed(1)} expected`]);
  const ry = p.pos === 'QB' ? rPass : (p.pos === 'RB' ? rRush : rRec); if (Math.abs(ry - 1) > 0.05) steps.push(['Yardage regression', `×${ry.toFixed(2)}`, 'actual vs expected yards from usage']);
  // wind: outdoor games with 15+ mph cut passing efficiency
  const wind = mkt?.weather && !mkt.weather.indoor ? +mkt.weather.wind || 0 : 0;
  if (wind >= 15) { const w = 1 - Math.min(0.12, (wind - 12) * 0.01); for (const k of ['passYds', 'recYds', 'cmp']) if (out[k]) out[k] *= w; steps.push(['Wind', `×${w.toFixed(2)}`, `${wind} mph`]); }
  return { mean: out, steps, implied, plays, passRate, m: { pass: mPass, run: mRun, pos: mPos, td: mTd }, sdMult: { passYds: explP, recYds: explP, rushYds: explR }, reg: { rTd, rRec, rRush, rPass, tdAct, tdExp } };
}

// sportsbook O/U line -> probability of N+ on the same distribution family the model uses
function invNorm(p) { let lo = -8, hi = 8; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (normCdf(m) < p) lo = m; else hi = m; } return (lo + hi) / 2; }
function bookLadderP(stat, point, pOver, N, sdHint) {
  if (pOver == null) return null;
  if (stat === 'td' || stat === 'passTD' || stat === 'int') {
    const k0 = Math.ceil(point); let lo = 0.001, hi = 20;
    for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (poisGE(m, k0) < pOver) lo = m; else hi = m; }
    return poisGE((lo + hi) / 2, Math.ceil(N - 1e-9));
  }
  const counts = ['rec', 'cmp', 'att', 'car', 'tgt'].includes(stat);
  const prior = counts ? 0.22 * point + 1.5 : 0.38 * point + 4, s = Math.max(sdHint ? 0.5 * sdHint + 0.5 * prior : prior, counts ? 1.5 : 6);
  const mu = point + s * invNorm(pOver);
  return 1 - normCdf((N - 0.5 - mu) / s);
}

// ---------- scoring: one 0-100 number per prop side ----------
// EV per $1 (after fee) drives it; probability gap, matchup, role and sample size refine it.
const MODEL_WEIGHT = 0.5; // blend half toward the market price so model noise can't fake huge edges
const STAT_MATCHUP = { passYds: 'pass', passTD: 'td', cmp: 'pass', att: 'pass', int: 'pass', rushYds: 'run', car: 'run', recYds: 'pos', rec: 'pos', tgt: 'pos', td: 'td' };
function propEdges(proj, p, props, liveStats, prog, risk = {}) {
  const rem = 1 - clamp(prog || 0, 0, 1);
  // guardrails: injured, thin sample, or unclear starter -> don't trust the model
  const thin = !p || p.gp < 3 || (p.pos === 'QB' && p.dbPg * p.gp < 60);
  const out = /out|doubt|injured reserve|\bir\b|pup|suspend/i.test(risk.status || '');
  const quest = /quest/i.test(risk.status || '');
  const riskMult = out || thin || risk.notStarter || risk.frozen ? 0 : (quest ? 0.6 : 1) * (risk.qbBattle ? 0.5 : 1);
  // market-implied median per stat from its own ladder (line where P(>= line) = 50%)
  const med = {}; const byStat = {};
  for (const x of props) if (x.mid != null && x.bid != null && x.ask != null && x.ask - x.bid <= 0.08) (byStat[x.stat] ||= []).push({ line: x.line, p: x.mid });
  for (const [k, arr] of Object.entries(byStat)) if (arr.length >= 2) med[k] = at50(arr);
  return props.map(x => {
    const cur = liveStats?.[x.stat] ?? 0, baseMean0 = proj?.mean?.[x.stat];
    if (baseMean0 == null || x.mid == null) return { ...x, model: null };
    const lm = risk.live?.mult?.[x.stat] ?? 1; // live script, share and efficiency updates
    let mean = cur + baseMean0 * rem * lm;
    if (!risk.live && med[x.stat] != null && !['td', 'passTD', 'int'].includes(x.stat)) mean = 0.65 * mean + 0.35 * Math.max(cur, med[x.stat]); // calibrate toward the market's own projection
    const baseMean = Math.max(0, mean - cur) / Math.max(rem, 0.02);
    const sd = (p?.sd?.[x.stat] || 0) * (proj?.sdMult?.[x.stat] || 1) * (risk.live?.sdMult || 1) * Math.sqrt(Math.max(rem, 0.05));
    let raw = cur >= x.line ? 0.995 : pGE(x.stat, Math.max(0.01, baseMean * Math.max(rem, 0.02)), sd, x.line - cur);
    raw = clamp(raw ?? 0.5, 0.01, 0.99);
    // extremes (<20c / >80c): small model errors look like huge edges, so trust the market more (75%)
    const mw = x.mid < 0.2 || x.mid > 0.8 ? 0.25 : MODEL_WEIGHT;
    let model = cur >= x.line ? 0.995 : clamp(mw * raw + (1 - mw) * x.mid, 0.01, 0.99);
    // sharp sportsbooks: when available they carry the most weight
    const bk = risk.book?.[x.stat];
    const bookP = bk && rem > 0.98 ? clamp(bookLadderP(x.stat, bk.point, bk.pOver, x.line, p?.sd?.[x.stat]), 0.01, 0.99) : null;
    if (bookP != null && cur < x.line) model = clamp(0.6 * bookP + 0.4 * model, 0.01, 0.99);
    const sides = [];
    for (const side of ['yes', 'no']) {
      const cost = side === 'yes' ? x.ask : x.bid == null ? null : 1 - x.bid;
      if (cost == null || cost < 0.04 || cost > 0.96 || cur >= x.line) continue;
      const spreadBA = x.ask != null && x.bid != null ? x.ask - x.bid : 1;
      if (spreadBA > 0.15) continue; // too thin to trust the price
      const pw = side === 'yes' ? model : 1 - model;
      const fr = x.feeRate ?? 0.07, fee = fr * cost * (1 - cost); // Kalshi props pass 0.07
      const ev = (pw - cost - fee) / cost; // expected profit per $1 staked
      const gap = pw - cost - fee;
      const mf = proj?.m?.[STAT_MATCHUP[x.stat]] ?? 1;
      const matchup = clamp(((side === 'yes' ? mf : 2 - mf) - 0.85) / 0.3, 0, 1);
      const role = clamp(((p?.snapPct ?? 60) - 35) / 55, 0, 1);
      const conf = clamp((p?.gp ?? 0) / 8, 0, 1) * (cost < 0.1 || cost > 0.9 ? 0.6 : 1) * (spreadBA > 0.06 ? 0.4 : 1);
      const score = ev <= 0 ? 0 : Math.round(100 * (0.45 * clamp(ev / 0.35, 0, 1) + 0.2 * clamp(gap / 0.12, 0, 1) + 0.15 * matchup + 0.1 * role + 0.1 * conf) * (spreadBA > 0.06 ? 0.8 : 1));
      // books agree -> boost; books say no edge -> halve
      const bookEdge = bookP == null ? null : (side === 'yes' ? bookP : 1 - bookP) - cost - fee;
      let sc = score; if (bookEdge != null) sc = Math.round(Math.min(100, bookEdge > 0 ? sc * 1.12 : sc * 0.5));
      // price movement since we started watching: toward = informed money agrees
      const mv = risk.moves?.[x.slug]; const move = mv == null ? null : side === 'yes' ? mv : -mv;
      if (move != null && move >= 0.05) sc *= 1.08; else if (move != null && move <= -0.05) sc *= 0.75;
      // hit rate vs this line, last 5 / 10 games
      const lg10 = (p?.logs || []).map(gm => gm[x.stat]).filter(v => v != null);
      const hit = arr => arr.length ? arr.filter(v => side === 'yes' ? v >= x.line : v < x.line).length : null;
      const h10 = hit(lg10), h5 = hit(lg10.slice(-5)), n10 = lg10.length;
      if (n10 >= 6) { const r = h10 / n10; if (r >= 0.6) sc *= 1.05; else if (r <= 0.2) sc *= 0.9; }
      const extreme = cost < 0.2 || cost > 0.8;
      if (extreme && !(bookEdge != null && bookEdge > 0)) sc *= 0.7; // long shots / heavy favourites need the books to agree
      sc = Math.round(Math.min(100, sc));
      const why = [];
      if (extreme) why.push(cost < 0.2 ? 'Long shot' : 'Heavy favourite');
      if (bookEdge != null) why.push(bookEdge > 0 ? 'Books agree' : 'Books disagree');
      if (move != null && Math.abs(move) >= 0.03) why.push(`Line ${move > 0 ? '+' : ''}${Math.round(move * 100)}¢ ${move > 0 ? 'toward' : 'against'}`);
      if (n10) why.push(`Hit ${h10}/${n10}`);
      if (p?.pos !== 'QB' && ((risk.vacTgt && ['rec', 'recYds', 'tgt', 'td'].includes(x.stat)) || (risk.vacCar && p?.pos === 'RB' && ['rushYds', 'car', 'td'].includes(x.stat)))) why.push('Vacated volume');
      const rt = proj?.reg?.rTd; if (x.stat === 'td' && rt && Math.abs(rt - 1) > 0.15) why.push(rt > 1 ? 'TD bounce-back due' : 'TD regression risk');
      if (risk.live?.note) why.push(risk.live.note);
      if (matchup >= 0.8) why.push('Soft matchup'); else if (matchup <= 0.2) why.push('Tough matchup');
      // execution: a limit order 1c inside the spread instead of paying the ask
      const lim = side === 'yes' ? (x.bid != null ? x.bid + 0.01 : null) : (x.ask != null ? 1 - x.ask + 0.01 : null);
      const limit = lim != null && lim < cost - 0.005 ? +lim.toFixed(2) : null;
      const evLimit = limit ? (pw - limit - fr * limit * (1 - limit)) / limit : null;
      sides.push({ side, cost, pWin: pw, fee, ev, gap, score: sc, why, extreme, bookAgree: bookEdge != null ? bookEdge > 0 : null, move, h5, h10, n10, n5: Math.min(5, n10), payout: 1 / cost, matchup, role, conf, bookP: bookP == null ? null : side === 'yes' ? bookP : 1 - bookP, bookBooks: bk?.books, bookSharp: bk?.sharp, limit, evLimit });
    }
    for (const sd of sides) sd.score = Math.round(sd.score * riskMult);
    const best = sides.sort((a, b) => b.score - a.score || b.ev - a.ev)[0] || null;
    const why = risk.frozen ? 'Injured in game: frozen' : out ? `Injury: ${risk.status}` : risk.notStarter ? 'Not the projected starter' : thin ? 'Not enough season data' : quest ? 'Questionable' : risk.qbBattle ? 'Starting QB unclear' : '';
    const verdict = !best || best.score < 65 ? 'Pass' : best.score >= 85 ? 'Strong' : 'Lean';
    return { ...x, model, raw, bookP, proj: mean, mktMedian: med[x.stat] ?? null, best, verdict, why };
  });
}
function grade(rank) { if (rank == null) return '–'; return rank <= 6 ? 'A' : rank <= 12 ? 'B' : rank <= 20 ? 'C' : rank <= 26 ? 'D' : 'F'; }

module.exports = { load, project, propEdges, grade, marketContext, norm, nflv, sameAbbr, getModel: () => MODEL };
