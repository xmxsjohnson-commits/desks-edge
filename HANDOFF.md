# NFL Edge Board: handoff for an automation agent

Owner: Amos. This folder is the full board minus secrets. `config.json` and `data/` are deliberately NOT included.
Run: `node server.js` (Node 18+, no npm install). UI + API on http://localhost:8787 (set PORT to change).
On first start it downloads nflverse/ffverse season data (~15 MB) into data/nflverse and creates config.json with a fresh ntfy topic.

## Secrets (config.json, created on first run; never commit, never log)
Set via POST /api/config (header `X-Edge-Board: 1`) or by editing config.json:
- `pmKeyId`, `pmSecret`: Polymarket US API key (Ed25519, base64 secret). Trading permission required to place orders.
- `oddsApiKey`: The Odds API key (optional, strongly recommended).
- `ntfyTopic`: phone-alert topic (auto-generated; replace with the owner's existing topic if they have one).

## Hard limits: enforced server-side in account.js for EVERY caller
- `tradingEnabled` (bool, default false). No orders when false.
- `totalBudgetUsd`, `dailyCapUsd` (America/Chicago day). Orders are refused until both are set; refused once either would be exceeded.
- `maxOrderUsd`: per-order cap.
- `minScore`: preview refuses any market/side whose current board score is below this or isn't the board's favoured side.
- `noBuysEnabled` (bool, default false if missing). When false, every BUY_SHORT / side=no buy is refused in account.js `orderParams` and again in `placeOrder` before spend is reserved or the order is POSTed, for every caller (preview, place, manual ticket, autobet). Error: `NO buys are off (noBuysEnabled=false)`. YES buys and SELL_LONG exits are unaffected; SELL_SHORT stays blocked. Exposed read-only on GET /api/limits; not settable via POST /api/config.
- Spend is written to data/spend.json BEFORE the order is sent (no double-spend on crash). Limits are re-checked at send time.
Owner's agreed rules: total $50, daily cap per owner, $1 per order, minScore 85 (Strong only).
Do not raise any limit without the owner's explicit instruction in chat.

## Order API (local only: Host must be localhost/127.0.0.1, header `X-Edge-Board: 1`, Origin absent or localhost)
1. GET  /api/top → ranked plays. Fields: slug, side ('yes'|'no'), score, verdict, cost (ask), limit (1¢-inside price), bid, ask, pWin, ev, payout, why[], steps[], game, gid, held.
2. POST /api/order/preview  {slug, side, price, qty} → {token, params, preview, cost}. Validates limits + min score, asks Polymarket to preview.
3. POST /api/order/place    {token} → places EXACTLY the previewed order (limit, GTC). Token is single-use and expires in 2 min.
4. GET  /api/orders → open orders · POST /api/order/cancel {id, slug}
5. GET  /api/limits → caps + spentToday/spentTotal · GET /api/picks → pick log, CLV, account snapshot
YES = ORDER_INTENT_BUY_LONG, NO = ORDER_INTENT_BUY_SHORT. Price quotes the named side (a NO price is the NO contract's price).
NO buys are off while `noBuysEnabled` is false (the default): preview and place refuse BUY_SHORT / side=no for every caller. The 2026-11-22 test still stands as the pricing convention: $1 BUY_SHORT limit at 50¢ on Breece Hall 16+ carries (NYJ @ LAC, YES 29¢/30¢), order DWNT1QNG33ZK, canceled unfilled. Exchange readback was action BUY, outcome No, outcomeSide OUTCOME_SIDE_NO, price 0.50 — i.e. BUY NO @ 50¢, not sell YES @ 50¢. See NOTES.md.

## Suggested game-day loop
- From 3h before each kickoff, every ~5 min: GET /api/top; take Strong plays (score ≥ 85) not already held (held == null).
- Price: use `limit` (1¢ inside the spread), else `cost`. qty = floor(maxOrderUsd / price).
- One order per market/side per day. Skip anything with why[] containing "Books disagree" or a player status flag.
- Cancel unfilled orders at kickoff for pre-game plays.
- After the last game: recap from GET /api/picks (record, ROI, avg CLV, beat-the-close %) and the owner's account summary.
- Judge the model by CLV first (>50% beat the close), ROI only after 100+ graded picks. If CLV is negative after ~50 picks, stop and report.

## Files
server.js (API, polling, recorder, pick loop, alerts) · model.js (season model, projections, scoring) · picks.js (log, CLV, grading)
books.js (Odds API + config) · account.js (Polymarket account + guarded orders + limits) · index.html (UI)

## LIVE (in-game) betting: added 2026-11-22
Default: OFF. Turn on only with the owner's OK: POST /api/config {"liveEnabled": true, "liveMinScore": 90}.

How live projections work (model.js propEdges + server.js liveMult):
1. Remaining-game projection: mean = current stat + season projection × fraction of game left × live multipliers. Probability is on what he still needs.
2. Live script: pass rate = pre-game rate − 1.0 pt per point of lead (capped ±21, scaled up as the game goes on). Garbage time (Q4, margin ≥ 21): leading team's remaining volume ×0.6, trailing ×0.85.
3. In-game updating: target share, carry share and efficiency blend season with today's observed rate, weighted by today's sample (team targets/30, team carries/25, player targets/12, carries/15, attempts/20).
4. Status: ESPN play-by-play text ("X was injured", "being evaluated", "ruled out", "carted") freezes that player: score 0, preview refused, and open orders on his markets are cancelled automatically within ~1 min.
5. Late close games (Q4, margin ≤ 8): distribution widened ×1.3.
Live projections skip the market-median calibration (the ladder lags live action).

Enforced at preview AND again at place (server.js orderGate):
- liveEnabled must be true for any game in progress.
- liveMinScore (default 90) replaces minScore for live games; the side must be the board's favoured side.
- Freshness: the game is re-scored on the spot and live prices must be ≤ 30 s old, else refused.
- Frozen (injured) players refused. Finished games refused.
- Game state is always resolved fresh; a cold cache never falls back to pre-game rules.

API changes:
- /api/top and /api/game/:id plays carry `live: true|false`; players carry `live {note, margin}` and `frozen`.
- /api/limits now includes `liveEnabled`, `liveMinScore`.
- /api/picks adds `pre` and `live` buckets (record, ROI, CLV where applicable). Picks are tagged `live` when logged mid-game.
- data/spend.json entries carry `live`.
Results tab shows Pre-game vs Live record/ROI separately. Live CLV isn't meaningful; judge live by ROI and hit rate.

## Spend crediting (Grok, 2026-11-22)
Canceled or expired unfilled remainder is credited back to the spend caps; filled notional is never credited back.

- Spend is still written to data/spend.json BEFORE the order is sent (a crash cannot double-spend). Each row stores `reserved` (original notional) and `cost` (what currently counts against the caps).
- Open (resting) orders, including partially filled ones still live on the book, keep their full reserved amount in `cost`.
- When an order is canceled via POST /api/order/cancel (including autobet and frozen-player cancels), or is later found canceled / expired / rejected / fully filled on Polymarket, `cost` is set to filled notional only: `cumQuantity × avgPx`, or `cumQuantity × limit price` if average price is missing. If fill quantity cannot be determined, the reserved amount stays counted (conservative).
- The board reconciles automatically about once a minute (and once at startup) by looking up each unsettled reserved order with GET /v1/order/{id}. After a successful place, the exchange order id is stored on the spend row.
- Once an order is in a terminal state (canceled, expired, rejected, or fully filled) and its filled notional is known, the spend row is marked `settled` (with `settledAt` and final `cost`). Later reconcile passes skip settled rows, so closed orders are not re-fetched every minute. Open or partially filled orders still on the book keep being reconciled.
- Do not raise totalBudgetUsd, dailyCapUsd, maxOrderUsd, or minScore without the owner's instruction.

## Price band (PR #1, merged 2026-11-22)
The board enforces minPrice 0.20 / maxPrice 0.80 at preview and at place, unless the sportsbooks agree (`best.bookAgree`). Autobet reads the same band from GET /api/limits and no longer keeps a separate manual skip.

## Order ownership (Gary, 2026-11-22)
Orders and positions are labeled Gary (autobet) or Amos (manual).

- Source of truth: data/gary-orders.json (order id, slug, side, price, qty, time). Backfilled from today's data/spend.json, autobet-ledger.json, autobet.log, and the $1 test (YES Rodgers 22+ cmp, DWMXRYEG14F1).
- autobet appends a row whenever it places an order. Polymarket US POST /v1/orders has no client order id or tag (the exchange assigns `id`; Idempotency-Key is a header, not a visible label), so ownership is kept locally. Do not add undocumented fields to the order body.
- Anything on the account not in that ledger is Amos. GET /api/orders and account positions (via /api/picks) include `by`: "Gary" or "Amos". The Results tab shows a blue Gary / gold Amos badge and an All / Gary / Amos filter with counts.
- The nightly ntfy recap (~11:45 PM CT, nights with bets or settlements) lists only Gary's orders, plus "Your manual picks: N" for Amos positions or open orders. It leads with the Polymarket account balance and buying power, then Gary's pre-game vs live record for the day (W-L, staked, P&L, ROI), and how many of today's board picks beat the closing line (x of y; Amos excluded). A graded Cam Ward NO bet is called out when present.
- The board's top bar shows live Polymarket balance and buying power on every tab (from /api/picks account.balance / account.buyingPower).


## Exits (Gary, 2026-11-22; fair-value rule same day)
Automatic cash-outs of held YES positions. Default off until `exitsEnabled` is true.

What is enforced in account.js / server.js for every caller:
- `exitsEnabled` (config). Sells are refused when false. `tradingEnabled` must also be on.
- YES only: `ORDER_INTENT_SELL_LONG` limit orders via POST /v1/order/preview then POST /v1/orders. Never POST /v1/order/close-position. NO-side / SELL_SHORT exits stay off by policy (the 2026-11-22 NO test confirmed named-side pricing, but Amos has not turned NO exits on).
- `qty` may be fractional (2 dp) and must be ≤ `qtyAvailable`, which is re-read from a fresh account snapshot (`snapshot(force)`, not the 30s cache) plus working SELL_LONG leaves immediately before preview and again at place. Dry runs also load positions via GET /api/picks?refresh=1.
- Resolved, halted, hidden, or closed markets, and games that are final, are refused.
- Exits have their own daily cap (`maxExitsPerDay`, default 20) and are logged in `data/exits.json` with `side: "SELL"`. They never write to the buy spend ledger and never count against totalBudget / dailyCap / maxOrderUsd.
- A no-id spend-credit fallback that matches more than one buy row refuses to credit (avoids crediting the wrong order).

Policy in autobet.js (every ~5 min, all days):
- Scope: all account positions (Gary autobet and Amos manual). `exitsAmosMode`: `auto` (sell Amos positions automatically) or `ask` (ntfy a proposed exit, do not sell, re-alert at most once per position per 30 min). Code supports both; current owner setting is `auto`.
- NO positions and any BUY_SHORT / SELL_SHORT orders are ignored. NO buys are hard off for every caller via `noBuysEnabled` (default false) in account.js, not only in autobet (`noOrdersEnabled=false`; the one-NO-to-verify-pricing path is removed).
- Fair value = the board's blended probability for the held side (`model.best.pWin`, never raw model `raw`). Positions expose this as `fair` / `modelProb`. If a live bid is missing, do nothing. Status cuts can still run if fair is missing; take-profit cannot (except the late 85¢ rule).
- Take profit only if `(bid − conservative taker fee) ≥ fair + 5¢`, or `bid ≥ 85¢` in Q4/OT. The 2× entry rule is dropped. Fee uses Θ = 0.095 × p × (1−p) per contract, the same rate as model.js (no 70% rebate).
- Cut only on status, never on model-vs-market: player Out/Doubtful/IR/frozen; benched/inactive when that status is actually present; starting-QB change when the board flags "Not the projected starter"; line out of reach only when the clock is 0:00 in Q4/OT and the remaining deficit cannot fit in one play. If a status signal is not reliably available, do not cut (log `no status signal`). Injury/status cuts limit at the bid, never below bid−2¢.
- Sell in chunks: if available ≤ 5 contracts, sell it all; otherwise min(5, ceil(25% of available)). Limit at 1¢ inside the spread when the spread is ≥ 2¢ for take-profit; at the bid for cuts.
- Unfilled exit orders are cancelled after ~10 minutes and re-evaluated. `data/exits.json` rows are reconciled (same cadence as spend): when the order is no longer open it is marked `filled`, `cancelled`, `expired`, or `rejected`, with fillQty when known. Every placed (and detected filled) exit is ntfy-alerted and ledgered with `by` Gary or Amos.
- First pass after a start is dry only: it ntfy-notifies any proposed sells and does not place them. Live sells run on the next 5-minute pass if the trigger still holds.
- Resolved / untradable markets are detected from Polymarket US `status` (`MARKET_STATUS_RESOLVED`, `MARKET_STATUS_RESOLVING`, `MARKET_STATUS_CLOSED`, `MARKET_STATUS_HALTED`) plus `closed` / `hidden`. Gamma fields (`resolved`, `umaResolutionStatus`, `winner`) are not used.
- TEST PHASE safety: ntfy Amos and set `autobet-halt.json` (stop buys, do not kill the server; exits and recaps continue) if (1) beat-the-close is under 40% after 25+ graded Gary picks with a close, (2) any autobet order is placed outside the rules (price band, $1 max, caps, minScore / liveMinScore, no NO), or (3) the supervisor records more than 3 process restarts in 10 minutes. Buys resume only if the owner clears the halt.
- Amos's manual position slugs are excluded from the board's grading / CLV / ROI stats (`picks.js` summary).

Do not raise buy caps or loosen order safety without the owner's instruction.

## Long-shot fix + efficient Odds API (PR: longshot-fix)
Tightening only. Nothing here loosens a spending limit.
1. Contracts under 20¢ or over 80¢: model weight 25% (market 75%) instead of 50%; score ×0.7 unless the sportsbooks agree;
   why[] shows "Long shot" / "Heavy favourite". Plays carry `extreme` and `bookAgree`.
2. New enforced limits: minPrice 0.20 / maxPrice 0.80 (config.json; POST /api/config {minPrice, maxPrice}).
   Orders priced outside the band are refused at preview and at place unless best.bookAgree === true.
3. Odds API efficient mode: pre-game only; only games with a candidate play (score ≥ 60); only the stats those plays use;
   cached per event for oddsRefreshMin (default now 60). Live games never call it.
4. viewerMode (config): a copy with viewerMode true doesn't log picks or auto-cancel. Use it for any second copy.

## Require sportsbook agreement (PR: require-books)
Tightening only. New enforced limit `requireBookAgree` (default ON; config/POST /api/config {requireBookAgree}).
Every BUY preview/place is refused unless the board's favoured side has bookAgree === true: the sharp books, with their margin removed,
also say Polymarket underprices it, after fees. With no Odds API key or no quota, bookAgree is null, so NO buys go through.
That's intended: no confirmation, no bet. Exits are unaffected.
Live games never fetch book lines, so with this on, live buys are effectively off until a live books feed exists.
