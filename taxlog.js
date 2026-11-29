'use strict';
// taxlog.js: one permanent record of every buy, sale and settlement on Polymarket and Kalshi, for taxes.
// Exchanges only show recent history, so this syncs every 30 minutes into data/taxlog.json (append-only, de-duplicated)
// and exports a CSV from Settings. Owner = who placed it (You / Gary / Artie) where the board knows.
const fs = require('fs'), path = require('path');
const FILE = path.join(__dirname, 'data', 'taxlog.json');
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
const write = a => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(a)); };
const n = v => { const x = parseFloat(v && typeof v === 'object' ? v.value : v); return Number.isFinite(x) ? x : null; };

async function kalshiAll(kReq, p, key) { const out = []; let cursor = '';
  for (let i = 0; i < 20; i++) { const r = await kReq('GET', `${p}${p.includes('?') ? '&' : '?'}limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`); out.push(...(r[key] || [])); cursor = r.cursor || ''; if (!cursor) break; }
  return out; }

async function sync({ pmTrades = [], owner = () => null } = {}) {
  const L = read(), seen = new Set(L.map(x => x.id)); let added = 0;
  const add = row => { if (!row.id || seen.has(row.id)) return; seen.add(row.id); L.push(row); added++; };
  // Polymarket: trades (buys/sells, with realized P/L on sells) and settlements
  for (const t of pmTrades) {
    const time = typeof t.time === 'number' ? t.time : Date.parse(t.time);
    add({ id: `pm|${t.kind}|${t.slug}|${time}|${t.price ?? ''}|${t.qty ?? ''}`, t: time, exchange: 'Polymarket', type: t.kind === 'resolution' ? 'settlement' : 'trade',
      market: t.slug, side: t.side || '', qty: t.qty ?? null, price: t.price ?? null, fee: t.fee ?? null, amount: t.cost ?? null, pnl: t.pnl ?? null, owner: ({ Arb: 'Artie', Amos: 'You' })[t.by] || t.by || owner(t.slug) || '' });
  }
  // Kalshi: fills and settlements (needs the Kalshi key)
  try {
    const LIVE = require('./arb-live'); LIVE.kalshiKey();
    for (const f of await kalshiAll(LIVE.kReq, '/portfolio/fills', 'fills')) {
      const side = f.outcome_side || f.side || '', px = n(side === 'no' ? (f.no_price_dollars ?? f.no_price_fixed) : (f.yes_price_dollars ?? f.yes_price_fixed)) ?? (n(f.price) != null ? n(f.price) / (n(f.price) > 1 ? 100 : 1) : null);
      const qty = n(f.count_fp ?? f.count), fee = n(f.fee_cost ?? f.fees_dollars ?? f.fee);
      add({ id: `k|fill|${f.fill_id || f.trade_id || f.order_id + '|' + f.created_time}`, t: Date.parse(f.created_time || f.ts) || Date.now(), exchange: 'Kalshi', type: 'fill (' + [f.action, side].filter(Boolean).join(' ') + ')',
        market: f.ticker || f.market_ticker, side, qty, price: px, fee, amount: qty != null && px != null ? +(qty * px).toFixed(4) : null, pnl: null, owner: '', orderId: f.order_id || null, action: f.action || null, rawSide: f.side || null, outcomeSide: f.outcome_side || null }); // Kalshi's canonical outcome_side is the side (and picks the price); raw action/side kept too: the feed logs a NO purchase as 'sell no' (arb-live.js reads every fill as a buy of side@price); orderId lets arb-live.js match Artie's own fills
    }
    for (const s of await kalshiAll(LIVE.kReq, '/portfolio/settlements', 'settlements')) {
      const rev = n(s.revenue_dollars) ?? (n(s.revenue) != null ? n(s.revenue) / 100 : null), cost = n(s.yes_total_cost_dollars ?? 0) + n(s.no_total_cost_dollars ?? 0);
      add({ id: `k|settle|${s.ticker}|${s.settled_time}`, t: Date.parse(s.settled_time) || Date.now(), exchange: 'Kalshi', type: 'settlement', market: s.ticker, side: s.market_result || '',
        qty: (n(s.yes_count_fp ?? s.yes_count) || 0) + (n(s.no_count_fp ?? s.no_count) || 0), price: null, fee: n(s.fee_cost), amount: rev, pnl: rev != null && cost ? +(rev - cost).toFixed(4) : null, owner: '' });
    }
  } catch (e) { if (!/key/i.test(e.message)) console.warn('[taxlog kalshi]', e.message); }
  if (added) { L.sort((a, b) => a.t - b.t); write(L); }
  return { added, total: L.length };
}
function csv() {
  const L = read(), esc = v => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const head = ['Date (Central)', 'Exchange', 'Type', 'Market', 'Side', 'Contracts', 'Price', 'Fee', 'Amount', 'Profit/Loss', 'Placed by'];
  const rows = L.map(x => [new Date(x.t).toLocaleString('en-US', { timeZone: 'America/Chicago' }), x.exchange, x.type, x.market, x.side, x.qty, x.price, x.fee, x.amount, x.pnl, x.owner]);
  return [head, ...rows].map(r => r.map(esc).join(',')).join('\n');
}
module.exports = { sync, csv, count: () => read().length };
