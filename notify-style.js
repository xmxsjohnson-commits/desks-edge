'use strict';
// notify-style.js: one format for every phone alert (ntfy), same rules as the board.
//  - The title names the action first:            "SELL NOW: Mumpfield 2+ rec"
//  - The owner is a colored dot (ntfy shows the tag as an emoji before the title): blue = Amos, orange = Gary, purple = Arb
//  - Line 1 = what to do / what happened. Line 2 = the numbers. Line 3 (optional) = why.
//  - Loud only when it matters: 5 = needs you now, 4 = money moved, 3 = FYI. Nothing below 3 is sent.
//  - Tapping the alert opens the board on the right tab (Click header).
const fs = require('fs');
const path = require('path');
const OWNER = { amos: 'large_blue_circle', gary: 'large_orange_circle', arb: 'purple_circle' };
const cfg = () => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; } };
const ascii = s => String(s || '').normalize('NFKD').replace(/[^\x20-\x7E]/g, '').slice(0, 120); // HTTP header-safe title

function format({ who = 'amos', verb, what, line1, line2, why }) {
  return { title: ascii(`${verb}${what ? ': ' + what : ''}`), body: [line1, line2, why].filter(Boolean).join('\n'), tag: OWNER[who] || OWNER.amos };
}
async function send(opts) {
  const c = cfg(), topic = opts.topic || c.ntfyTopic; if (!topic) return { sent: false, reason: 'no topic' };
  const pri = Math.max(3, Math.min(5, +opts.priority || 4));
  const { title, body, tag } = format(opts);
  const base = String(c.boardUrl || 'http://fears-mac-mini.tail365470.ts.net').replace(/\/$/, '');
  const headers = { Title: title, Tags: [tag, ...(opts.tags || [])].join(','), Priority: String(pri) };
  if (opts.tab) headers.Click = `${base}/#${opts.tab}`;
  try { const r = await fetch(`https://ntfy.sh/${topic}`, { method: 'POST', body, headers, signal: AbortSignal.timeout(10000) }); return { sent: r.ok, body }; }
  catch (e) { return { sent: false, error: e.message }; }
}
module.exports = { send, format, OWNER };
