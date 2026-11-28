'use strict';
// Local ownership ledger: which account orders/positions were placed by Gary (autobet).
// Polymarket US POST /v1/orders has no client order id / tag field, so this file is the source of truth.
// Anything on the account not listed here is treated as Amos (manual).
const fs = require('fs');
const path = require('path');

const GARY_PATH = path.join(__dirname, 'data', 'gary-orders.json');
// Bot #3 (Kalshi↔Polymarket arb) ledger. Arb legs are a hedged pair held to settlement: never exited like a pick.
const ARB_PATH = path.join(__dirname, 'data', 'arb-orders.json');
function loadArbOrders() { try { const j = JSON.parse(fs.readFileSync(ARB_PATH, 'utf8')); if (j && Array.isArray(j.orders)) return j; } catch {} return { orders: [] }; }
function appendArbOrder(rec) {
  const L = loadArbOrders(); const orderId = rec.orderId || rec.id || null;
  if (orderId && L.orders.some(o => o.orderId === orderId)) return null;
  L.orders.push({ orderId, slug: rec.slug || rec.marketSlug || null, side: rec.side || null, price: rec.price != null ? +rec.price : null, qty: rec.qty != null ? +rec.qty : null,
    pairKey: rec.pairKey || null, kalshiTicker: rec.kalshiTicker || null, time: rec.time || Date.now() });
  fs.mkdirSync(path.dirname(ARB_PATH), { recursive: true }); fs.writeFileSync(ARB_PATH, JSON.stringify(L, null, 2)); return L;
}
function arbIndex() { const ids = new Set(), slugs = new Set(); for (const o of loadArbOrders().orders) { if (o.orderId) ids.add(String(o.orderId)); if (o.slug) slugs.add(o.slug); } return { ids, slugs }; }
const isArbSlug = slug => !!slug && arbIndex().slugs.has(slug);

// [auditfix B3] Atomic writes (tmp + fsync + rename). A missing file is a fresh start; a file that exists but won't
// parse returns { orders: [], corrupt: true } so readers keep working, autobet blocks new buys, and saves refuse to
// overwrite it (Gary's ownership history is never wiped by a truncated write).
function atomicWriteJSON(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(obj, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
let lastGaryErrLog = 0;
function loadGaryOrders() {
  let text;
  try { text = fs.readFileSync(GARY_PATH, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { orders: [] };
    return garyCorrupt(`read failed: ${e.message}`);
  }
  try {
    const j = JSON.parse(text);
    if (j && Array.isArray(j.orders)) return j;
    return garyCorrupt('no orders array');
  } catch (e) { return garyCorrupt(`parse failed: ${e.message}`); }
}
function garyCorrupt(why) {
  if (Date.now() - lastGaryErrLog > 60000) { lastGaryErrLog = Date.now(); console.error(`[owner] gary-orders.json CORRUPT (${why}): Gary buys blocked; not overwriting it.`); }
  return { orders: [], corrupt: true, corruptReason: why };
}

function saveGaryOrders(L) {
  if (L && L.corrupt) throw new Error('gary-orders.json is corrupt; refusing to overwrite it');
  atomicWriteJSON(GARY_PATH, L);
}

function appendGaryOrder(rec) {
  if (!rec) return null;
  const L = loadGaryOrders();
  const orderId = rec.orderId || rec.id || null;
  const slug = rec.slug || rec.marketSlug || null;
  if (orderId && L.orders.some((o) => o.orderId && o.orderId === orderId)) return L.orders.find((o) => o.orderId === orderId);
  const entry = {
    orderId: orderId || null,
    slug,
    side: rec.side || (String(rec.intent || '').includes('SHORT') ? 'no' : 'yes'),
    price: rec.price != null ? +rec.price : null,
    qty: rec.qty != null ? +rec.qty : (rec.quantity != null ? +rec.quantity : null),
    time: rec.time || rec.t || Date.now(),
    score: rec.score != null ? +rec.score : null, // board score at buy time (Hits & misses by score band)
    verdict: rec.verdict || (rec.score != null ? (+rec.score >= 85 ? 'Strong' : +rec.score >= 65 ? 'Lean' : 'Pass') : null),
    ...(!orderId && rec.status === 'pending' ? { pending: true } : {}), // [auditfix2 B7] written BEFORE the POST; tagged with the order id after
  };
  L.orders.push(entry);
  saveGaryOrders(L);
  return entry;
}

// [auditfix2 B7] A "pending" row (orderId null) is written before the place POST so the order is Gary's even if the
// response is lost. These two calls finish it: tag it with the exchange order id, or drop it if the order was refused.
function tagGaryOrder(slug, time, orderId) {
  if (!slug || !time || !orderId) return null;
  const L = loadGaryOrders(); if (L.corrupt) return null;
  if (L.orders.some((o) => o.orderId && String(o.orderId) === String(orderId))) return L.orders.find((o) => String(o.orderId) === String(orderId));
  const row = L.orders.find((o) => !o.orderId && o.slug === slug && +o.time === +time);
  if (!row) return null;
  row.orderId = String(orderId); delete row.pending;
  saveGaryOrders(L);
  return row;
}
function dropPendingGaryOrder(slug, time) {
  const L = loadGaryOrders(); if (L.corrupt) return false;
  const n = L.orders.length;
  L.orders = L.orders.filter((o) => !(!o.orderId && o.pending && o.slug === slug && +o.time === +time));
  if (L.orders.length === n) return false;
  saveGaryOrders(L); return true;
}

function garyIndex() {
  const ids = new Set();
  const slugs = new Set();
  for (const o of loadGaryOrders().orders) {
    if (o.orderId) ids.add(String(o.orderId));
    if (o.slug) slugs.add(o.slug);
  }
  return { ids, slugs };
}

function ownerOfOrder(o) {
  const A = arbIndex(), aid = o && (o.id || o.orderId), aslug = o && (o.marketSlug || o.slug);
  if ((aid && A.ids.has(String(aid))) || (!aid && aslug && A.slugs.has(aslug))) return 'Arb';
  const { ids, slugs } = garyIndex();
  const id = o && (o.id || o.orderId);
  if (id && ids.has(String(id))) return 'Gary';
  const cid = o && (o.clientOrderId || o.client_order_id || o.clOrdID || o.clord_id);
  if (cid && /^gary-/i.test(String(cid))) return 'Gary';
  if (id) return 'Amos';
  const slug = o && (o.marketSlug || o.slug);
  return slug && slugs.has(slug) ? 'Gary' : 'Amos';
}

function ownerOfPosition(p) {
  if (p && isArbSlug(p.slug)) return 'Arb';
  const { slugs } = garyIndex();
  return p && p.slug && slugs.has(p.slug) ? 'Gary' : 'Amos';
}

module.exports = {
  GARY_PATH,
  loadGaryOrders,
  saveGaryOrders,
  appendGaryOrder,
  tagGaryOrder,
  dropPendingGaryOrder,
  garyIndex,
  ownerOfOrder,
  ownerOfPosition,
  ARB_PATH,
  loadArbOrders,
  appendArbOrder,
  arbIndex,
  isArbSlug,
};
