# NFL Edge Board — shared notes (Gary / Solomon)

## NO-side price test (Gary, 2026-11-22)

Ran 12:56:06 PM CT (America/Chicago). Amos approved this one zero-risk BUY_SHORT test. Limit order only, $1 notional, canceled immediately.

**Market:** Breece Hall 16+ rushing attempts (board: 16+ carries), NYJ @ LAC, still pre-game (3:05 PM CT kickoff).
**Slug:** `astatc-nfl-nyj-lac-2026-11-22-ratt-brehal-gte16`
**Live book at place (and at the safety gate):** YES bid 29¢ / ask 30¢ / mid 29.5¢. Implied NO bid 70¢ / ask 71¢. Player not frozen, market not resolved.
**Safety:** BUY_SHORT limit at 50¢ could not fill under either reading (buy NO @ 50 vs NO ask 71¢; sell YES @ 50 vs YES bid 29¢). 1¢ YES spread, YES well below 50¢.
**Order:** one `ORDER_INTENT_BUY_SHORT` GTC limit, price `0.50`, qty 2, notional $1.00. Id **DWNT1QNG33ZK**.
**Path:** POST `/api/order/preview` refused as expected (`Blocked by your rule: pre-game plays need 85+ (this side scores 0).`). Placed via `account.js` `previewOrder` → `placeOrder` with a safety-only gate (re-checked the live book; game not over). Did not bypass `$1` per-order or the daily/total caps (`checkLimits` still ran). Trading stayed on; no caps were changed.

**Cancel:** POST `/v1/order/{id}/cancel` immediately after place. Exchange `createTime` 12:56:06.614 PM CT, `lastTransactTime` 12:56:06.681 PM CT (~67 ms later). Confirmed: `ORDER_STATE_CANCELED`, `cumQuantity` 0, `leavesQuantity` 0, `executions` empty at place, not on `/v1/orders/open`. GET `/v1/order/{id}` 404'd for about a second after place (indexing delay) and succeeded on retry after the cancel.

**Spend / ownership:** `data/spend.json` reserved $1.00, then credited back to `cost` $0 (`fillQty` 0, `credited` 1, `settled` true, `creditReason` reconcile). Caps immediately after credit were unchanged from just before the test: **$3.5302 of $5 daily, $3.5302 of $50 total**. `data/gary-orders.json` records the order as Gary with `note: "NO test"`, `side: "no"`.

At 12:57:13 PM CT, after that credit, autobet placed an unrelated YES (Patrick Mahomes 24+ completions, $0.93, DWNTJ10013ZK). Current caps at 12:58 PM CT are **$4.4602 of $5 / $4.4602 of $50**. The NO-test row is still `cost` $0 and is not in that number.

### Conclusion

**BUY_SHORT limit price is the named-side (NO) price, not the YES price.**

We sent `intent=ORDER_INTENT_BUY_SHORT`, `price={value:"0.50", currency:"USD"}`, `quantity=2`. The exchange preview and the canceled-order readback both showed a **BUY of the NO outcome at 50¢**, not a sell of YES at 50¢:

```
id: DWNT1QNG33ZK
intent: ORDER_INTENT_BUY_SHORT
action: ORDER_ACTION_BUY
outcomeSide: OUTCOME_SIDE_NO
marketMetadata.outcome: "No"
marketMetadata.subject.name: "Breece Hall 16+ rushing attempts"
side: ORDER_SIDE_SELL
type: ORDER_TYPE_LIMIT
price: { "value": "0.5", "currency": "USD" }
quantity: 2
cumQuantity: 0
state: ORDER_STATE_CANCELED
estimatedAmount / principal: $1
```

That is "BUY NO @ 50¢". If the field were a YES price, the display would be sell YES @ 50¢ (`action` SELL, `outcome` Yes, `outcomeSide` YES). We did not see that. `principal` / `estimatedAmount` = price × qty = $1, the same formula as a YES buy. (`side: ORDER_SIDE_SELL` is the CLOB instrument side — short YES — while the user-facing labels are BUY / No / 50¢.)

NO buys and NO exits can use the named-side convention: a BUY_SHORT limit of P is a bid of P¢ on the NO contract (fills only if NO ask ≤ P).

