'use strict';
// Account P/L summary for the Results tab. Pure math: no I/O, no orders.
// Realized source (no double counting):
//   - If a market is still in snapshot.positions, use position.realized
//     (the portfolio's cumulative realized P/L for that market).
//   - Otherwise sum trade/resolution pnl for that slug from snapshot.trades.
//     Those incremental figures already landed in position.realized while the
//     row was present; using both would double-count. Trades also cover
//     markets that have dropped off the positions list after a full exit.
//   - The activity window is capped (account.js fetches 5 pages), so very old
//     dropped markets may be missing from "recorded" realized.
// Unrealized / open value: current held-side bid (or cashValue/qty if no bid)
// minus the exit fee Θ·p·(1−p) per contract, times qty, minus cost.
// Total account value = cash + open positions valued that way.

const FEE_THETA = 0.095;

function feePerContract(price) {
  const p = +price;
  if (!(p > 0 && p < 1)) return 0;
  return FEE_THETA * p * (1 - p);
}

function money4(n) {
  return Math.round((+n + Number.EPSILON) * 10000) / 10000;
}

// Polymarket timestamps sometimes have >3 fractional-second digits, which Date.parse rejects.
function parseTime(t) {
  if (t == null || t === '') return null;
  if (t instanceof Date) return isNaN(+t) ? null : t;
  if (typeof t === 'number') {
    const d = new Date(t);
    return isNaN(+d) ? null : d;
  }
  const s = String(t).replace(/(\.\d{3})\d+(Z|[+-]\d{2}:?\d{2})$/, '$1$2');
  const d = new Date(s);
  return isNaN(+d) ? null : d;
}

function dayKey(t, timeZone) {
  const d = parseTime(t);
  if (!d) return null;
  return d.toLocaleDateString('en-CA', { timeZone: timeZone || 'America/Chicago' });
}

function isNflSlug(slug) {
  return /nfl/i.test(String(slug || ''));
}

function emptySide() {
  return { realized: 0, realizedAll: 0, realizedToday: 0, unrealized: 0, openValue: 0, openCost: 0, openCount: 0 };
}

function whichOwner(ownerOfPosition, slug, pos) {
  const who = ownerOfPosition ? ownerOfPosition(pos || { slug }) : 'Amos';
  return who === 'Gary' ? 'Gary' : 'Amos';
}

function computeSummary(snap, ownerOfPosition, bids) {
  if (!snap || !snap.connected) {
    return { connected: false, error: (snap && snap.error) || 'not connected' };
  }
  if (snap.error) {
    return { connected: true, error: snap.error, cash: snap.balance ?? null, buyingPower: snap.buyingPower ?? null };
  }

  const positions = snap.positions || [];
  const trades = snap.trades || [];
  const bidMap = bids || {};
  const posBySlug = new Map();
  for (const p of positions) if (p && p.slug) posBySlug.set(p.slug, p);

  // Per-slug realized, never mixing position.realized with trade pnl on the same market.
  const realizedBySlug = new Map();
  const realizedSource = {};
  for (const p of positions) {
    if (!p || !p.slug) continue;
    realizedBySlug.set(p.slug, +p.realized || 0);
    realizedSource[p.slug] = 'position.realized';
  }
  const extra = new Map();
  for (const t of trades) {
    if (!t || !t.slug || posBySlug.has(t.slug)) continue;
    extra.set(t.slug, (extra.get(t.slug) || 0) + (+t.pnl || 0));
  }
  for (const [slug, pnl] of extra) {
    realizedBySlug.set(slug, pnl);
    realizedSource[slug] = 'trade/resolution pnl';
  }

  const sides = { Gary: emptySide(), Amos: emptySide() };
  const today = dayKey(Date.now());

  for (const [slug, realized] of realizedBySlug) {
    const who = whichOwner(ownerOfPosition, slug, posBySlug.get(slug));
    sides[who].realizedAll += realized;
    // Main "recorded" line is NFL markets plus anything still on the account,
    // so older non-NFL history in the activity window doesn't dominate the board.
    if (isNflSlug(slug) || posBySlug.has(slug)) sides[who].realized += realized;
  }

  // Today's realized is incremental trade/resolution pnl only (position.realized is lifetime).
  for (const t of trades) {
    if (!t || !t.slug) continue;
    if (dayKey(t.time) !== today) continue;
    sides[whichOwner(ownerOfPosition, t.slug, posBySlug.get(t.slug))].realizedToday += (+t.pnl || 0);
  }

  const openPositions = [];
  for (const p of positions) {
    if (!p || !(+p.qty > 0) || p.expired) continue;
    const who = whichOwner(ownerOfPosition, p.slug, p);
    const bookBid = bidMap[p.slug] != null ? +bidMap[p.slug] : null;
    const mark = bookBid != null ? bookBid : (p.value != null && +p.qty ? +p.value / +p.qty : null);
    const bidSource = bookBid != null ? 'bid' : (mark != null ? 'cashValue' : 'none');
    let fee = 0, exitValue = null, unreal = null;
    if (mark != null) {
      fee = feePerContract(mark);
      exitValue = (mark - fee) * +p.qty;
      unreal = p.cost != null ? exitValue - +p.cost : null;
    }
    sides[who].openCount += 1;
    sides[who].openCost += +p.cost || 0;
    if (exitValue != null) sides[who].openValue += exitValue;
    if (unreal != null) sides[who].unrealized += unreal;
    openPositions.push({
      slug: p.slug, by: who, side: p.side, qty: +p.qty, cost: p.cost != null ? +p.cost : null,
      mark, fee: money4(fee), exitValue: exitValue != null ? money4(exitValue) : null,
      unrealized: unreal != null ? money4(unreal) : null, bidSource,
    });
  }

  function sideOut(s) {
    return {
      realized: money4(s.realized),
      realizedAll: money4(s.realizedAll),
      realizedToday: money4(s.realizedToday),
      unrealized: money4(s.unrealized),
      openValue: money4(s.openValue),
      openCost: money4(s.openCost),
      openCount: s.openCount,
    };
  }

  const Gary = sideOut(sides.Gary);
  const Amos = sideOut(sides.Amos);
  const cash = snap.balance != null ? +snap.balance : null;
  const openValue = money4(Gary.openValue + Amos.openValue);
  const realized = money4(Gary.realized + Amos.realized);
  const realizedAll = money4(Gary.realizedAll + Amos.realizedAll);
  const realizedToday = money4(Gary.realizedToday + Amos.realizedToday);
  const unrealized = money4(Gary.unrealized + Amos.unrealized);
  const totalValue = cash != null ? money4(cash + openValue) : null;

  return {
    connected: true,
    error: null,
    cash,
    buyingPower: snap.buyingPower != null ? +snap.buyingPower : null,
    totalValue,
    realized,
    realizedAll,
    realizedToday,
    unrealized,
    openValue,
    openCost: money4(Gary.openCost + Amos.openCost),
    openCount: Gary.openCount + Amos.openCount,
    Gary,
    Amos,
    feeTheta: FEE_THETA,
    realizedMethod: 'position.realized if the market is still in the portfolio, otherwise the sum of trade/resolution pnl for that slug; never both. realized (recorded) is NFL slugs plus current positions. realizedAll is the same method over the whole activity window, including older non-NFL trades. realizedToday is today\'s incremental trade/resolution pnl only (America/Chicago).',
    asOf: snap.t || Date.now(),
    openPositions,
    realizedSource,
  };
}

module.exports = { FEE_THETA, feePerContract, money4, parseTime, dayKey, isNflSlug, computeSummary };
