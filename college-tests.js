'use strict';
// college-tests.js: offline tests for the college SHADOW picks (college.js + its wiring in server.js). Run: node college-tests.js
// No network, no real config, no data/: everything runs on a temp dir with mocked Odds API / Polymarket responses.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const C = require('./college'), S2 = require('./score2');
let pass = 0, fail = 0;
const T = async (name, fn) => { try { C._reset(); await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n       ')); } };
globalThis.fetch = async u => { throw new Error('unmocked network call: ' + String(u).replace(/apiKey=[^&]*/, 'apiKey=…')); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'college-')), FILE = path.join(TMP, 'college-shadow.json');
const NOW = Date.parse('2026-11-29T12:00:00Z'), START = '2026-11-29T20:00:00Z';
const on = { collegePicks: { enabled: true } }, onTop = { collegePicks: { enabled: true, showInTop: true } };
const reset = () => { try { fs.unlinkSync(FILE); } catch {} };

// ---- fixtures ----
const bk = (key, h, a, home = 'Bucknell Bison', away = 'Penn Quakers') => ({ key, title: key, markets: [{ key: 'h2h', outcomes: [{ name: home, price: h }, { name: away, price: a }] }] });
const EV = (o = {}) => ({ id: 'ev1', sport_key: 'basketball_ncaab', commence_time: START, home_team: 'Bucknell Bison', away_team: 'Penn Quakers',
  bookmakers: [bk('draftkings', 1.60, 2.40), bk('fanduel', 1.62, 2.30), bk('betmgm', 1.58, 2.45)], ...o });
const side = (name, nick, abbr, long) => ({ description: nick, team: { name, abbreviation: abbr }, long });
const mlMarket = (o = {}) => ({ slug: 'aec-cbb-buck-penn-2026-11-29', marketType: 'moneyline', status: 'MARKET_STATUS_OPEN', marketSides: [side('Bucknell', 'Bison', 'buck', true), side('Penn', 'Quakers', 'penn', false)], bestBidQuote: { value: '0.50' }, bestAskQuote: { value: '0.52' }, ...o });
const pmEvent = (o = {}, m = {}) => ({ slug: 'cbb-buck-penn-2026-11-29', title: 'Bucknell vs. Penn', startTime: START, closed: false, markets: [mlMarket(m)], ...o });
// a Polymarket getter that serves search hits + the full event, and records every path it was asked for
const mkPm = (evs, full) => { const calls = []; const f = async p => { calls.push(p);
  if (p.startsWith('/v1/search')) return { events: evs }; if (p.startsWith('/v1/events/slug/')) { const s = decodeURIComponent(p.split('/').pop()); const e = (full || evs).find(x => x.slug === s); if (!e) throw new Error('404'); return { event: e }; } throw new Error('unexpected ' + p); }; f.calls = calls; return f; };
const cons = ev => C.consensus(ev);

(async () => {
  console.log('college-tests');
  // ---------- pWin: the books.js no-vig consensus ----------
  await T('consensus: each book de-vigged as (1/a)/(1/a+1/b), median across books when Pinnacle is absent (books.js digest rules)', () => {
    const dv = (h, a) => (1 / h) / (1 / h + 1 / a), want = [dv(1.60, 2.40), dv(1.62, 2.30), dv(1.58, 2.45)].sort((x, y) => x - y);
    const c = cons(EV()); assert.strictEqual(c.pHome, +want[1].toFixed(4)); assert.strictEqual(c.pAway, +(1 - want[1]).toFixed(4)); assert.strictEqual(c.books, 3); assert.strictEqual(c.sharp, false);
    assert.ok(Math.abs(c.pHome + c.pAway - 1) < 1e-3);
  });
  await T('consensus: Pinnacle\'s own number wins when it has the game (sharp), and the other books are ignored', () => {
    const e = EV({ bookmakers: [bk('draftkings', 1.60, 2.40), bk('pinnacle', 1.90, 1.95), bk('fanduel', 1.62, 2.30)] }); const c = cons(e);
    assert.strictEqual(c.sharp, true); assert.strictEqual(c.pHome, +((1 / 1.9) / (1 / 1.9 + 1 / 1.95)).toFixed(4));
  });
  await T('consensus: books with a missing/odd market, wrong team names, or prices <= 1 are skipped; none left = null (no pick)', () => {
    const odd = { key: 'x', markets: [{ key: 'spreads', outcomes: [] }] }, three = { key: 'y', markets: [{ key: 'h2h', outcomes: [{ name: 'Bucknell Bison', price: 2 }, { name: 'Penn Quakers', price: 2 }, { name: 'Draw', price: 9 }] }] };
    assert.strictEqual(cons(EV({ bookmakers: [odd, three, bk('z', 1.5, 2.5, 'Other', 'Team')] })), null); assert.strictEqual(cons(EV({ bookmakers: [bk('z', 1.0, 2.5)] })), null); assert.strictEqual(cons(EV({ bookmakers: [] })), null);
    assert.strictEqual(cons(EV({ home_team: '', bookmakers: [bk('z', 1.6, 2.4)] })), null); assert.strictEqual(cons(EV({ bookmakers: [odd, bk('d', 1.6, 2.4)] })).books, 1);
  });
  await T('the book list and sports are the board\'s: BOOKS equals books.js, sports are americanfootball_ncaaf and basketball_ncaab', () => {
    const src = fs.readFileSync(path.join(__dirname, 'books.js'), 'utf8'); assert.strictEqual(src.match(/const BOOKS = '([^']+)'/)[1], C.BOOKS);
    assert.deepStrictEqual(Object.values(C.SPORTS).map(s => s.key).sort(), ['americanfootball_ncaaf', 'basketball_ncaab']);
  });
  // ---------- EV check ----------
  await T('EV check uses fee 0.07*p*(1-p): cost .40, pWin .60 -> fee .0168, edge .1832, pick, s2 100; same fee as score2', () => {
    assert.strictEqual(C.FEE, 0.07); const c = C.check(0.40, 0.60); assert.strictEqual(c.fee, 0.0168); assert.strictEqual(c.edge, 0.1832); assert.ok(c.inBand && c.v2pick); assert.strictEqual(c.s2, 100);
    assert.strictEqual(+C.feeOf(0.4).toFixed(4), S2.calEdge({ cost: 0.4, pWin: 0.6 }, 'nfl').fee);
  });
  await T('the fee decides the threshold: a raw 15c gap is NOT a pick once the fee is paid; edge exactly 15c is', () => {
    assert.strictEqual(C.check(0.40, 0.55).v2pick, false); const p = 0.40, fee = 0.07 * p * (1 - p); assert.strictEqual(C.check(p, p + fee + 0.15).v2pick, true);
  });
  await T('20-80c band: a 15c+ edge outside the band scores 0 and is no pick; bad inputs give null', () => {
    for (const cost of [0.15, 0.19, 0.81]) { const c = C.check(cost, Math.min(0.99, cost + 0.30)); assert.strictEqual(c.inBand, false); assert.strictEqual(c.v2pick, false); assert.strictEqual(c.s2, 0); }
    assert.strictEqual(C.check(0.20, 0.50).inBand, true); assert.strictEqual(C.check(0.80, 0.99).inBand, true); assert.strictEqual(C.check(0, 0.5), null); assert.strictEqual(C.check(0.5, 1), null);
  });
  await T('raw consensus, no calibration: score2 CAL has no college entry and college.js never uses CAL/calEdge', () => {
    assert.ok(!('cfb' in S2.CAL) && !('cbb' in S2.CAL) && !('college' in S2.CAL));
    assert.ok(!/S2\.CAL|calEdge|annotateV2/.test(fs.readFileSync(path.join(__dirname, 'college.js'), 'utf8').replace(/\/\/.*$/gm, '')));
  });
  // ---------- venue ----------
  await T('venue match is EXACT on both teams ("school + nickname" = the Odds API name): Michigan never pairs with Michigan State', () => {
    const ev = EV({ home_team: 'Michigan State Spartans', away_team: 'Ohio State Buckeyes' });
    const wrong = mlMarket({ marketSides: [side('Michigan', 'Wolverines', 'mich', true), side('Ohio State', 'Buckeyes', 'osu', false)] });
    const right = mlMarket({ marketSides: [side('Michigan State', 'Spartans', 'msu', true), side('Ohio State', 'Buckeyes', 'osu', false)] });
    assert.strictEqual(C.matchMarket(ev, wrong), null); assert.deepStrictEqual(C.matchMarket(ev, right), { yesIs: 'home' });
    assert.deepStrictEqual(C.matchMarket(EV(), mlMarket()), { yesIs: 'home' }); assert.deepStrictEqual(C.matchMarket(EV({ home_team: 'Penn Quakers', away_team: 'Bucknell Bison' }), mlMarket()), { yesIs: 'away' });
    assert.strictEqual(C.matchMarket(EV(), mlMarket({ marketSides: [side('Bucknell', 'Bison', 'b', true), side('Lehigh', 'Mountain Hawks', 'l', false)] })), null);
    assert.strictEqual(C.matchMarket(EV(), mlMarket({ marketSides: [side('Bucknell', 'Bison', 'b', true)] })), null);
    assert.deepStrictEqual(C.matchMarket(EV({ home_team: 'Colorado State Rams', away_team: "Saint John's Red Storm" }), mlMarket({ marketSides: [side('Colorado St.', 'Rams', 'c', true), side("St. John's", 'Red Storm', 's', false)] })), { yesIs: 'home' });
  });
  await T('findVenue: only same-league (cbb-/cfb-) events within 12h of tip count; closed, halted, other-league and wrong-day events give no venue', async () => {
    const sp = C.SPORTS.ncaab, ev = EV();
    const v = await C.findVenue(ev, sp, mkPm([pmEvent()])); assert.strictEqual(v.marketSlug, 'aec-cbb-buck-penn-2026-11-29'); assert.strictEqual(v.ask, 0.52); assert.strictEqual(v.bid, 0.5); assert.strictEqual(v.yesIs, 'home');
    assert.strictEqual(await C.findVenue(ev, sp, mkPm([pmEvent({ slug: 'nba-buck-penn-2026-11-29' })])), null);
    assert.strictEqual(await C.findVenue(ev, sp, mkPm([pmEvent({ closed: true })])), null);
    assert.strictEqual(await C.findVenue(ev, sp, mkPm([pmEvent({ startTime: '2026-11-28T01:00:00Z' })])), null);
    assert.strictEqual(await C.findVenue(ev, sp, mkPm([pmEvent()], [pmEvent({}, { status: 'MARKET_STATUS_HALTED' })])), null);
    assert.strictEqual(await C.findVenue(ev, sp, async () => { throw new Error('429'); }), null);
  });
  await T('sidesFor prices like model.js: YES = ask, NO = 1 - bid; one side per game after dedupe; thin (>15c) or extreme (<4c, >96c) quotes are skipped', () => {
    const e = EV(), c = cons(e), v = { yesIs: 'home', bid: 0.50, ask: 0.52, marketSlug: 'm', eventSlug: 'e', sport: 'ncaab', league: 'NCAAB' };
    const s = C.sidesFor(e, c, v); assert.deepStrictEqual(s.map(x => [x.side, x.cost]), [['yes', 0.52], ['no', 0.5]]);
    assert.strictEqual(s[0].team, 'Bucknell Bison'); assert.strictEqual(s[1].team, 'Penn Quakers'); assert.strictEqual(s[0].pWin, c.pHome); assert.strictEqual(s[1].pWin, c.pAway);
    const flipped = C.sidesFor(e, c, { ...v, yesIs: 'away' }); assert.strictEqual(flipped[0].team, 'Penn Quakers'); assert.strictEqual(flipped[0].pWin, c.pAway);
    assert.strictEqual(C.sidesFor(e, c, { ...v, bid: 0.30, ask: 0.52 }).length, 0); assert.strictEqual(C.sidesFor(e, c, { ...v, bid: 0.01, ask: 0.03 }).length, 0); assert.strictEqual(C.sidesFor(e, c, { ...v, bid: 0.97, ask: 0.99 }).length, 0);
    assert.deepStrictEqual(C.sidesFor(e, c, { ...v, bid: null, ask: 0.52 }).map(x => x.side), ['yes']);
    assert.strictEqual(C.dedupe(s).length, 1);
  });
  await T('both-sides dedupe: one pick per game, the higher score (ties: bigger edge); a re-sighting never adds the other side', () => {
    const lo = C.dedupe([{ gameKey: 'g', s2: 20, edge: 0.03, id: 'x' }, { gameKey: 'g', s2: 60, edge: 0.09, id: 'y' }, { gameKey: 'h', s2: 5, edge: 0.01, id: 'z' }]); assert.deepStrictEqual(lo.map(p => p.id).sort(), ['y', 'z']);
    assert.strictEqual(C.dedupe([{ gameKey: 'g', s2: 0, edge: -0.1, id: 'a' }, { gameKey: 'g', s2: 0, edge: -0.02, id: 'b' }])[0].id, 'b');
    const e = EV({ bookmakers: [bk('a', 1.45, 2.9), bk('b', 1.47, 2.8), bk('c', 1.46, 2.85)] }), c = cons(e);
    const sides = C.sidesFor(e, c, { yesIs: 'home', bid: 0.50, ask: 0.52, marketSlug: 'm', eventSlug: 'e', sport: 'ncaab', league: 'NCAAB' }), d = C.dedupe(sides); assert.strictEqual(d.length, 1);
    const rec = []; C.record(rec, d, NOW); C.record(rec, sides, NOW + 1000); assert.strictEqual(rec.length, 1);
  });
  // ---------- full pass ----------
  const oddsFor = (evs, ncaaf = []) => { const calls = []; const f = async k => { calls.push(k); return k === 'basketball_ncaab' ? evs : ncaaf; }; f.calls = calls; return f; };
  const strongEv = EV({ bookmakers: [bk('a', 1.38, 3.2), bk('b', 1.40, 3.1), bk('c', 1.39, 3.15)] }); // consensus ~0.70 for Bucknell vs ask .52 -> edge ~16c
  await T('flag off (the default): tick makes no call and writes no file; view is empty; topPlays is null', async () => {
    reset(); const odds = oddsFor([strongEv]), pm = mkPm([pmEvent()]);
    for (const cfg of [{}, { collegePicks: {} }, { collegePicks: { enabled: false, showInTop: true } }, null]) {
      assert.deepStrictEqual(await C.tick({ cfg, file: FILE, odds, pm, now: NOW }), { skipped: 'off' }); assert.ok(!fs.existsSync(FILE)); assert.strictEqual(C.topPlays(cfg, FILE), null);
      const v = C.view(cfg, FILE); assert.strictEqual(v.enabled, false); assert.strictEqual(v.picks.length, 0); }
    assert.strictEqual(odds.calls.length, 0); assert.strictEqual(pm.calls.length, 0); assert.deepStrictEqual(C.flags({}), { enabled: false, showInTop: false });
    assert.deepStrictEqual(await C.tick({ cfg: on, file: FILE, hasKey: false, odds, pm, now: NOW }), { skipped: 'no odds key' }); assert.strictEqual(odds.calls.length, 0);
  });
  await T('flag on: one h2h odds call per sport, a pre-game pick is recorded to its own file only, a second tick adds no duplicate and no new odds call (cached)', async () => {
    reset(); const odds = oddsFor([strongEv]), pm = mkPm([pmEvent()]);
    const r = await C.tick({ cfg: on, file: FILE, odds, pm, now: NOW }); assert.strictEqual(r.added, 1); assert.deepStrictEqual(odds.calls.sort(), ['americanfootball_ncaaf', 'basketball_ncaab']);
    await C.tick({ cfg: on, file: FILE, odds, pm, now: NOW + 5 * 60e3 }); assert.strictEqual(odds.calls.length, 2);
    const l = JSON.parse(fs.readFileSync(FILE, 'utf8')); assert.strictEqual(l.length, 1); assert.strictEqual(l[0].side, 'yes'); assert.strictEqual(l[0].team, 'Bucknell Bison'); assert.strictEqual(l[0].v2pick, true); assert.strictEqual(l[0].result, null); assert.strictEqual(l[0].cost, 0.52); assert.strictEqual(l[0].books, 3);
    assert.deepStrictEqual(fs.readdirSync(TMP), ['college-shadow.json']);
    await C.tick({ cfg: on, file: FILE, odds, pm, now: NOW + 61 * 60e3 }); assert.strictEqual(odds.calls.length, 4); // refreshed after oddsRefreshMin (60)
  });
  await T('odds credit guard: at most collegePicks.maxOddsCallsPerDay calls a day; an Odds API error is recorded, never thrown, and never echoes the key', async () => {
    reset(); let n = 0; const odds = async () => { n++; return []; };
    await C.tick({ cfg: { collegePicks: { enabled: true, maxOddsCallsPerDay: 2, oddsRefreshMin: 0.001 } }, file: FILE, odds, pm: mkPm([]), now: NOW }); await C.tick({ cfg: { collegePicks: { enabled: true, maxOddsCallsPerDay: 2, oddsRefreshMin: 0.001 } }, file: FILE, odds, pm: mkPm([]), now: NOW + 60e3 });
    assert.strictEqual(n, 2); assert.strictEqual(C.view(on, FILE).status.lastError, 'odds call cap reached for today');
    C._reset(); const bad = async () => { throw new Error('Odds API 401'); }; const w=console.warn; console.warn=()=>{}; try { await C.tick({ cfg: on, file: FILE, odds: bad, pm: mkPm([]), now: NOW }); assert.strictEqual(C.view(on, FILE).status.lastError, 'Odds API 401'); } finally { console.warn=w; }
    const d = C.makeDeps('SECRETKEY123', async (u) => ({ ok: false, status: 401, url: u, json: async () => ({}) })); return assert.rejects(d.odds('basketball_ncaab'), e => !/SECRETKEY123/.test(e.message) && /401/.test(e.message));
  });
  await T('401/403 backoff: a 401 stops further odds calls (no cap burn), logs once, and resumes after 6h or when the key changes; 403 is the same; a 500 is not a backoff', async () => {
    reset(); let n = 0, warns = []; const bad = async () => { n++; throw new Error('Odds API 401'); };
    const orig = console.warn; console.warn = (...a) => warns.push(a.map(String).join(' '));
    try {
      assert.strictEqual(C.AUTH_BACKOFF_MS, 6 * 3600e3);
      const cfgA = { collegePicks: { enabled: true, oddsRefreshMin: 0.001 }, oddsApiKey: 'KEY-A' };
      await C.tick({ cfg: cfgA, file: FILE, odds: bad, pm: mkPm([]), now: NOW });
      assert.strictEqual(n, 1); // first sport 401s; the other sport is not called
      assert.strictEqual(C.view(cfgA, FILE).status.oddsCallsToday, 0); // 401 does not count against the 60/day cap
      assert.strictEqual(C.view(cfgA, FILE).status.lastError, 'Odds API 401');
      assert.strictEqual(warns.length, 1); assert.ok(/\[college\] Odds API 401: stopping odds calls for 6h or until the key changes/.test(warns[0]));
      assert.ok(!/KEY-A/.test(warns.join(' ')));
      await C.tick({ cfg: cfgA, file: FILE, odds: bad, pm: mkPm([]), now: NOW + 60e3 });
      await C.tick({ cfg: cfgA, file: FILE, odds: bad, pm: mkPm([]), now: NOW + 5 * 3600e3 });
      assert.strictEqual(n, 1); assert.strictEqual(warns.length, 1); // still in backoff, no new log
      // 6h later: one retry
      await C.tick({ cfg: cfgA, file: FILE, odds: bad, pm: mkPm([]), now: NOW + C.AUTH_BACKOFF_MS });
      assert.strictEqual(n, 2); assert.strictEqual(warns.length, 1); // still the same key, still log once
      // a new key clears the backoff immediately
      const cfgB = { collegePicks: { enabled: true, oddsRefreshMin: 0.001 }, oddsApiKey: 'KEY-B' };
      await C.tick({ cfg: cfgB, file: FILE, odds: bad, pm: mkPm([]), now: NOW + C.AUTH_BACKOFF_MS + 1000 });
      assert.strictEqual(n, 3); assert.strictEqual(warns.length, 2); assert.ok(/401/.test(warns[1]));
      // 403 is the same: one call, no cap burn, one log, then silence until backoff
      C._reset(); n = 0; warns = []; const forb = async () => { n++; throw new Error('Odds API 403'); };
      const cfgC = { collegePicks: { enabled: true, oddsRefreshMin: 0.001 }, oddsApiKey: 'KEY-C' };
      await C.tick({ cfg: cfgC, file: FILE, odds: forb, pm: mkPm([]), now: NOW });
      await C.tick({ cfg: cfgC, file: FILE, odds: forb, pm: mkPm([]), now: NOW + 60e3 });
      assert.strictEqual(n, 1); assert.strictEqual(C.view(cfgC, FILE).status.oddsCallsToday, 0);
      assert.strictEqual(warns.length, 1); assert.ok(/Odds API 403: stopping odds calls/.test(warns[0]));
      // a 500 is counted and retried (no backoff)
      C._reset(); n = 0; warns = []; const boom = async () => { n++; throw new Error('Odds API 500'); };
      const cfgD = { collegePicks: { enabled: true, oddsRefreshMin: 0.001 }, oddsApiKey: 'KEY-D' };
      await C.tick({ cfg: cfgD, file: FILE, odds: boom, pm: mkPm([]), now: NOW });
      await C.tick({ cfg: cfgD, file: FILE, odds: boom, pm: mkPm([]), now: NOW + 60e3 });
      assert.strictEqual(n, 4); // two sports × two ticks, no backoff
      assert.strictEqual(C.view(cfgD, FILE).status.oddsCallsToday, 4);
      assert.strictEqual(warns.length, 0);
    } finally { console.warn = orig; }
  });
  await T('pre-game only: a game already tipped off (or more than 36h away) is never recorded', async () => {
    reset(); const odds = oddsFor([{ ...strongEv, commence_time: '2026-11-29T11:00:00Z' }]); const pm = mkPm([pmEvent({ startTime: '2026-11-29T11:00:00Z' })]);
    await C.tick({ cfg: on, file: FILE, odds, pm, now: NOW }); assert.ok(!fs.existsSync(FILE));
    C._reset(); const far = oddsFor([{ ...strongEv, commence_time: '2026-12-02T20:00:00Z' }]); await C.tick({ cfg: on, file: FILE, odds: far, pm: mkPm([pmEvent({ startTime: '2026-12-02T20:00:00Z' })]), now: NOW }); assert.ok(!fs.existsSync(FILE));
    const l = []; C.record(l, [{ ...C.sidesFor(strongEv, cons(strongEv), { yesIs: 'home', bid: 0.5, ask: 0.52, marketSlug: 'm', eventSlug: 'e', sport: 'ncaab', league: 'NCAAB' })[0], start: '2026-11-29T11:00:00Z' }], NOW); assert.strictEqual(l.length, 0);
  });
  await T('no venue price, no pick: a game with consensus but no Polymarket moneyline is skipped (no substitute price)', async () => {
    reset(); const r = await C.tick({ cfg: on, file: FILE, odds: oddsFor([strongEv]), pm: mkPm([]), now: NOW }); assert.strictEqual(r.candidates, 0); assert.ok(!fs.existsSync(FILE));
  });
  await T('picks with no edge (s2 0) are not recorded; a higher-scoring other side replaces an ungraded pick; a graded pick is never replaced', () => {
    const base = { gameKey: 'g', start: START, edge: 0.05 }, l = [];
    C.record(l, [{ ...base, id: 'g|yes', s2: 0, edge: -0.1 }], NOW); assert.strictEqual(l.length, 0);
    C.record(l, [{ ...base, id: 'g|yes', s2: 30 }], NOW); C.record(l, [{ ...base, id: 'g|no', s2: 80, edge: 0.12 }], NOW + 1); assert.strictEqual(l.length, 1); assert.strictEqual(l[0].id, 'g|no');
    l[0].result = 'win'; C.record(l, [{ ...base, id: 'g|yes', s2: 100, edge: 0.2 }], NOW + 2); assert.strictEqual(l[0].id, 'g|no');
  });
  await T('shadow list never reaches Top Plays: showInTop off -> topPlays null even with picks; on -> only open v2 picks', async () => {
    reset(); const weak = EV({ id: 'ev2', bookmakers: [bk('a', 1.9, 1.95), bk('b', 1.9, 1.95), bk('c', 1.9, 1.95)] }), pmw = pmEvent({ slug: 'cbb-weak-2026-11-29' }, { slug: 'aec-cbb-weak' });
    const pm = mkPm([pmEvent(), pmw]); await C.tick({ cfg: on, file: FILE, odds: oddsFor([strongEv]), pm, now: NOW });
    assert.strictEqual(C.topPlays(on, FILE), null); assert.strictEqual(C.topPlays({ collegePicks: { enabled: false, showInTop: true } }, FILE), null);
    const l = JSON.parse(fs.readFileSync(FILE, 'utf8')); l.push({ ...l[0], id: 'ev9|no', gameKey: 'ev9', v2pick: false, s2: 10, edge: 0.02 }); fs.writeFileSync(FILE, JSON.stringify(l));
    const top = C.topPlays(onTop, FILE); assert.strictEqual(top.length, 1); assert.ok(top[0].v2pick);
  });
  await T('never fed to autobet/buying: no production module requires college.js or reads college-shadow.json; /api/top only diverts when both flags are on', () => {
    const isStandalone = f => /(?:^|-)(coverage|measure|latency|backtest)\.js$/.test(f) || /^(college|college-tests|server)\.js$/.test(f);
    const scanned = fs.readdirSync(__dirname).filter(f => f.endsWith('.js') && !isStandalone(f));
    assert.ok((scanned.includes('autobet.js') || !fs.existsSync(path.join(__dirname, 'autobet.js'))) && scanned.includes('picks.js') && scanned.includes('books.js') && scanned.includes('arb-bot.js'));
    assert.ok(!scanned.includes('college-coverage.js') && !scanned.some(f => /-(?:measure|latency)\.js$/.test(f)));
    for (const f of scanned) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8'); assert.ok(!/require\(['"]\.\/college['"]\)|college-shadow/.test(src), f + ' must not touch the college shadow list'); }
    const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    assert.ok(/const tp = COLLEGE\.topPlays\(B\.config\(\), COLLEGE_FILE\); if \(tp\) return send/.test(srv));
    assert.strictEqual((srv.match(/COLLEGE\./g) || []).length, 4); // view, topPlays, tick, makeDeps
    assert.ok(!/COLLEGE[^;\n]*(autobet|placeOrder|liveTrade|order)/i.test(srv.split('\n').filter(l => /COLLEGE\./.test(l)).join('\n').replace(/\/\/.*$/gm, '')));
    assert.ok(!/placeOrder|\/v1\/order|method:\s*['"]POST/.test(fs.readFileSync(path.join(__dirname, 'college.js'), 'utf8'))); // read-only: no order path in the module
  });
  // ---------- grading ----------
  const resolved = (winner, o = {}) => ({ slug: 'aec-cbb-buck-penn-2026-11-29', status: 'MARKET_STATUS_RESOLVED', outcomes: '["Yes","No"]', outcomePrices: winner === 'yes' ? '["1","0"]' : winner === 'no' ? '["0","1"]' : '["0.5","0.5"]', ...o });
  await T('grading: only RESOLVED (final) markets; open/closed/resolving/missing stay ungraded; win/loss profit uses the 0.07 fee; a void is closed out with no profit', () => {
    const p = { side: 'yes', cost: 0.40 }, fee = 0.07 * 0.4 * 0.6;
    for (const m of [null, {}, { status: 'MARKET_STATUS_OPEN' }, { status: 'MARKET_STATUS_CLOSED' }, { status: 'MARKET_STATUS_RESOLVING' }, { status: 'MARKET_STATUS_RESOLVED' }]) assert.strictEqual(C.gradeOne(p, m), null);
    const w = C.gradeOne(p, resolved('yes')); assert.strictEqual(w.result, 'win'); assert.strictEqual(w.profit, +(1 - 0.4 - fee).toFixed(4));
    const l = C.gradeOne(p, resolved('no')); assert.strictEqual(l.result, 'loss'); assert.strictEqual(l.profit, +(-0.4 - fee).toFixed(4));
    assert.strictEqual(C.gradeOne({ side: 'no', cost: 0.4 }, resolved('no')).result, 'win'); const v = C.gradeOne(p, resolved('half')); assert.strictEqual(v.result, 'void'); assert.strictEqual(v.profit, 0);
  });
  await T('grading pass: skips games not yet started/too fresh, only asks for ungraded ones, re-checks no sooner than 10 min, max 10 a pass, survives lookup errors', async () => {
    const mk = (id, start, o = {}) => ({ id, eventSlug: 'e-' + id, slug: 's-' + id, side: 'yes', cost: 0.4, start, s2: 50, result: null, ...o });
    const list = [mk('future', '2026-11-30T20:00:00Z'), mk('justStarted', '2026-11-29T11:00:00Z'), mk('done', '2026-11-28T20:00:00Z', { result: 'win', profit: 0.5 }), mk('over', '2026-11-28T20:00:00Z'), mk('open', '2026-11-28T21:00:00Z'), mk('boom', '2026-11-28T22:00:00Z')];
    const asked = []; const pm = async p => { const s = decodeURIComponent(p.split('/').pop()); asked.push(s); if (s === 'e-boom') throw new Error('net');
      return { event: { markets: [s === 'e-over' ? resolved('no', { slug: 's-over' }) : { slug: 's-' + s.slice(2), status: 'MARKET_STATUS_OPEN' }] } }; };
    const r = await C.grade(list, pm, { now: NOW }); assert.deepStrictEqual(asked.sort(), ['e-boom', 'e-open', 'e-over']); assert.strictEqual(r.graded, 1);
    assert.strictEqual(list.find(p => p.id === 'over').result, 'loss'); assert.strictEqual(list.find(p => p.id === 'open').result, null); assert.strictEqual(list.find(p => p.id === 'done').profit, 0.5);
    asked.length = 0; await C.grade(list, pm, { now: NOW + 60e3 }); assert.deepStrictEqual(asked, []); asked.length = 0; await C.grade(list, pm, { now: NOW + 11 * 60e3 }); assert.deepStrictEqual(asked.sort(), ['e-boom', 'e-open']);
    const many = Array.from({ length: 30 }, (_, i) => mk('m' + i, '2026-11-28T20:00:00Z')); asked.length = 0; await C.grade(many, async p => { asked.push(p); return {}; }, { now: NOW }); assert.strictEqual(asked.length, 10);
  });
  await T('end to end: a recorded pick is graded from the Polymarket resolution once the game is final, and shows in the read-only view with ROI by score bucket', async () => {
    reset(); await C.tick({ cfg: on, file: FILE, odds: oddsFor([strongEv]), pm: mkPm([pmEvent()]), now: NOW });
    const later = Date.parse(START) + 4 * 3600e3, full = pmEvent({}, { status: 'MARKET_STATUS_RESOLVED', outcomes: '["Yes","No"]', outcomePrices: '["1","0"]' }), before = fs.readFileSync(FILE, 'utf8');
    const r = await C.tick({ cfg: on, file: FILE, odds: oddsFor([]), pm: mkPm([full]), now: later }); assert.strictEqual(r.graded, 1);
    const v = C.view(onTop, FILE); assert.strictEqual(v.picks[0].result, 'win'); assert.strictEqual(v.summary.graded, 1); assert.strictEqual(v.summary.byScore.length, 1); assert.ok(v.summary.roi > 0);
    assert.strictEqual(v.calibration, 'none (raw edge)'); assert.notStrictEqual(fs.readFileSync(FILE, 'utf8'), before); const frozen = fs.readFileSync(FILE, 'utf8'); C.view(onTop, FILE); assert.strictEqual(fs.readFileSync(FILE, 'utf8'), frozen); // viewing writes nothing
    assert.strictEqual(C.topPlays(onTop, FILE).length, 0); // graded/started picks are not Top Plays
  });
  await T('summary: ROI by score bucket from graded win/loss only (void and open excluded; no numbers when none)', () => {
    assert.deepStrictEqual(C.summary([]), { picks: 0, graded: 0, open: 0, roi: null, byScore: [] });
    const s = C.summary([{ s2: 100, result: 'win', profit: 0.5 }, { s2: 95, result: 'loss', profit: -0.4 }, { s2: 50, result: 'win', profit: 0.6 }, { s2: 50, result: 'void', profit: 0 }, { s2: 50, result: null }]);
    assert.strictEqual(s.graded, 3); assert.strictEqual(s.open, 1); assert.deepStrictEqual(s.byScore.find(b => b.band === '90-100'), { band: '90-100', n: 2, w: 1, l: 1, roi: 5 });
  });
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\ncollege-tests: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
