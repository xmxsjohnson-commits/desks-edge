'use strict';
// arb-futures.js — matches every non-game market (politics, culture, macro, tech, crypto, sports futures…)
// between Kalshi and Polymarket US by text + outcome, then prices both sides. Used by arb-bot.js. Read-only.
const fs = require('fs');
const path = require('path');
const PAIRS = path.join(__dirname, 'data', 'arb-pairs.json'); // { confirm: [pmSlug|kTicker], reject: [...] } — Amos's calls

const STOP = new Set('will the be in of a an to by before after on at who what which is are for and or with from as this that than end out next any first new does do win wins won'.split(' '));
const MONTHS = { jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june', jul: 'july', aug: 'august', sep: 'september', sept: 'september', oct: 'october', nov: 'november', dec: 'december' };
const words = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '')
  .replace(/(\d),(?=\d{3})/g, '$1')                    // 50,000 -> 50000
  .replace(/(^|[^a-z0-9])[-−–](?=\$?\d)/g, '$1neg')     // keep the minus: -50000 -> neg50000
  .replace(/\bu\.?s\.?(?=\s|$)/g, 'usa').replace(/\bunited states\b/g, 'usa').replace(/[^a-z0-9.%$]+/g, ' ')
  .split(' ').map(w => w.replace(/^\.+|\.+$/g, '')).map(w => MONTHS[w] || w).filter(w => w && !STOP.has(w));
const nums = toks => [...toks].filter(t => /\d/.test(t)).sort().join(',');
const normOut = s => words(s).join(' ');
const num = v => { const n = parseFloat(v && typeof v === 'object' ? v.value : v); return Number.isFinite(n) ? n : null; };

function loadPairs() { try { const p = JSON.parse(fs.readFileSync(PAIRS, 'utf8')); return { confirm: new Set(p.confirm || []), reject: new Set(p.reject || []) }; } catch { return { confirm: new Set(), reject: new Set() }; } }
function setPair(id, verdict) {
  let p = { confirm: [], reject: [] }; try { p = JSON.parse(fs.readFileSync(PAIRS, 'utf8')); } catch {}
  p.confirm = (p.confirm || []).filter(x => x !== id); p.reject = (p.reject || []).filter(x => x !== id);
  if (verdict === 'confirm') p.confirm.push(id); if (verdict === 'reject') p.reject.push(id);
  fs.mkdirSync(path.dirname(PAIRS), { recursive: true }); fs.writeFileSync(PAIRS, JSON.stringify(p, null, 1));
  return p;
}

