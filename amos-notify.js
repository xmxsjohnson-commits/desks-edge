'use strict';
// ntfy for a successful Amos (board UI) bet placement. Autobet/Gary is not notified here.
// Never logs the ntfy topic. A send failure must not throw to the caller.

const STAT_LABEL = {
  passYds: 'pass yds', rushYds: 'rush yds', recYds: 'rec yds', rec: 'receptions',
  td: 'TD', passTD: 'pass TD', cmp: 'completions', att: 'attempts', car: 'carries', int: 'INT',
};

function namedFromParams(params) {
  const intent = (params && params.intent) || '';
  const wire = +((params && params.price && params.price.value));
  const side = /SHORT/.test(intent) ? 'no' : 'yes';
  const price = side === 'no' ? Math.round((1 - wire) * 100) / 100 : wire;
  return { side, wire, price };
}

function propLabel(market, fallbackSlug) {
  const m = market || {};
  if (!m.player) return fallbackSlug || 'unknown market';
  const label = STAT_LABEL[m.stat] || m.stat || '';
  const line = (m.line != null && m.line !== '') ? `${m.line}+ ` : '';
  return `${m.player} ${line}${label}`.trim();
}

function formatAmosBetMessage(r, market) {
  const p = (r && r.params) || {};
  const { side, price } = namedFromParams(p);
  const qty = p.quantity;
  const cost = (+price) * (+qty);
  const cents = Number.isFinite(+price) ? `${Math.round(+price * 100)}¢` : '?¢';
  const costStr = Number.isFinite(cost) ? `$${cost.toFixed(2)}` : '';
  const prop = propLabel(market, p.marketSlug);
  return `Amos bet placed: ${prop} ${String(side).toUpperCase()} ${qty} @ ${cents} (${costStr})`;
}

// Autobet posts to the same /api/order/place and only appends gary-orders AFTER the HTTP response,
// so ownerOfOrder would mis-label a new Gary order as Amos at place time.
// Skip exits and any request that carries X-Edge-Bot: gary (autobet api() sets this on every POST).
// Everything else (board UI, Tailscale remote) is Amos.
function shouldNotifyAmos(req, r) {
  if (!r || r.exit) return false;
  const intent = r.params && r.params.intent;
  if (/SELL/.test(String(intent || ''))) return false;
  const h = (req && req.headers) || {};
  if (h['x-edge-bot'] === 'gary') return false;
  return true;
}

function redactTopic(s) {
  return String(s || '').replace(/ntfy\.sh\/[^\s)'"]+/gi, 'ntfy.sh/<topic>');
}

async function notifyAmosPlaced(r, req, opts) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : null;
  try {
    if (!shouldNotifyAmos(req, r)) return { sent: false, reason: 'skip' };
    const topic = o.topic && String(o.topic).trim();
    if (!topic) return { sent: false, reason: 'no-topic' };
    const p = (r && r.params) || {}, { side, price } = namedFromParams(p), qty = +p.quantity, cost = (+price) * qty;
    const prop = propLabel(o.market, p.marketSlug), c = Number.isFinite(+price) ? Math.round(+price * 100) + '¢' : '?¢';
    const STY = require('./notify-style');
    const res = await STY.send({ topic, who: 'amos', verb: 'BOUGHT', what: `${prop} ${String(side).toUpperCase()}`, priority: 4, tab: 'top',
      line1: `You bought ${qty} ${String(side).toUpperCase()} @ ${c}${Number.isFinite(cost) ? ' ($' + cost.toFixed(2) + ')' : ''}.`,
      line2: Number.isFinite(+price) ? `Pays $${qty.toFixed(0)} if it hits (+$${(qty - cost).toFixed(2)}).` : '' });
    const body = res.body || formatAmosBetMessage(r, o.market);
    if (log) log('[ntfy] Amos bet placed');
    return { sent: true, body };
  } catch (e) {
    if (log) log('[ntfy] ' + redactTopic(e && e.message != null ? e.message : e));
    return { sent: false, reason: 'error' };
  }
}

module.exports = {
  STAT_LABEL,
  namedFromParams,
  propLabel,
  formatAmosBetMessage,
  shouldNotifyAmos,
  redactTopic,
  notifyAmosPlaced,
};