## PR #1 deployed (Gary, 2026-11-22)
- 13:13 CT: PR #1 (long-shot fix + 20–80¢ band + efficient Odds API + viewerMode) merged into production as a 3-way merge (base f0292faa = the 12:04 zip, verified by blob SHA). Conflicts only in account.js `limits()` (kept Gary's spend/exits fields and added minPrice/maxPrice) and HANDOFF.md (kept both sections). books.js, model.js, server.js merged cleanly; orderGate band sits after exitGate routing, so sells aren't band-checked.
- config: added minPrice 0.2 / maxPrice 0.8. Nothing else changed. Production is NOT in viewerMode (it's the logger). oddsRefreshMin stays 15 in config (PR default is 60). Odds API quota is exhausted (401s), and the board still loads normally.
- Verified: /api/limits shows minPrice 0.2 / maxPrice 0.8 with caps unchanged ($50/$5/$1, minScore 85, liveMinScore 90). Previews were refused at 12¢ pre-game (Herbert int 2+) and 5¢ live (Swift ratt 20+). Herbert/Nix long shots dropped from 85+ to about 55 with "Long shot" in why[]. Plays carry `extreme`/`bookAgree`. Ownership `by` and exits ledger are intact.
- autobet.js: manual 20–80¢ constants removed. It now reads the band from /api/limits and mirrors the server (out-of-band allowed only if bookAgree === true). Added a `--dry-once` flag (no cancels/exits/buys). The dry pass was clean before the loop resumed.
- Production vs main (Gary changes main still lacks): /workspace/nfl-live/prod-vs-main.diff (spend crediting + settled rows, ownership owner.js + by + badges/balance bar, exits, Amos grading exclusion, NO-test notes, autobet.js, supervise-edge.sh).

## PR #2 deployed (Gary, 2026-11-22)
- 1:49 PM CT (America/Chicago): PR #2 merge commit `d946c06` ("Require sportsbook agreement for every buy (tightening only)"; head `2c9117e`) pulled into production as a 3-way merge. Base = old main `7d36433`, theirs = new main, ours = prod. Backup: `/workspace/nfl-live/backup-pr2-20261122-134542`. Conflict only in `account.js` `limits()`: kept Gary's spend / exits / `noBuysEnabled` fields and added `requireBookAgree: c.requireBookAgree !== false`. `server.js` and `HANDOFF.md` merged cleanly. `orderGate` now refuses every BUY unless the favoured side has `bookAgree === true` when `requireBookAgree` is on (default). Exits are unaffected. Live games never fetch book lines, so live buys are effectively paused with this on.
- config: added `requireBookAgree` true only. `oddsApiKey` and every other field left untouched. Frozen caps unchanged ($50 total, $5/day, $1/order, minScore 85, liveMinScore 90, 20–80¢ band, noBuysEnabled false).
- autobet.js (prod only, not in the repo): mirrors the new gate from GET `/api/limits` so it skips (and safety-flags) buys without book confirmation instead of sending previews the server would refuse.
- 85¢ rule: PR #2 does not touch exits or autobet.js. The Q4/OT take-profit `bid ≥ 85¢ late` branch is still in prod `decideExit` and was not removed.
- Verified after restart (server pid 83846 at 1:49:35 PM CT; autobet pid 84232 at 1:50:07 PM CT): GET `/api/limits` shows requireBookAgree true with caps unchanged. GET `/api/picks` → books.enabled true, error null, remaining 19966, used 34, refreshMin 60. `/api/top` had bookAgree true on 6 pre-game plays (e.g. Kenyon Sadiq "Books agree") and null on live plays. The 1:50 pass skipped live candidates for no sportsbook confirmation, considered the one pre-game agree play, and stopped on the existing daily cap ($4.51 of $5). No halt. `--dry-once` was not run separately because a second process would ntfy another exit dry run; the restarted loop already did EXIT-DRY (0 proposed sells).

## Order-placing paths (Gary, 2026-11-22)

Every path that can send a Polymarket US order was grepped in `autobet.js`, `server.js`, and `account.js` (plus the UI and a retired test script). **The only function that POSTs `/v1/orders` is `account.js:placeOrder`.** There is no call to `/v1/order/close-position` anywhere. Preview is `account.js:previewOrder` → POST `/v1/order/preview`. Cancels are `account.js:cancelOrder` → POST `/v1/order/{id}/cancel` (not a place).

1. **account.js:placeOrder(token)** — sole sender.
   - Intent: whatever was previewed. Buys: `ORDER_INTENT_BUY_LONG` (YES) only while `noBuysEnabled` is false (the default). `ORDER_INTENT_BUY_SHORT` / `side: 'no'` buys are refused in `orderParams` and again in `placeOrder` before spend is reserved or POST, for every caller, with error `NO buys are off (noBuysEnabled=false)`. Exits: `ORDER_INTENT_SELL_LONG` only (`ORDER_TYPE_LIMIT`). `SELL_SHORT` is refused. YES buys and SELL_LONG exits are unaffected.
   - Gates: `tradingEnabled`; preview token must exist and be < 2 minutes old; for sells, `exitsEnabled`, `p.gate` (exitGate), limit + SELL_LONG only; for buys, `noBuysEnabled` (default false), `checkLimits` (total/daily/maxOrder) and `p.gate` (orderGate) immediately before send. Spend is reserved in `data/spend.json` before a buy is sent. Exits go to `data/exits.json` and do not count against buy caps. `noBuysEnabled` is exposed read-only on GET `/api/limits` and is not settable via POST `/api/config`.

2. **server.js POST /api/order/preview** → `ACC.previewOrder(body, orderGate)`.
   - Local host + `X-Edge-Board: 1`. `orderGate` routes sells to `exitGate` and buys to the score / live / price-band gate.

3. **server.js POST /api/order/place** → `ACC.placeOrder(token)`. Same token, no second construction of the order.

4. **server.js:orderGate** (buys) — game state resolved fresh (never assume pre-game); finished games refused; live requires `liveEnabled`, prices ≤ 30s old, player not frozen; side must be the board's favoured side; score ≥ `minScore` (pre) or `liveMinScore` (live); price must be inside `minPrice`/`maxPrice` unless `best.bookAgree === true`.

5. **server.js:exitGate** (sells) — `exitsEnabled`; YES / SELL_LONG only (NO exits off by policy); market must not be closed, hidden, halted, resolving, or resolved (Polymarket US `status`: `MARKET_STATUS_CLOSED` / `RESOLVING` / `RESOLVED` / `HALTED`, plus `closed` / `hidden`); game not final; `qtyAvailable` re-read with `snapshot(force)` (not the 30s cache) and must cover qty.

6. **autobet.js:placePlay** — the auto-buy path. POST `/api/order/preview` then `/api/order/place`.
   - Intent: `ORDER_INTENT_BUY_LONG` only. `play.side === 'no'` is refused before preview. Candidates are filtered to YES; the one-NO-to-verify-pricing path is deleted. `noOrdersEnabled` is forced false.
   - Gates: server gates above, plus autobet's own: `$1` max, score ≥ 85 pre / 90 live, 20–80¢ band unless `bookAgree`, skip "Books disagree" / injured / frozen, one order per market/side per day, pre-game only within 3h of kickoff (live if `liveEnabled`), daily/total caps. A TEST PHASE halt (`autobet-halt.json`) skips all new buys. `--dry-once` logs "would place" and does not send.

7. **autobet.js:placeExit** — the auto-sell path. POST `/api/order/preview` `{action:'sell', exit:true, side:'yes'}` then `/api/order/place`.
   - Intent: `ORDER_INTENT_SELL_LONG`. YES only. Fresh `qtyAvailable` before preview.
   - Gates: `exitGate` as above; 20 exits/day; fair-value / status-only policy in `decideExit`. First pass after a start is dry: ntfy of proposed sells, no place. Live sells wait for the next 5-minute pass if the trigger still holds.

8. **index.html ticket** (`data-tkprev` / `data-tkgo`) — Amos's manual path. POST `/api/order/preview` then `/api/order/place` with the same `orderGate` + token. A NO buy is refused in `account.js` `orderParams` (`NO buys are off (noBuysEnabled=false)`); the ticket already shows that error in `#tkMsg`. YES buys still go through score, band, and caps; sells go through exitGate. Not used by autobet.

9. **Retired, cannot place:** `/workspace/nfl-live/no-side-test-run.js` now exits immediately with a message. It used to call `previewOrder` + `placeOrder` with `side:'no'` and a safety-only gate for the 12:56 PM CT Breece Hall test (NOTES above). Do not re-enable it.

No other file in this tree POSTs `/v1/orders`.

## noBuysEnabled (Gary, 2026-11-22, 1:34 PM CT)

Solomon's tightening: NO-buy block was only in autobet. Added `noBuysEnabled` (default false; set false in config.json) and enforce it in `account.js` `orderParams` plus a defensive check in `placeOrder` before POST. Every caller (preview, place, manual ticket, autobet) is refused with `NO buys are off (noBuysEnabled=false)` for `BUY_SHORT` / `side: 'no'` buys. SELL_LONG and YES buys unchanged; SELL_SHORT still blocked. Flag is read-only on GET `/api/limits`. See order-placing paths above.

## Daily cap $20 (Gary, 2026-11-22, 1:55 PM CT)

2026-11-22 Amos raised daily cap to $20 (game days), $1/order. Field `dailyCapUsd` 5 → 20 in `config.json` (backup `config.json.bak-daily20-20261122-135526`). Unchanged: `totalBudgetUsd` $50, `maxOrderUsd` $1, `minScore` 85, `liveMinScore` 90, 20–80¢ band, `requireBookAgree` true, `noBuysEnabled` false. GET `/api/limits` confirmed `dailyCapUsd` 20, `maxOrderUsd` 1, `totalBudgetUsd` 50, spentToday/spentTotal $4.5057 (about $15.49 left today; about $45.49 of the $50 total left). Autobet already reads the daily cap from `/api/limits` each pass (not a hardcoded $5). Recap text now uses that server value too (removed the `$5` fallback). Days with no NFL game: autobet only considers this board's ESPN NFL games (`/api/games`, `/api/top`); it does not buy other sports. First autobet pass after the change (1:56:21 PM CT): LIMITS showed daily 4.5057/20 and total 4.5057/50, then placed YES Kenyon Sadiq rec 1+ (NYJ @ LAC, score 86, $0.62, order DWPNM7AG144P). Spend after that pass: $5.1257 of $20 today / $5.1257 of $50 total ($14.87 left today, $44.87 of the $50 total left). No halt. Live candidates still skipped for no sportsbook confirmation. All eligible games were NFL.
