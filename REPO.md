# Desk's Edge: the one shared copy of the code

This repo is the single source of truth for the board. Amos's Mac (viewer + Artie) and Gary's box (logger + autobet) both run from it.

## What's NOT in here (on purpose)
- `config.json`: API keys, ntfy topic, limits. Each machine keeps its own. Start from `config.example.json`.
- `kalshi.pem`: Kalshi private key.
- `data/`: picks, ledgers, prices, logs. Machine-specific.

## Which machine does what
- **Mac (`viewerMode: true`)**: Amos's board and phone access, Amos's manual bets (Polymarket + Kalshi), Artie (arb bot: `arb-*.js`, `brackets.js`), watchdog link checks, weekly report, tax log.
- **Gary's box (`viewerMode: false`)**: the graded pick log (`picks.js`, `nba.js`), Gary's autobet, money watchdog. Gary's `autobet.js` and supervisor scripts live on his box; add them here when ready.

## Updating
1. Change code on one machine, test it, commit, push.
2. On the other machine: `git pull`, then restart the board.
3. Never edit the same file on both machines without pulling first.
