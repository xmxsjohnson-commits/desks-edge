'use strict';
// rules.js: reads both exchanges' rule text for a futures pair and lists anything that could make the two legs settle differently.
// The biggest arb risk is "same question, different rules" (both legs lose). Any issue here blocks the pair from live trading.
const SOURCES = ['rotten tomatoes', 'metacritic', 'imdb', 'box office mojo', 'the numbers', 'billboard', 'spotify', 'apple music', 'youtube', 'hits daily double', 'luminate', 'nielsen',
  'associated press', 'ap ', 'reuters', 'bloomberg', 'cnn', 'fox news', 'nbc', 'decision desk', 'secretary of state', 'federal reserve', 'fomc', 'bureau of labor statistics', 'bls', 'bea', 'treasury',
  'noaa', 'national weather service', 'nws', 'weather underground', 'coinbase', 'binance', 'coingecko', 'coinmarketcap', 'kraken', 'cme', 'nasdaq', 'nyse', 's&p', 'espn', 'nfl.com', 'nba.com', 'mlb.com', 'nhl.com',
  'official website', 'congress.gov', 'senate.gov', 'house.gov', 'supreme court', 'white house', 'twitter', 'x.com', 'truth social', 'wikipedia', 'polymarket', 'kalshi'];
const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const norm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ');
function sources(t) { const s = norm(t), out = new Set();
  for (const k of SOURCES) if (s.includes(k)) out.add(k.trim());
  for (const m of s.matchAll(/(?:according to|as reported by|resolution source(?: is| will be)?:?|published by|reported by)\s+(?:the\s+)?([a-z0-9&.' -]{3,40}?)(?:[,.;(]|\s+(?:on|at|by|for|and|as|if)\s)/g)) out.add(m[1].trim());
  return out; }
function dates(t) { const s = norm(t), out = [];
  for (const m of s.matchAll(new RegExp(`(${MONTHS})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d\\d)`, 'g'))) { const d = Date.parse(`${m[1]} ${m[2]}, ${m[3]}`); if (d) out.push(d); }
  for (const m of s.matchAll(/(20\d\d)-(\d\d)-(\d\d)/g)) { const d = Date.parse(`${m[1]}-${m[2]}-${m[3]}`); if (d) out.push(d); }
  return out; }
function edgeKind(t) { const s = String(t || '').toLowerCase().replace(/,/g, '');
  const incl = /≥|≤|>=|<=|\d\s*\+|\bor (more|higher|above|greater|less|fewer|lower|below)\b|\bat (least|most)\b|\bor (equal|greater)|greater than or equal|less than or equal|\bgte?\d|\blte?\d/.test(s);
  const strict = /(^|[^<>=])[<>](?!=)\s*\$?-?\d|\b(above|over|more than|greater than|exceeds?|higher than|below|under|less than|fewer than)\s*\$?-?\d/.test(s.replace(/greater than or equal|less than or equal|or (more|higher|above|greater|less|fewer|lower|below)/g, ''));
  return strict && !incl ? 'strict' : incl && !strict ? 'incl' : (strict && incl ? 'mixed' : null); }
function bound(t) { const k = edgeKind(t); return k === 'strict' || k === 'incl' ? k : null; }
const fiftyFifty = t => /50[ -/]?50|fifty|split (?:evenly|equally)|refund|void|cancel+ed market/.test(norm(t));
function check(kRules, pRules, kClose, pClose) {
  const issues = [], warnings0 = [], K = norm(kRules), P = norm(pRules);
  if (!K || !P) return { ok: false, issues: ['One exchange gave no rule text to compare.'] };
  const sk = sources(K), sp = sources(P);
  if (sk.size && sp.size && ![...sk].some(x => [...sp].some(y => x.includes(y) || y.includes(x)))) issues.push(`Different resolution sources: Kalshi uses ${[...sk].slice(0, 3).join(', ')}; Polymarket uses ${[...sp].slice(0, 3).join(', ')}.`);
  const bk = bound(K), bp = bound(P), mk = edgeKind(K), mp = edgeKind(P); if ((mk === 'mixed') !== (mp === 'mixed') && (bk || bp)) warnings0.push('Edge wording is mixed on one side (both "above X" and "X or more" appear). Check which one settles.');
  if (bk && bp && bk !== bp) issues.push(`Edge number counts differently: Kalshi is "${bk === 'strict' ? 'above X' : 'X or more'}", Polymarket is "${bp === 'strict' ? 'above X' : 'X or more'}".`);
  const dk = dates(K), dp = dates(P); if (dk.length && dp.length) { const a = Math.max(...dk), b = Math.max(...dp); if (Math.abs(a - b) > 1.5 * 864e5) issues.push(`Different deadlines in the rules: Kalshi ${new Date(a).toDateString()}, Polymarket ${new Date(b).toDateString()}.`); }
  else if (kClose && pClose && Math.abs(Date.parse(kClose) - Date.parse(pClose)) > 3 * 864e5) issues.push('Markets close more than 3 days apart.');
  const warnings = [...warnings0]; if (fiftyFifty(K) !== fiftyFifty(P)) warnings.push(`Only ${fiftyFifty(K) ? 'Kalshi' : 'Polymarket'} mentions a 50/50, refund or cancel rule. If that's triggered, the legs could settle differently.`);
  return { ok: !issues.length, issues, warnings };
}
module.exports = { check, sources, dates, bound };
