#!/bin/bash
# Runs the Edge Board for macOS launchd (always-on). launchd restarts it after any exit (crash, code update, reboot).
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
# caffeinate -i -s: keep the Mac from idle/system sleeping while the board runs (the screen can still turn off)
exec /usr/bin/caffeinate -i -s node server.js