// ---------- universes ----------
async function kalshiUniverse(get, skipSeries) {
  const out = []; let cursor = '';
  for (let page = 0; page < 200; page++) {
    const r = await get('k', `/events?status=open&with_nested_markets=true&limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
    for (const e of r?.events || []) {
      const series = e.series_ticker || e.event_ticker.split('-')[0];
      if (skipSeries(series)) continue;
      if (e.category === 'Sports' && /-\d\d[A-Z]{3}\d\d/.test(e.event_ticker)) continue; // single games: handled by the games scanner
      for (const m of e.markets || []) {
        if (m.status !== 'active') continue;
        out.push({ ticker: m.ticker, event: e.event_ticker, cat: e.category, eventTitle: e.title || '', sub: e.sub_title || '', outcome: m.yes_sub_title || '', title: m.title || '',
          close: m.close_time || m.expected_expiration_time || null, rules: m.rules_primary || '',
          yesAsk: num(m.yes_ask_dollars), yesBid: num(m.yes_bid_dollars), noAsk: num(m.no_ask_dollars), noBid: num(m.no_bid_dollars) });
      }
    }
    cursor = r?.cursor; if (!cursor || !(r?.events || []).length) break;
  }
  return out;
}
async function pmUniverse(get) {
  const out = [];
  for (let off = 0; off < 60000; off += 500) {
    const r = await get('p', `/v1/markets?limit=500&offset=${off}&active=true&closed=false`);
    const ms = r?.markets || [];
    for (const m of ms) {
      const type = m.sportsMarketType || m.marketType || '';
      if (m.category === 'sports' && type !== 'futures') continue; // games handled separately
      if (m.hidden || m.closed) continue;
      const outcome = m.title && m.title !== m.question ? m.title : (m.titleShort && m.titleShort !== m.question ? m.titleShort : '');
      out.push({ slug: m.slug, cat: m.category, eventTitle: m.question || '', outcome, sub: m.subtitle || '', close: m.endDate || null,
        rules: String(m.description || '').replace(/\s+/g, ' '), fee: num(m.feeCoefficient) ?? 0.095,
        yesBid: num(m.bestBidQuote), yesAsk: num(m.bestAskQuote) });
    }
    if (ms.length < 500) break;
  }
  return out;
}

// ---------- matching ----------
function buildIndex(K) {
  const df = new Map(), post = new Map(), byOut = new Map();
  K.forEach((k, i) => {
    k.toks = new Set([...words(k.eventTitle), ...words(k.sub), ...words(k.outcome)]);
    for (const t of k.toks) { df.set(t, (df.get(t) || 0) + 1); (post.get(t) || post.set(t, []).get(t)).push(i); }
    const o = normOut(k.outcome); if (o) (byOut.get(o) || byOut.set(o, []).get(o)).push(i);
  });
  const N = K.length, idf = t => Math.log(1 + N / (1 + (df.get(t) || 0)));
  return { df, post, byOut, idf };
}
function wsim(A, B, idf) { // IDF-weighted Jaccard
  let inter = 0, uni = 0; const all = new Set([...A, ...B]);
  for (const t of all) { const w = idf(t); uni += w; if (A.has(t) && B.has(t)) inter += w; }
  return uni ? inter / uni : 0;
}
const year = d => d ? new Date(d).getUTCFullYear() : null;
function dateOk(a, b) { // resolution dates roughly line up (ignore Kalshi's far-future placeholders)
  if (!a || !b || year(a) > 2035 || year(b) > 2035) return { ok: true, days: null };
  const days = Math.abs(Date.parse(a) - Date.parse(b)) / 864e5; return { ok: days <= 45, days: Math.round(days) };
}
// 'above 82' (83+ wins) vs '82+' / '82 or more' (82 wins): at exactly 82 both legs of a lock lose. Never call those the same question.
function edgeKind(t) { const s = String(t || '').toLowerCase().replace(/,/g, '');
  const incl = /≥|≤|>=|<=|\d\s*\+|\bor (more|higher|above|greater|less|fewer|lower|below)\b|\bat (least|most)\b|\bor (equal|greater)|greater than or equal|less than or equal|\bgte?\d|\blte?\d/.test(s);
  const strict = /(^|[^<>=])[<>](?!=)\s*\$?-?\d|\b(above|over|more than|greater than|exceeds?|higher than|below|under|less than|fewer than)\s*\$?-?\d/.test(s.replace(/greater than or equal|less than or equal|or (more|higher|above|greater|less|fewer|lower|below)/g, ''));
  return strict && !incl ? 'strict' : incl && !strict ? 'incl' : (strict && incl ? 'mixed' : null); }
function bound(...parts) { // most specific text wins: outcome, then subtitle, then the whole question
  for (const t of parts.filter(Boolean)) { const k = edgeKind(t); if (k === 'strict' || k === 'incl') return k; }
  return null; }
const hasNum = (...parts) => /\d/.test(parts.filter(Boolean).join(' '));
function match(P, K, ix) {
  const pairs = loadPairs(), out = [];
  for (const p of P) {
    const pToks = new Set([...words(p.eventTitle), ...words(p.sub), ...words(p.outcome)]); if (!pToks.size) continue;
    const pOut = normOut(p.outcome);
    // candidates: same outcome text, else postings of the 3 rarest tokens
    let cand = pOut && ix.byOut.get(pOut) ? [...ix.byOut.get(pOut)] : [];
    if (cand.length < 3) { const rare = [...pToks].filter(t => ix.df.has(t)).sort((a, b) => ix.df.get(a) - ix.df.get(b)).slice(0, 3);
      const s = new Set(cand); for (const t of rare) for (const i of (ix.post.get(t) || []).slice(0, 400)) s.add(i); cand = [...s]; }
    let best = null;
    for (const i of cand) {
      const k = K[i]; const kOut = normOut(k.outcome);
      const outSim = pOut && kOut ? wsim(new Set(pOut.split(' ')), new Set(kOut.split(' ')), ix.idf) : null;
      if (outSim != null && outSim < 0.5) continue;
      const evSim = wsim(new Set([...words(p.eventTitle), ...words(p.sub)]), new Set([...words(k.eventTitle), ...words(k.sub)]), ix.idf);
      const allSim = wsim(pToks, k.toks, ix.idf);
      if (outSim != null && evSim < 0.35) continue; // same name, different question (Spotify vs Grammys)
      if (nums(pToks) !== nums(k.toks)) continue; // every number must match: thresholds, years, dates (50000 ≠ -50000)
      const score = outSim != null ? 0.55 * evSim + 0.45 * outSim : allSim;
      const d = dateOk(p.close, k.close);
      const id = `${p.slug}|${k.ticker}`;
      if (pairs.reject.has(id)) continue;
      const adj = score * (d.ok ? 1 : 0.6) + (pairs.confirm.has(id) ? 1 : 0);
      if (!best || adj > best.adj) best = { k, adj, score, evSim, outSim, days: d.days, dateOk: d.ok, id, confirmed: pairs.confirm.has(id) };
    }
    if (!best || (best.score < 0.45 && !best.confirmed)) continue;
    // 'sure' = the question wording is the same word-for-word (after normalizing) + same outcome + same numbers + dates line up. Anything else needs Amos's ✓.
    const evP = new Set([...words(p.eventTitle), ...words(p.sub)]), evK = new Set([...words(best.k.eventTitle), ...words(best.k.sub)]);
    const sameQ = [...evP].every(t => evK.has(t)) && [...evK].every(t => evP.has(t));
    let conf = best.confirmed ? 'confirmed' : sameQ && best.dateOk && (best.outSim == null || best.outSim >= 0.95) ? 'high' : 'check';
    const bP = bound(p.outcome, p.sub, p.eventTitle, p.slug), bK = bound(best.k.outcome, best.k.sub, best.k.eventTitle);
    const boundary = !!(bP && bK && bP !== bK); if (boundary) conf = 'check'; // even if confirmed: the edge number loses both legs
    const boundUnknown = !boundary && hasNum(p.outcome, p.sub, p.eventTitle) && hasNum(best.k.outcome, best.k.sub, best.k.eventTitle) && (!bP || !bK) && /\d{2,}/.test(`${p.outcome} ${best.k.outcome}`);
    out.push({ p, ...best, conf, boundary, boundUnknown });
  }
  return out;
}

module.exports = { edgeKind, bound, kalshiUniverse, pmUniverse, buildIndex, match, setPair, loadPairs, words };
