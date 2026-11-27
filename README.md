# NFL Live Board

Live Polymarket US odds + every player's stats charted over game time. Polymarket player props show as a yellow line on that player's chart.

## Run it
1. Install Node.js 18 or newer (nodejs.org). No other installs needed.
2. In this folder: `node server.js`
3. Open http://localhost:8787

Want to see it without a live game? `node server.js --demo` runs a simulated Bills at Chiefs game at 25x speed.
Mac: double-click `start.command`. Windows: double-click `start.bat`.

## How it works
- **Stats:** ESPN's public NFL feed. The box score refreshes every 15s while a game is live. Each player's curve is rebuilt from play-by-play and ends at the official box-score number.
- **Odds:** Polymarket US public gateway (`gateway.polymarket.us`, the same one the `polymarket-us` SDK uses). No API key needed for reading. The server matches each game to its Polymarket event, then records the bid/ask midpoint every 20s.
- **History:** Polymarket US has no public price history, so the odds chart starts when the server starts. Start it before kickoff. Games starting within 3 hours are recorded automatically and saved to `data/`, so a restart keeps the history.
- **Props:** market titles like "Josh Allen passing yards O/U 250.5" get matched to the player and stat (pass, rush, and receiving yards; receptions; pass TDs; anytime TD; INTs; carries).

## Settings
- Port: `PORT=9000 node server.js`
- Polling speed: `POLL_MS` near the top of server.js
